import crypto from 'node:crypto';
export const PERMISSIONS = {
  Agent: { 'agent.edit': 'Editing (Full)', 'agent.test': 'Testing (Full)' },
  Helpdesk: { 'helpdesk.view': 'View Tickets', 'helpdesk.manage': 'Answer & Manage Tickets' },
  Inbox: { 'inbox.manage': 'Manage Inbox' },
  'Builder Mode': { 'builder.access': 'Access Builder Mode' },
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
  [/^(email\/|slack\/|zendesk\/|meta\/|whop\/(?!identity)|integrations\/|disconnect-|oauth\/(?!ticket|whop))/, 'integrations.manage'],
  [/^(deploy|knowledge\/(?!ingest)|scrape|crawl\/|bot\/|design\/)/, 'agent.edit'],
  [/^(analytics\/|calculate-roi)/, 'analytics.view'], [/^appointment\//, 'appointments.view'], [/^report\//, 'reports.view'],
  [/^(plan\/(select|checkout)|enterprise\/)/, 'billing.manage'],
  [/^company\/employees\/list/, 'team.view'], [/^company\/employees\//, 'team.manage'],
];

export function createTeam({ getDb, requireAuth, verifyIdToken, resolveOwnerContext, signLink, companyKey, limitsFor, countSeats }) {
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
  async function handle(req, res, op) {
    if (req.method !== 'POST') return res.status(405).json({ success: false });
    const user = await requireAuth(req, res);
    if (!user) return;
    const db = getDb(), body = req.body || {}, fail = (message, code = 403) => res.status(code).json({ success: false, message });
    try {
      if (op === 'join') {
        const ref = db.collection('team_invites').doc(sha(body.token)), inv = (await ref.get()).data();
        if (!inv || inv.usedBy || inv.expiresAt < Date.now()) return fail('This invite link is invalid or has expired.', 400);
        const me = db.collection('users').doc(user.email), p = (await me.get()).data() || {};
        const bots = await db.collection('user_bots').where('owner', '==', user.email).limit(1).get();
        if (inv.owner === user.email || !bots.empty) return fail('This account owns a workspace. Use a different email.', 400);
        if (p.employeeStatus === 'disabled' && p.employerOwnerEmail === inv.owner) return fail('Your access is disabled.');
        const owner = (await db.collection('users').doc(inv.owner).get()).data() || {};
        const granted = (await rolesOf(db, inv.owner))[inv.roleId]?.perms;
        if (!granted) return fail('The role for this invite no longer exists.', 400);
        const limit = limitsFor(owner).maxSeats;
        if (await countSeats(db, inv.key) >= limit) return fail('This team is full.');
        await db.runTransaction(async tx => {
          if ((await tx.get(ref)).data()?.usedBy) throw new Error('This invite was already used.');
          tx.update(ref, { usedBy: user.email });
          tx.set(me, { accountType: 'employee', employeeOf: inv.key, employeeStatus: 'active', pendingSetup: false,
            employerOwnerEmail: inv.owner, employeeLinkSig: signLink(user.email, inv.owner, inv.key), connectedAt: new Date().toISOString(), teamPerms: granted }, { merge: true });
          tx.set(db.collection('team_members').doc(user.email), { owner: inv.owner, roleId: inv.roleId });
        });
        return res.json({ success: true });
      }
      const ctx = await resolveOwnerContext(db, user.email), owner = ctx.ownerEmail;
      const mine = await permsOf(db, ctx), roles = await rolesOf(db, owner);
      const manage = mine.includes('team.manage'), within = perms => (perms || []).every(p => mine.includes(p));
      const key = companyKey((ctx.ownerProfile || {}).companyUsername || '');
      if (op === 'state') {
        if (!ctx.isEmployee && !key) return fail('Set up your workspace name first.', 400);
        if (!manage && !mine.includes('team.view')) return res.json({ success: true, mine, hidden: true });
        const users = await db.collection('users').where('employeeOf', '==', key).get();
        const members = await Promise.all(users.docs.filter(d => d.data().employerOwnerEmail === owner && d.data().employeeStatus !== 'removed')
          .map(async d => ({ email: d.id, roleId: (await db.collection('team_members').doc(d.id).get()).data()?.roleId || 'member' })));
        return res.json({ success: true, mine, manage, customAllowed: customPlan(ctx.ownerProfile), roles, members, permissions: PERMISSIONS, templates: Object.keys(TEMPLATES) });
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
        const holders = await db.collection('team_members').where('owner', '==', owner).get();
        await Promise.all(holders.docs.filter(d => d.data().roleId === id)
          .map(d => db.collection('users').doc(d.id).update({ teamPerms: custom[id]?.perms || [] })));
        return res.json({ success: true });
      }
      if (op === 'invite') {
        if (!role || !within(role.perms) || !key) return fail('Choose a role you are allowed to grant.', 400);
        const token = crypto.randomBytes(24).toString('base64url');
        await db.collection('team_invites').doc(sha(token)).set({ owner, key, roleId: id, expiresAt: Date.now() + 7 * 864e5 });
        return res.json({ success: true, link: `${String(process.env.APP_URL || 'https://meboragents.com').replace(/\/$/, '')}/?invite=${token}` });
      }
      if (op === 'assign' || op === 'remove') {
        const email = String(body.email || ''), ref = db.collection('users').doc(email || '_'), p = (await ref.get()).data();
        const current = (await db.collection('team_members').doc(email || '_').get()).data()?.roleId || 'member';
        if (email === user.email || p?.employerOwnerEmail !== owner || !within(roles[current]?.perms)) return fail('You cannot change this teammate.');
        if (op === 'remove') await ref.update({ employeeStatus: 'removed' });
        else if (!role || !within(role.perms)) return fail('You cannot grant that role.');
        else {
          await db.collection('team_members').doc(email).set({ owner, roleId: id });
          await ref.update({ teamPerms: role.perms });
        }
        return res.json({ success: true });
      }
      return res.status(404).json({ success: false });
    } catch (e) { console.error('[Team]', op, e.message); return fail('Request failed. Try again.', 500); }
  }
  return { gate, handle };
}