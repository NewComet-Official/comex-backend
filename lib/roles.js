import crypto from 'node:crypto';
export const PERMISSIONS = {
  Agent: { 'agent.edit': 'Editing (Full)', 'agent.test': 'Testing (Full)' },
  Helpdesk: { 'helpdesk.view': 'View Tickets', 'helpdesk.manage': 'Answer & Manage Tickets' },
  Inbox: { 'inbox.manage': 'Manage Inbox' },
  'Co-Pilot Mode': { 'builder.access': 'Access Co-Pilot Mode' },
  'Testing Lab': { 'lab.run': 'Run Tests' },
  Widgets: { 'widgets.view': 'See Widgets', 'widgets.manage': 'Manage and Create Widgets' },
  Integrations: { 'integrations.manage': 'Manage Integrations' },
  Analytics: { 'analytics.view': 'See Leads & Analytics' },
  Appointments: { 'appointments.view': 'See Appointments' },
  Reports: { 'reports.view': 'See Reports' },
  Teammates: { 'team.view': 'See Teammates', 'team.manage': 'Manage Teammates' },
  Billing: { 'billing.manage': 'Manage Subscriptions & Plans' },
};
const ALL = Object.values(PERMISSIONS).flatMap(Object.keys);
const viewer = ['agent.test', 'lab.run', 'helpdesk.view', 'widgets.view', 'analytics.view', 'appointments.view', 'reports.view'];
export const TEMPLATES = {
  member: { name: 'Member', perms: ALL.filter(p => !/^(team|billing|integrations)\./.test(p)) },
  viewer: { name: 'Viewer', perms: viewer },
  support: { name: 'Support Associate', perms: ['helpdesk.view', 'helpdesk.manage'] },
};
// First match wins. Paths not listed here keep their existing owner checks.
const RULES = [
  [/^helpdesk\/(list|detail)|^human\/list/, 'helpdesk.view'], [/^(helpdesk\/(update|reply)|human\/)/, 'helpdesk.manage'],
  [/^(email\/(status|pending|approve|reject|agent-stats)|(slack|zendesk)\/(pending|approve|reject))/, 'inbox.manage'],
  [/^(email\/|slack\/|zendesk\/|zoho\/|meta\/|whop\/(?!identity)|integrations\/|disconnect-|oauth\/(?!ticket|whop))/, 'integrations.manage'],
  [/^(deploy|knowledge\/(?!ingest)|scrape|crawl\/|bot\/|design\/)/, 'agent.edit'],
  [/^(analytics\/|calculate-roi)/, 'analytics.view'], [/^appointment\//, 'appointments.view'], [/^report\//, 'reports.view'],
  [/^(plan\/(select|checkout)|enterprise\/)/, 'billing.manage'],
  [/^company\/employees\/list/, 'team.view'], [/^company\/employees\//, 'team.manage'],
];

export function createTeam({ getDb, requireAuth, verifyIdToken, resolveOwnerContext, signLink, companyKey, limitsFor }) {
  const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
  const rolesOf = async (db, owner) => ({ ...TEMPLATES, ...((await db.collection('team_roles').doc(owner).get()).data()?.roles || {}) });
  // Effective permissions live on users/{email}.teamPerms (backend-written; Firestore rules read it). Unset = Member.
  const permsOf = async (db, ctx) => !ctx.isEmployee ? ALL : ctx.profile.teamPerms || TEMPLATES.member.perms;
  const customPlan = profile => ['Team+', 'Enterprise'].includes(limitsFor(profile).label);
  // Central check for teammates. Returns false after replying 403.
  async function gate(req, res, path) {
    const rule = RULES.find(([re]) => re.test(path.replace(/^\/api\//, '')));
    if (!rule || !req.headers.authorization) return true;
    const user = await verifyIdToken(req);
    if (!user?.email) return true; // the route's own auth rejects it
    const db = getDb(), ctx = await resolveOwnerContext(db, user.email);
    if (!ctx.isEmployee) return true;
    if (!(await permsOf(db, ctx)).includes(rule[1])) {
      res.status(403).json({ success: false, message: 'Your role does not allow this. Ask the workspace owner.' });
      return false;
    }
    req.teamAllowed = String(ctx.ownerEmail).toLowerCase();
    // Screens send the signed-in email as the workspace owner; point it at the real workspace.
    if (!rule[1].startsWith('team.')) for (const bag of [req.body, req.query])
      for (const k of ['ownerEmail', 'userEmail', 'email'])
        if (bag && String(bag[k] || '').toLowerCase() === user.email.toLowerCase()) bag[k] = ctx.ownerEmail;
    return true;
  }
  // Memberships are many-to-many: team_members/{sha(owner|email)}. users/{email} holds only the ACTIVE workspace.
  const members = db => db.collection('team_members');
  const mref = (db, owner, email) => members(db).doc(sha(`${owner}|${email}`));
  const listBy = async (db, field, value) => (await members(db).where(field, '==', value).get()).docs.map(d => d.data()).filter(m => m.email);
  async function activate(db, email, m) {
    const me = db.collection('users').doc(email), p = (await me.get()).data() || {};
    if (!m) return me.set({ accountType: 'company', employeeOf: null, employerOwnerEmail: null, employeeStatus: null, employeeLinkSig: null,
      teamPerms: null, pendingSetup: p.companyUsername === undefined }, { merge: true });
    const perms = (await rolesOf(db, m.owner))[m.roleId]?.perms || [];
    await me.set({ accountType: 'employee', employeeOf: m.key, employerOwnerEmail: m.owner, employeeStatus: 'active',
      employeeLinkSig: signLink(email, m.owner, m.key), teamPerms: perms, pendingSetup: false }, { merge: true });
  }
  // Records a membership for teammates who joined before memberships existed.
  async function migrate(db, email, p) {
    if (p.accountType !== 'employee' || !p.employerOwnerEmail || p.employeeStatus === 'removed') return;
    const ref = mref(db, p.employerOwnerEmail, email);
    if ((await ref.get()).exists) return;
    const old = (await members(db).doc(email).get()).data();
    await ref.set({ owner: p.employerOwnerEmail, email, key: p.employeeOf, status: p.employeeStatus || 'active',
      roleId: old?.owner === p.employerOwnerEmail ? old.roleId : 'member' });
  }
  async function team(db, owner, key) {
    const legacy = key ? (await db.collection('users').where('employeeOf', '==', key).get()).docs : [];
    for (const d of legacy) await migrate(db, d.id, d.data());
    return (await listBy(db, 'owner', owner)).filter(m => m.status !== 'removed');
  }
  async function detach(db, owner, email, status = 'removed') {
    await mref(db, owner, email).set({ owner, email, status }, { merge: true });
    const p = (await db.collection('users').doc(email).get()).data();
    if (p?.employerOwnerEmail === owner) await activate(db, email, null);
    const tickets = await db.collection('inbox_tickets').where('owner', '==', owner).where('assignee', '==', email).get();
    await Promise.all(tickets.docs.map(d => d.ref.update({ assignee: null })));
  }
  // The owner is deleting their account: teammates keep theirs and only lose this workspace.
  async function dropWorkspace(db, owner) {
    for (const m of await listBy(db, 'owner', owner)) {
      await detach(db, owner, m.email);
      await mref(db, owner, m.email).delete();
    }
  }
  const pending = async (db, owner) => (await db.collection('team_invites').where('owner', '==', owner).get()).docs
    .filter(d => !d.data().usedBy && d.data().expiresAt > Date.now()).length;

  async function handle(req, res, op) {
    if (req.method !== 'POST') return res.status(405).json({ success: false });
    const user = await requireAuth(req, res);
    if (!user) return;
    const db = getDb(), body = req.body || {}, fail = (message, code = 403) => res.status(code).json({ success: false, message });
    try {
      const me = db.collection('users').doc(user.email);
      let profile = (await me.get()).data() || {};
      await migrate(db, user.email, profile);
      if (op === 'workspaces' || op === 'switch' || op === 'leave') {
        const mine = (await listBy(db, 'email', user.email)).filter(m => m.status === 'active');
        const target = mine.find(m => m.owner === body.owner);
        if (op === 'switch') {
          if (body.owner && !target) return fail('You are not a member of that workspace.');
          await activate(db, user.email, target || null);
        }
        if (op === 'leave') {
          if (!target) return fail('You are not a member of that workspace.');
          await detach(db, target.owner, user.email);
        }
        profile = (await me.get()).data() || {};
        // Heal ghost accounts: pointing at a workspace they no longer belong to.
        if (profile.accountType === 'employee' && (profile.employeeStatus !== 'active' || !mine.some(m => m.owner === profile.employerOwnerEmail))) {
          await activate(db, user.email, null);
          profile = (await me.get()).data() || {};
        }
        const list = await Promise.all(mine.filter(m => !(op === 'leave' && m.owner === body.owner)).map(async m =>
          ({ owner: m.owner, name: (await db.collection('users').doc(m.owner).get()).data()?.companyUsername || m.key })));
        return res.json({ success: true, active: profile.accountType === 'employee' ? profile.employerOwnerEmail : '', workspaces: list });
      }
      if (op === 'join') {
        const ref = db.collection('team_invites').doc(sha(body.token)), inv = (await ref.get()).data();
        if (!inv || inv.usedBy || inv.expiresAt < Date.now()) return fail('This invite link is invalid or has expired.', 400);
        if (inv.owner === user.email) return fail('You already own this workspace.', 400);
        if (!(await rolesOf(db, inv.owner))[inv.roleId]) return fail('The role for this invite no longer exists.', 400);
        if ((await mref(db, inv.owner, user.email).get()).data()?.status === 'disabled') return fail('Your access is disabled.');
        const owner = (await db.collection('users').doc(inv.owner).get()).data();
        if (!owner) return fail('This workspace no longer exists.', 400);
        const others = (await team(db, inv.owner, inv.key)).filter(m => m.email !== user.email);
        if (others.length >= limitsFor(owner).maxSeats) return fail('This team is full.');
        const m = { owner: inv.owner, email: user.email, key: inv.key, roleId: inv.roleId, status: 'active' };
        await db.runTransaction(async tx => {
          if ((await tx.get(ref)).data()?.usedBy) throw new Error('This invite was already used.');
          tx.update(ref, { usedBy: user.email });
          tx.set(mref(db, inv.owner, user.email), m);
        });
        await activate(db, user.email, m);
        return res.json({ success: true });
      }
      const ctx = await resolveOwnerContext(db, user.email), owner = ctx.ownerEmail;
      const mine = await permsOf(db, ctx), roles = await rolesOf(db, owner);
      const manage = mine.includes('team.manage'), within = perms => (perms || []).every(p => mine.includes(p));
      const key = companyKey((ctx.ownerProfile || {}).companyUsername || '');
      if (op === 'state') {
        if (!ctx.isEmployee && !key) return fail('Set up your workspace name first.', 400);
        if (!manage && !mine.includes('team.view')) return res.json({ success: true, mine, hidden: true });
        return res.json({ success: true, mine, manage, customAllowed: customPlan(ctx.ownerProfile), roles,
          members: (await team(db, owner, key)).map(m => ({ email: m.email, roleId: m.roleId })),
          permissions: PERMISSIONS, templates: Object.keys(TEMPLATES) });
      }
      if (!manage) return fail('You cannot manage teammates.');
      const id = String(body.roleId || ''), role = roles[id];
      const locked = () => fail('Custom roles need the Team+ or Enterprise plan.');
      if ((op === 'save-role' || (role && !TEMPLATES[id] && (op === 'invite' || op === 'assign'))) && !customPlan(ctx.ownerProfile)) return locked();
      if (op === 'save-role' || op === 'delete-role') {
        if (TEMPLATES[id] || (role && !within(role.perms))) return fail('That role cannot be changed.');
        const ref = db.collection('team_roles').doc(owner), custom = (await ref.get()).data()?.roles || {};
        if (op === 'delete-role') delete custom[id];
        else {
          const name = String(body.name || '').trim().slice(0, 40), perms = ALL.filter(p => body.perms?.includes(p));
          if (!name || !within(perms)) return fail('Enter a name. You can only grant permissions you have.', 400);
          if (!role && Object.keys(custom).length >= 30) return fail('Role limit reached.', 400);
          custom[role ? id : 'r_' + crypto.randomBytes(6).toString('hex')] = { name, perms };
        }
        await ref.set({ roles: custom });
        // Push the change to everyone holding this role (a deleted role grants nothing).
        for (const m of (await team(db, owner, key)).filter(m => m.roleId === id)) {
          const u = db.collection('users').doc(m.email);
          if ((await u.get()).data()?.employerOwnerEmail === owner) await u.update({ teamPerms: custom[id]?.perms || [] });
        }
        return res.json({ success: true });
      }
      if (op === 'invite') {
        if (!role || !within(role.perms) || !key) return fail('Choose a role you are allowed to grant.', 400);
        if ((await team(db, owner, key)).length + await pending(db, owner) >= limitsFor(ctx.ownerProfile).maxSeats)
          return fail('No free seats. Pending invites count toward the limit.');
        const token = crypto.randomBytes(24).toString('base64url');
        await db.collection('team_invites').doc(sha(token)).set({ owner, key, roleId: id, expiresAt: Date.now() + 7 * 864e5 });
        return res.json({ success: true, link: `${String(process.env.APP_URL || 'https://meboragents.com').replace(/\/$/, '')}/?invite=${token}` });
      }
      if (op === 'assign' || op === 'remove') {
        const email = String(body.email || ''), m = (await mref(db, owner, email).get()).data();
        if (!m || m.status === 'removed' || email === user.email || !within(roles[m.roleId]?.perms)) return fail('You cannot change this teammate.');
        if (op === 'remove') await detach(db, owner, email);
        else if (!role || !within(role.perms)) return fail('You cannot grant that role.');
        else {
          await mref(db, owner, email).update({ roleId: id });
          const u = db.collection('users').doc(email);
          if ((await u.get()).data()?.employerOwnerEmail === owner) await u.update({ teamPerms: role.perms });
        }
        return res.json({ success: true });
      }
      return res.status(404).json({ success: false });
    } catch (e) { console.error('[Team]', op, e.message); return fail('Request failed. Try again.', 500); }
  }
  return { gate, handle, dropWorkspace };
}