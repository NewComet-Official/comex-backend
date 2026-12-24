import crypto from 'crypto';

const SITE = 'https://meboragents.com';
const RESOURCE = `${SITE}/api/mcp`;
const PLANS = ['team', 'teamplus', 'enterprise'];
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const sha = v => crypto.createHash('sha256').update(String(v)).digest('base64url');
const rand = () => crypto.randomBytes(32).toString('base64url');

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
    return { owner: ctx.ownerEmail, ok: PLANS.includes(d.resolvePlanLimits(ctx.ownerProfile).tier) };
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
      await grant.set({ email: c.email, app: c.app, host: c.host, write: !!c.write, clientId: c.clientId, refreshHash: t.hash, createdAt: Date.now() });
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
    tool('get_agent', 'Get an agent\'s settings.', { agent_id: AGENT }),
    tool('get_agent_analytics', 'Messages, conversations, fallbacks, leads, sentiment and channels for an agent.', { agent_id: AGENT, days: str('1-90, default 7') }, true, ['days']),
    tool('list_conversations', 'List or search recent conversations (account owner only).', { agent_id: AGENT, query: str('Text to find') }, true, ['query']),
    tool('get_conversation', 'Read one conversation (account owner only).', { agent_id: AGENT, conversation_id: str('From list_conversations') }),
    tool('list_leads', 'List captured leads (account owner only).', { agent_id: AGENT }),
    tool('list_appointments', 'List booked appointments (account owner only).', { agent_id: AGENT }),
    tool('list_ticket_statuses', 'List help desk ticket statuses.'),
    tool('list_tickets', 'List or search help desk tickets.', { status: str('new, on_you, on_hold or resolved'), query: str('Text to find') }, true, ['status', 'query']),
    tool('get_ticket', 'Read a ticket and its messages.', { ticket_id: str('From list_tickets') }),
    tool('update_ticket', 'Change ticket status, or pause and resume the AI.', { ticket_id: str('From list_tickets'), status: str('new, on_you, on_hold or resolved'), ai_paused: { type: 'boolean' } }, false, ['status', 'ai_paused']),
    tool('reply_to_ticket', 'Send a reply to a real customer. Confirm the exact text with the user first.', { ticket_id: str('From list_tickets'), text: str('Reply text') }, false),
    tool('list_agents', 'List the user\'s MeborAgents agents and their ids.'),
    tool('ask_agent', 'Ask an agent a question. Uses the account\'s credits and may run the agent\'s actions.', { agent_id: AGENT, question: str('Question for the agent') }, false),
    tool('list_knowledge_bases', 'List the document titles in an agent\'s knowledge base.', { agent_id: AGENT }),
    tool('search_knowledge_base', 'Search an agent\'s knowledge base.', { agent_id: AGENT, query: str('Search query') }),
    tool('get_document', 'Retrieve one knowledge base document by title.', { agent_id: AGENT, title: str('Exact document title') }),
  ];

  async function run(db, owner, grantId, name, a, grant) {
    const email = grant.email;
    if (name === 'whoami') return { signed_in_as: email, workspace_owner: owner };
    if (name === 'list_ticket_statuses') return ['new', 'on_you', 'on_hold', 'resolved'];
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
      return out.threads.filter(t => (!a.status || t.status === a.status) && (!q || `${t.title} ${t.lastMessage} ${t.requestor}`.toLowerCase().includes(q))).slice(0, 50)
        .map(t => ({ ticket_id: t.id, title: t.title, status: t.status, channel: t.channel, agent: t.botName, requestor: t.requestor, last_message: t.lastMessage, updated_at: t.updatedAt }));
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
      const keys = ['name', 'displayName', 'modelKey', 'channels', 'context', 'systemPrompt', 'instructions', 'lastSyncedAt'];
      return Object.fromEntries(keys.filter(k => bot[k] !== undefined).map(k => [k, typeof bot[k] === 'string' ? bot[k].slice(0, 4000) : bot[k]]));
    }
    if (name === 'get_agent_analytics') {
      const days = Math.min(90, Math.max(1, Number(a.days) || 7));
      const since = new Date(Date.now() - days * 864e5).toISOString();
      const rows = (await botRef.collection('chats').where('createdAt', '>=', since).orderBy('createdAt', 'desc').limit(3000).get()).docs.map(x => x.data());
      const count = f => rows.filter(f).length;
      const by = f => rows.reduce((o, r) => { const k = r[f] || 'unknown'; o[k] = (o[k] || 0) + 1; return o; }, {});
      return { days, messages: rows.length, conversations: new Set(rows.map(r => r.conversationId)).size, fallbacks: count(r => r.fallback), leads_captured: count(r => r.isLeadCaptured), human_requests: count(r => r.humanRequested), credit_blocked: count(r => r.creditBlocked), channels: by('source'), sentiment: by('sentimentLabel'), truncated: rows.length === 3000 };
    }
    if (['list_conversations', 'get_conversation', 'list_leads', 'list_appointments'].includes(name)) {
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
      const source = name === 'list_leads' ? db.collection('leads').where('businessId', '==', id) : botRef.collection('appointments');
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
    if (msg.method === 'initialize') return reply({ result: { protocolVersion: VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'MeborAgents', version: '1.0.0' } } });
    if (msg.method === 'ping') return reply({ result: {} });
    if (msg.method === 'tools/list') return reply({ result: { tools: TOOLS } });
    if (msg.method !== 'tools/call') return reply({ error: { code: -32601, message: 'Method not found' } });
    try {
      const { owner, ok } = await account(db, grant.email);
      if (!ok) throw new Error('MCP requires a Team, Team+ or Enterprise plan.');
      const out = await run(db, owner, at.g, p.name, p.arguments || {}, grant);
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
          await db.collection('mcp_codes').doc(sha(code)).set({ email: user.email, app: r.app, host, write: b.write === true, clientId: r.clientId, redirect: r.redirect, challenge: r.challenge, exp: Date.now() + 120e3 });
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