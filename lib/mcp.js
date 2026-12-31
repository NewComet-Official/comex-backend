import crypto from 'crypto';

const SITE = 'https://meboragents.com';
const RESOURCE = `${SITE}/api/mcp`;
const PLANS = ['team', 'teamplus', 'enterprise'];
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const sha = v => crypto.createHash('sha256').update(String(v)).digest('base64url');
const rand = () => crypto.randomBytes(32).toString('base64url');

const obj = v => v && Object.getPrototypeOf(v) === Object.prototype;
const HIDDEN = '[hidden]';
const SECRET = /(token|secret|password|api_?key|authorization|credential|enc$)/i;
const redact = v => Array.isArray(v) ? v.map(redact) : obj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x && typeof x === 'string' && SECRET.test(k) ? HIDDEN : redact(x)])) : v;
const merge = (a, b) => obj(a) && obj(b) ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map(k => [k, k in b ? merge(a[k], b[k]) : a[k]])) : b;
const origin = u => { try { return new URL(u).origin; } catch { return null; } };
const newest = snap => snap.docs.map(x => ({ id: x.id, ...x.data() })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
const page = (rows, a) => { const offset = Math.max(0, Number(a.offset) || 0); return { total: rows.length, offset, items: rows.slice(offset, offset + 50) }; };

// Settings an AI app may change. Secrets, uploaded file text and database connections stay dashboard-only.
const EDITABLE = {
  displayName: 'string', url: 'string', position: 'string', modelKey: 'string', personality: 'string', logoBase64: 'string',
  channels: 'array', subAgents: 'array', agentActions: 'array', pinnedQA: 'array', procedures: 'array',
  knowledgeContext: 'object', designConfig: 'object', behaviorConfig: 'object', messageConfig: 'object', toolsConfig: 'object',
  emailConfig: 'object', slackConfig: 'object', zendeskConfig: 'object', metaConfig: 'object', uiWidgetSelection: 'object',
};
// Everything the dashboard itself sends on save; handleDeploy treats missing ones as removed.
const CONFIG_KEYS = [...Object.keys(EDITABLE), 'name', 'agentBuildMode', 'createdAt', 'telegramConfig', 'integrations', 'uiWidgets'];

export function createMcp(d) {
  const key = () => sha('mcp:' + (process.env.OAUTH_STATE_SECRET || process.env.EMAIL_CRED_KEY || (() => { throw new Error('Missing OAUTH_STATE_SECRET'); })()));
  const mac = s => crypto.createHmac('sha256', key()).update(s).digest('base64url');
  const sign = o => { const b = Buffer.from(JSON.stringify(o)).toString('base64url'); return `${b}.${mac(b)}`; };
  const open = (t, typ) => {
    const [b, s] = String(t || '').split('.');
    if (!b || !s || sha(s) !== sha(mac(b))) return null;
    const o = JSON.parse(Buffer.from(b, 'base64url'));
    return o.typ === typ && (!o.exp || o.exp > Date.now()) ? o : null;
  };
  const fail = (res, status, error, message) => res.status(status).json({ error, error_description: message, message });
  const validRedirect = u => {
    try {
      const x = new URL(u);
      return !x.hash && (x.protocol === 'https:' || ['cursor:', 'vscode:', 'vscode-insiders:'].includes(x.protocol)
        || (x.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(x.hostname)));
    } catch { return false; }
  };

  async function account(db, email) {
    const ctx = await d.resolveOwnerContext(db, email);
    const limits = d.resolvePlanLimits(ctx.ownerProfile);
    return { owner: ctx.ownerEmail, ok: PLANS.includes(limits.tier), helpdesk: !!limits.features?.helpdeskInbox };
  }

  function tokens(id) {
    const refresh = `${id}.${rand()}`;
    return { hash: sha(refresh), body: { access_token: sign({ typ: 'at', g: id, exp: Date.now() + 3600e3 }), token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope: 'agents' } };
  }

  async function token(db, b, res) {
    res.setHeader('Cache-Control', 'no-store');
    const bad = () => fail(res, 400, 'invalid_grant', 'Invalid or expired grant.');
    if (b.grant_type === 'authorization_code') {
      const ref = db.collection('mcp_codes').doc(sha(b.code));
      const c = await db.runTransaction(async tx => { const s = await tx.get(ref); if (s.exists) tx.delete(ref); return s.data(); });
      if (!c || c.exp < Date.now() || c.clientId !== b.client_id || c.redirect !== b.redirect_uri || sha(b.code_verifier) !== c.challenge) return bad();
      const grant = db.collection('mcp_grants').doc();
      const t = tokens(grant.id);
      await grant.set({ email: c.email, app: c.app, host: c.host, write: !!c.write, v: c.v || 1, clientId: c.clientId, refreshHash: t.hash, createdAt: Date.now() });
      return res.status(200).json(t.body);
    }
    if (b.grant_type === 'refresh_token') {
      const id = String(b.refresh_token || '').split('.')[0];
      if (!id) return bad();
      const ref = db.collection('mcp_grants').doc(id);
      const t = tokens(id);
      const ok = await db.runTransaction(async tx => {
        const g = (await tx.get(ref)).data();
        if (!g || g.refreshHash !== sha(b.refresh_token) || g.clientId !== b.client_id) return false;
        tx.update(ref, { refreshHash: t.hash });
        return true;
      });
      return ok ? res.status(200).json(t.body) : bad();
    }
    return fail(res, 400, 'unsupported_grant_type', 'Unsupported grant type.');
  }

  const str = description => ({ type: 'string', description });
  const tool = (name, description, props = {}, readOnly = true, optional = []) => ({ name, description, inputSchema: { type: 'object', properties: props, required: Object.keys(props).filter(k => !optional.includes(k)) }, annotations: { readOnlyHint: readOnly } });
  const AGENT = str('Agent id from list_agents');
  const TOOLS = [
    tool('whoami', 'Show the connected account and plan access.'),
    tool('get_agent', 'Get an agent\'s full details and settings. Secrets show as [hidden].', { agent_id: AGENT }),
    tool('update_agent', `Change a live agent\'s settings. Call get_agent first and confirm the changes with the user. Objects are merged; arrays are replaced whole (keep action header values as [hidden] to preserve them). Editable: ${Object.keys(EDITABLE).join(', ')}. In knowledgeContext only systemPrompt and additionalLinks. New links are not crawled until the agent is re-synced in the dashboard.`, { agent_id: AGENT, changes: { type: 'object', description: 'Only the settings to change' } }, false),
    tool('get_account', 'Account display name, username, email and role.'),
    tool('get_plan_and_billing', 'Plan, limits, usage, credits, billing and invoices (account owner only).'),
    tool('list_employees', 'View employees and seat usage (account owner only, read-only).'),
    tool('list_feedback', 'Star ratings left by visitors (account owner only).', { agent_id: AGENT, offset: str('For paging') }, true, ['agent_id', 'offset']),
    tool('list_reports', 'Problem reports submitted by visitors (account owner only).', { agent_id: AGENT, offset: str('For paging') }, true, ['agent_id', 'offset']),
    tool('list_inbox_tickets', 'List Inbox tickets (human handoff requests). Separate from Helpdesk conversations.', { status: str('Ticket status'), offset: str('For paging') }, true, ['status', 'offset']),
    tool('get_helpdesk_overview', 'Helpdesk and Inbox counts, team availability and inbox settings.'),
    tool('list_widgets', 'List the widgets in Widget Studio.'),
    tool('get_widget', 'Show one widget\'s full design and the agents using it.', { widget_id: str('From list_widgets') }),
    tool('update_widget', 'Edit a widget (account owner only). Confirm with the user first. config keys are merged; fields and steps are replaced whole. Set publish=true to also update live agents using it.', { widget_id: str('From list_widgets'), name: str('Widget name'), config: { type: 'object' }, publish: { type: 'boolean' } }, false, ['name', 'config', 'publish']),
    tool('get_agent_analytics', 'Messages, conversations, fallbacks, leads, sentiment and channels for one agent, or all agents if agent_id is omitted.', { agent_id: AGENT, days: str('1-90, default 7') }, true, ['agent_id', 'days']),
    tool('list_conversations', 'List or search recent conversations (account owner only).', { agent_id: AGENT, query: str('Text to find') }, true, ['query']),
    tool('get_conversation', 'Read one conversation (account owner only).', { agent_id: AGENT, conversation_id: str('From list_conversations') }),
    tool('list_leads', 'List captured leads (account owner only).', { agent_id: AGENT }),
    tool('list_appointments', 'List booked appointments, for one agent or all (account owner only).', { agent_id: AGENT, offset: str('For paging') }, true, ['agent_id', 'offset']),
    tool('list_ticket_statuses', 'List help desk ticket statuses.'),
    tool('list_tickets', 'List or search help desk tickets.', { status: str('new, on_you, on_hold or resolved'), query: str('Text to find'), offset: str('For paging') }, true, ['status', 'query', 'offset']),
    tool('get_ticket', 'Read a ticket and its messages.', { ticket_id: str('From list_tickets') }),
    tool('update_ticket', 'Change ticket status, or pause and resume the AI.', { ticket_id: str('From list_tickets'), status: str('new, on_you, on_hold or resolved'), ai_paused: { type: 'boolean' } }, false, ['status', 'ai_paused']),
    tool('reply_to_ticket', 'Send a reply to a real customer. Confirm the exact text with the user first.', { ticket_id: str('From list_tickets'), text: str('Reply text') }, false),
    tool('list_agents', 'List the user\'s MeborAgents agents and their ids.'),
    tool('ask_agent', 'Ask an agent a question. Uses the account\'s credits and may run the agent\'s actions.', { agent_id: AGENT, question: str('Question for the agent') }, false),
    tool('list_knowledge_bases', 'List the document titles in an agent\'s knowledge base.', { agent_id: AGENT }),
    tool('search_knowledge_base', 'Search an agent\'s knowledge base.', { agent_id: AGENT, query: str('Search query') }),
    tool('get_document', 'Retrieve one knowledge base document by title.', { agent_id: AGENT, title: str('Exact document title') }),
  ];

  async function analytics(db, id, days) {
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const rows = (await db.collection('user_bots').doc(id).collection('chats').where('createdAt', '>=', since).orderBy('createdAt', 'desc').limit(3000).get()).docs.map(x => x.data());
    const count = f => rows.filter(f).length;
    const by = f => rows.reduce((o, r) => { const k = r[f] || 'unknown'; o[k] = (o[k] || 0) + 1; return o; }, {});
    return { days, messages: rows.length, conversations: new Set(rows.map(r => r.conversationId)).size, fallbacks: count(r => r.fallback), leads_captured: count(r => r.isLeadCaptured), human_requests: count(r => r.humanRequested), credit_blocked: count(r => r.creditBlocked), channels: by('source'), sentiment: by('sentimentLabel'), truncated: rows.length === 3000 };
  }

  const owned = async (db, col, owner) => newest(await db.collection(col).where('owner', '==', owner).get());
  const agentsOf = async (db, owner) => (await owned(db, 'user_bots', owner)).filter(b => !b.deletedAt);
  // Teammates are checked per tool in run(); anything not listed there is owner-only.
  const ownerOnly = () => {};
  const TOOL_PERMS = [[/^(whoami|get_account|list_ticket_statuses|list_agents)$/, ''], [/billing/, 'billing.manage'], [/employee/, 'team.view'],
    [/report/, 'reports.view'], [/appointment/, 'appointments.view'], [/lead|analytics/, 'analytics.view'], [/^(list|get)_widgets?$/, 'widgets.view'],
    [/widget/, 'widgets.manage'], [/^(update_ticket|reply_to_ticket|create_.*ticket)/, 'helpdesk.manage'], [/inbox/, 'inbox.manage'],
    [/ticket|helpdesk|conversation/, 'helpdesk.view'], [/^ask_agent$/, 'agent.test'], [/agent|knowledge|document/, 'agent.edit']];
  async function allowTool(db, email, owner, name) {
    if (email === owner) return;
    const perms = (await db.collection('users').doc(email).get()).data()?.teamPerms
      || ['agent.edit', 'agent.test', 'helpdesk.view', 'helpdesk.manage', 'inbox.manage', 'widgets.view', 'widgets.manage', 'analytics.view', 'appointments.view', 'reports.view'];
    const need = TOOL_PERMS.find(([re]) => re.test(name))?.[1];
    if (need === undefined || (need && !perms.includes(need))) throw new Error('Your role does not allow this.');
  }
  const canEdit = grant => { if (!grant.write || !(grant.v >= 2)) throw new Error('Editing is not allowed on this connection. Disconnect it, reconnect, and tick the box that allows changes.'); };

  async function accountTools(db, owner, name, a, grant) {
    const email = grant.email;
    const me = (await db.collection('users').doc(email).get()).data() || {};
    const boss = email === owner ? me : (await db.collection('users').doc(owner).get()).data() || {};
    const company = boss.companyUsername || null;
    if (name === 'get_account') {
      const c = company ? (await db.collection('companies').doc(company).get()).data() : null;
      return { display_name: me.displayName || me.name || null, username: c?.displayUsername || (company ? '@' + company : null), email, role: email === owner ? 'owner' : 'employee', workspace_owner: owner };
    }
    if (name === 'get_plan_and_billing') {
      ownerOnly(email, owner);
      const usage = await d.buildUsageSnapshot(db, owner);
      const inv = await db.collection('enterprise_invoices').where('ownerEmail', '==', owner).get();
      return { ...usage, subscription_status: boss.entitlement?.status || null, billing_status: boss.entitlement?.billingStatus || null, invoices: newest(inv).slice(0, 24).map(i => ({ period: i.period, total: i.total, status: i.status, breakdown: i.breakdown })) };
    }
    if (name === 'list_employees') {
      ownerOnly(email, owner);
      const rows = company ? (await db.collection('users').where('employeeOf', '==', company).get()).docs : [];
      const employees = rows.map(x => ({ email: x.id, name: x.data().displayName || x.data().name || null, status: x.data().employeeStatus || 'active', connected_at: x.data().connectedAt || null }));
      return { seats_used: employees.filter(e => e.status !== 'removed').length, seat_limit: d.resolvePlanLimits(boss).maxSeats, employees };
    }
    if (['list_appointments', 'list_feedback', 'list_reports'].includes(name)) {
      ownerOnly(email, owner);
      let rows = await owned(db, name === 'list_appointments' ? 'appointments' : 'reports', owner);
      if (a.agent_id) rows = rows.filter(r => r.businessId === a.agent_id);
      if (name !== 'list_feedback') return page(rows, a);
      rows = rows.filter(r => r.feedbackRating);
      const average = rows.length ? Math.round(rows.reduce((s, r) => s + r.feedbackRating, 0) / rows.length * 10) / 10 : null;
      return { average_rating: average, ...page(rows.map(r => ({ agent: r.botName, rating: r.feedbackRating, comment: r.writtenReport, reply_rated: r.botMessage, at: r.createdAt })), a) };
    }
    if (name === 'list_inbox_tickets') return page((await owned(db, 'inbox_tickets', owner)).filter(t => !a.status || t.status === a.status), a);
    if (name === 'get_helpdesk_overview') {
      const tally = rows => rows.reduce((o, r) => { const k = r.status || 'new'; o[k] = (o[k] || 0) + 1; return o; }, {});
      const [threads, tickets, people, settings] = await Promise.all([
        owned(db, 'helpdesk_conversations', owner), owned(db, 'inbox_tickets', owner), owned(db, 'human_presence', owner),
        db.collection('inbox_settings').where('owner', '==', owner).get()]);
      return { helpdesk_by_status: tally(threads), inbox_by_status: tally(tickets),
        team: people.map(p => ({ name: p.name, email: p.email, role: p.role, available: !!p.available, online: Date.now() - (p.lastSeen || 0) < 90000 })),
        inbox_settings: settings.docs[0]?.data() || null };
    }
    if (name === 'list_widgets') return (await owned(db, 'user_widgets', owner)).map(w => ({ widget_id: w.id, name: w.name, category: w.category, title: w.config?.title, updated_at: w.updatedAt }));

    const id = String(a.widget_id || '');
    const ref = /^[^/]+$/.test(id) ? db.collection('user_widgets').doc(id) : null;
    const w = ref && (await ref.get()).data();
    if (!w || w.owner !== owner) throw new Error('Widget not found.');
    const users = (await agentsOf(db, owner)).filter(b => (b.uiWidgets?.[w.category] || []).some(x => x.id === id));
    if (name === 'get_widget') return { widget_id: id, ...w, owner: undefined, used_by: users.map(b => ({ agent_id: b.id, name: b.displayName || b.name })) };
    ownerOnly(email, owner);
    canEdit(grant);
    if (a.config !== undefined && !obj(a.config)) throw new Error('config must be an object.');
    const next = { name: String(a.name || w.name).slice(0, 100), config: { ...w.config, ...a.config }, updatedAt: new Date().toISOString() };
    if (JSON.stringify(next.config).length > 100000) throw new Error('Widget design is too large.');
    await ref.update(next);
    if (a.publish === true) {
      for (const b of users) {
        const list = b.uiWidgets[w.category].map(x => x.id === id ? { id, category: w.category, name: next.name, config: next.config } : x);
        await db.collection('user_bots').doc(b.id).update({ [`uiWidgets.${w.category}`]: list });
      }
    }
    return { saved: true, published_to: a.publish === true ? users.map(b => b.id) : [], note: a.publish !== true && users.length ? 'Live agents still show the old design. Use publish=true to update them.' : undefined };
  }

  async function updateAgent(db, owner, id, bot, changes, grant, req) {
    ownerOnly(grant.email, owner);
    canEdit(grant);
    if (!obj(changes) || !Object.keys(changes).length) throw new Error('changes must be a non-empty object.');
    for (const [k, v] of Object.entries(changes)) {
      const type = Array.isArray(v) ? 'array' : obj(v) ? 'object' : typeof v;
      if (EDITABLE[k] !== type) throw new Error(EDITABLE[k] ? `${k} must be of type ${EDITABLE[k]}.` : `${k} cannot be edited here.`);
    }
    if (Object.keys(changes.knowledgeContext || {}).some(k => !['systemPrompt', 'additionalLinks'].includes(k))) throw new Error('In knowledgeContext only systemPrompt and additionalLinks can be edited.');

    const next = { ...changes };
    if (next.agentActions) {
      next.agentActions = next.agentActions.map(action => {
        const old = (bot.agentActions || []).find(o => o.id === action.id);
        const headers = (action.headers || []).map(h => {
          if (h.value !== HIDDEN) return h;
          // A stored secret is only reused for the same server, so it can't be redirected elsewhere.
          const kept = old && origin(old.url) === origin(action.url) && (old.headers || []).find(o => o.key === h.key);
          if (!kept) throw new Error(`Enter the value for header ${h.key} in the dashboard.`);
          return kept;
        });
        return { ...action, headers };
      });
    }
    const botData = { id, ...Object.fromEntries(CONFIG_KEYS.filter(k => bot[k] !== undefined).map(k => [k, bot[k]])) };
    for (const [k, v] of Object.entries(next)) botData[k] = EDITABLE[k] === 'object' && k !== 'uiWidgetSelection' ? merge(botData[k] || {}, v) : v;

    if (next.uiWidgetSelection) {
      const library = await owned(db, 'user_widgets', owner);
      botData.uiWidgets = Object.fromEntries(Object.entries(next.uiWidgetSelection).map(([category, ids]) => [category, [].concat(ids).map(wid => {
        const w = library.find(x => x.id === wid && x.category === category);
        if (!w) throw new Error(`Widget ${wid} not found in category ${category}.`);
        return { id: w.id, category, name: w.name, config: w.config };
      })]));
    }

    let status = 200, out;
    const res = { status(s) { status = s; return this; }, json(x) { out = x; return this; } };
    await d.deploy({ method: 'POST', headers: req.headers, socket: req.socket, body: { botData, ownerEmail: owner }, mcpUser: { email: grant.email, email_verified: true } }, res);
    if (status !== 200 || !out?.success) throw new Error(out?.message || 'Could not save the agent.');
    return { saved: true, agent_id: id, channels: out.channels, model: out.modelKey, warnings: out.featureWarnings };
  }

  async function run(db, owner, grantId, name, a, grant, req) {
    await allowTool(db, grant.email, owner, name);
    const email = grant.email;
    if (name === 'whoami') return { signed_in_as: email, workspace_owner: owner };
    if (name === 'list_ticket_statuses') return ['new', 'on_you', 'on_hold', 'resolved'];
    if (['get_account', 'get_plan_and_billing', 'list_employees', 'list_appointments', 'list_feedback', 'list_reports', 'list_inbox_tickets', 'get_helpdesk_overview', 'list_widgets', 'get_widget', 'update_widget'].includes(name)) return accountTools(db, owner, name, a, grant);
    if (name === 'get_agent_analytics') {
      const days = Math.min(90, Math.max(1, Number(a.days) || 7));
      if (!a.agent_id) return Promise.all((await agentsOf(db, owner)).map(async b => ({ agent_id: b.id, name: b.displayName || b.name, ...await analytics(db, b.id, days) })));
      const b = (await agentsOf(db, owner)).find(x => x.id === a.agent_id);
      if (!b) throw new Error('Agent not found.');
      return analytics(db, b.id, days);
    }
    if (['list_tickets', 'get_ticket', 'update_ticket', 'reply_to_ticket'].includes(name)) {
      const writes = name === 'update_ticket' || name === 'reply_to_ticket';
      if (writes && !grant.write) throw new Error('This connection is read-only. Disconnect it, reconnect, and tick "Allow replies and ticket changes".');
      const op = { list_tickets: 'list', get_ticket: 'detail', update_ticket: 'update', reply_to_ticket: 'reply' }[name];
      const body = { id: a.ticket_id, status: a.status, aiPaused: a.ai_paused, text: a.text };
      let out;
      const fake = { status() { return this; }, json(x) { out = x; } };
      await d.helpdesk.handle({ method: 'POST', body, mcpUser: { email: grant.email } }, fake, op);
      if (!out?.success) throw new Error(out?.message || 'Help desk request failed.');
      if (name !== 'list_tickets') return out;
      const q = String(a.query || '').toLowerCase();
      return page(out.threads.filter(t => (!a.status || t.status === a.status) && (!q || `${t.title} ${t.lastMessage} ${t.requestor}`.toLowerCase().includes(q))).map(t => ({ ticket_id: t.id, title: t.title, status: t.status, channel: t.channel, agent: t.botName, requestor: t.requestor, last_message: t.lastMessage, updated_at: t.updatedAt })), a);
    }
    if (name === 'list_agents') {
      const snap = await db.collection('user_bots').where('owner', '==', owner).get();
      return snap.docs.filter(x => !x.data().deletedAt).map(x => ({ agent_id: x.id, name: x.data().displayName || x.data().name || 'Assistant' }));
    }
    const id = String(a.agent_id || '');
    const bot = /^[^/]+$/.test(id) ? (await db.collection('user_bots').doc(id).get()).data() : null;
    if (!bot || bot.owner !== owner || bot.deletedAt) throw new Error('Agent not found.');
    if (name === 'ask_agent') {
      if (await d.isRateLimitedDistributed(db, `mcp:${grantId}`, 20, 60000)) throw new Error('Too many questions. Try again in a minute.');
      const r = await d.generateBotReply({ db, businessId: id, userMsg: String(a.question || ''), source: 'mcp' });
      await d.logChat(db, id, `mcp-${grantId}`, String(a.question), r.answer, true, false, { source: 'mcp' });
      return r.answer;
    }
    const botRef = db.collection('user_bots').doc(id);
    if (name === 'get_agent') {
      const { logoBase64, knowledgeContext: { fileContents, databaseSources, ...knowledge } = {}, agentActions, ...rest } = bot;
      return redact({ agent_id: id, ...rest, has_logo: !!logoBase64, knowledgeContext: knowledge, database_sources: (databaseSources || []).map(s => s.service),
        agentActions: (agentActions || []).map(x => ({ ...x, headers: (x.headers || []).map(h => ({ key: h.key, value: HIDDEN })) })) });
    }
    if (name === 'update_agent') return updateAgent(db, owner, id, bot, a.changes, grant, req);
    if (['list_conversations', 'get_conversation', 'list_leads'].includes(name)) {
      if (email !== owner) throw new Error('Only the account owner can read customer data.');
      const chats = botRef.collection('chats');
      if (name === 'list_conversations') {
        const q = String(a.query || '').toLowerCase();
        const found = new Map();
        for (const x of (await chats.orderBy('createdAt', 'desc').limit(1000).get()).docs) {
          const r = x.data();
          if (q && !`${r.question} ${r.answer}`.toLowerCase().includes(q)) continue;
          if (!found.has(r.conversationId)) found.set(r.conversationId, { conversation_id: r.conversationId, last_at: r.createdAt, channel: r.source, last_question: String(r.question).slice(0, 200) });
        }
        return [...found.values()].slice(0, 30);
      }
      if (name === 'get_conversation') {
        const rows = (await chats.where('conversationId', '==', String(a.conversation_id)).limit(200).get()).docs.map(x => x.data());
        return rows.sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt))).map(r => ({ at: r.createdAt, question: r.question, answer: r.answer }));
      }
      const source = db.collection('leads').where('businessId', '==', id);
      return (await source.limit(100).get()).docs.map(x => x.data());
    }
    await d.ensureKnowledgeIndex(db, id, { budgetMs: 8000 });
    const chunks = db.collection('knowledge_chunks').where('botId', '==', id);
    if (name === 'list_knowledge_bases') return [...new Set((await chunks.select('title').limit(3000).get()).docs.map(x => x.get('title')))];
    if (name === 'search_knowledge_base') return d.ragAssembleContext(await d.ragRetrieve(db, id, String(a.query || '').slice(0, 1000))) || 'No matches.';
    if (name === 'get_document') {
      const docs = (await chunks.where('title', '==', String(a.title)).limit(200).get()).docs.map(x => x.data()).sort((x, y) => x.idx - y.idx);
      return docs.map(x => x.text).join('\n\n').slice(0, 60000) || 'Document not found.';
    }
    throw new Error('Unknown tool.');
  }

  async function rpc(req, res, db, msg) {
    const at = open((req.headers.authorization || '').replace(/^Bearer /i, ''), 'at');
    const grant = at && (await db.collection('mcp_grants').doc(at.g).get()).data();
    if (!grant) {
      res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${SITE}/.well-known/oauth-protected-resource/api/mcp"`);
      return fail(res, 401, 'invalid_token', 'Sign in required.');
    }
    if (req.method !== 'POST') return res.status(405).end();
    if (msg.id === undefined) return res.status(202).end();
    const reply = x => res.status(200).json({ jsonrpc: '2.0', id: msg.id, ...x });
    const p = msg.params || {};
    if (msg.method === 'initialize') return reply({ result: { protocolVersion: VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'MeborAgents', version: '1.1.0' } } });
    if (msg.method === 'ping') return reply({ result: {} });
    if (msg.method === 'tools/list') return reply({ result: { tools: TOOLS } });
    if (msg.method !== 'tools/call') return reply({ error: { code: -32601, message: 'Method not found' } });
    try {
      const { owner, ok, helpdesk } = await account(db, grant.email);
      if (!ok) throw new Error('MCP requires a Team, Team+ or Enterprise plan.');
      // Covers the tools that read ticket collections directly, not only those that go through the Helpdesk.
      if (!helpdesk && /inbox|helpdesk|ticket/.test(p.name)) throw new Error('Helpdesk & Inbox needs the Team+ plan or higher.');
      const out = await run(db, owner, at.g, p.name, p.arguments || {}, grant, req);
      return reply({ result: { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }] } });
    } catch (e) {
      console.warn('[MCP]', e.message);
      return reply({ result: { isError: true, content: [{ type: 'text', text: e.message }] } });
    }
  }

  return async function handleMcp(req, res, path) {
    const route = path.slice('/api/mcp'.length);
    const firstParty = route === '/consent' || route === '/connections';
    if (firstParty) d.cors(req, res, path);
    else {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Protocol-Version, Mcp-Session-Id');
      res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate');
    }
    if (req.method === 'OPTIONS') return res.status(200).end();
    try {
      let b = req.body || {};
      if (typeof b === 'string' || Buffer.isBuffer(b)) {
        b = String(b);
        b = b.trim().startsWith('{') ? JSON.parse(b) : Object.fromEntries(new URLSearchParams(b));
      }
      const q = new URL(req.url, SITE).searchParams;

      if (route === '/meta/resource') return res.status(200).json({ resource: RESOURCE, authorization_servers: [SITE], scopes_supported: ['agents'], bearer_methods_supported: ['header'] });
      if (route === '/meta/server') return res.status(200).json({ issuer: SITE, authorization_endpoint: `${RESOURCE}/authorize`, token_endpoint: `${RESOURCE}/token`, registration_endpoint: `${RESOURCE}/register`, response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], scopes_supported: ['agents'] });

      if (route === '/register') {
        const uris = b.redirect_uris;
        if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(validRedirect)) return fail(res, 400, 'invalid_redirect_uri', 'Invalid redirect URI.');
        const name = String(b.client_name || 'AI app').slice(0, 60);
        return res.status(201).json({ client_id: sign({ typ: 'client', name, uris }), client_name: name, redirect_uris: uris, token_endpoint_auth_method: 'none' });
      }
      if (route === '/authorize') {
        const c = open(q.get('client_id'), 'client');
        const redirect = q.get('redirect_uri');
        if (!c || !c.uris.includes(redirect)) return fail(res, 400, 'invalid_request', 'Unknown client or redirect URI.');
        if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return fail(res, 400, 'invalid_request', 'PKCE (S256) is required.');
        const r = sign({ typ: 'req', app: c.name, clientId: q.get('client_id'), redirect, state: q.get('state'), challenge: q.get('code_challenge'), exp: Date.now() + 600e3 });
        res.writeHead(302, { Location: `${SITE}/?mcp_auth=${r}` });
        return res.end();
      }
      const db = d.getDb();
      if (route === '/token') return token(db, b, res);
      if (route === '') return rpc(req, res, db, b);

      if (firstParty) {
        const user = await d.verifyIdToken(req);
        if (!user?.email) return fail(res, 401, 'unauthorized', 'Please sign in.');
        if (!user.email_verified) return fail(res, 403, 'unverified', 'Verify your email address first.');
        if (route === '/connections') {
          const col = db.collection('mcp_grants');
          if (req.method === 'POST') {
            const ref = col.doc(String(b.id));
            if ((await ref.get()).data()?.email === user.email) await ref.delete();
          }
          const snap = await col.where('email', '==', user.email).get();
          return res.status(200).json({ apps: snap.docs.map(x => ({ id: x.id, app: x.data().app, host: x.data().host, createdAt: x.data().createdAt })) });
        }
        const r = open(req.method === 'POST' ? b.req : q.get('req'), 'req');
        if (!r) return fail(res, 400, 'expired', 'This request expired. Start again from your AI app.');
        const host = new URL(r.redirect).host || r.redirect.split(':')[0];
        const { ok } = await account(db, user.email);
        if (req.method === 'GET') return res.status(200).json({ app: r.app, host, allowed: ok });
        const back = new URL(r.redirect);
        if (r.state) back.searchParams.set('state', r.state);
        if (b.approve === true && ok) {
          const code = rand();
          await db.collection('mcp_codes').doc(sha(code)).set({ email: user.email, app: r.app, host, write: b.write === true, v: 2, clientId: r.clientId, redirect: r.redirect, challenge: r.challenge, exp: Date.now() + 120e3 });
          back.searchParams.set('code', code);
        } else back.searchParams.set('error', 'access_denied');
        return res.status(200).json({ redirect: back.toString() });
      }
      return res.status(404).end();
    } catch (e) {
      console.error('[MCP]', e);
      return fail(res, 500, 'server_error', 'Something went wrong.');
    }
  };
}