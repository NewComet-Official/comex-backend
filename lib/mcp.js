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
      await grant.set({ email: c.email, app: c.app, host: c.host, clientId: c.clientId, refreshHash: t.hash, createdAt: Date.now() });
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
  const tool = (name, description, props = {}, readOnly = true) => ({ name, description, inputSchema: { type: 'object', properties: props, required: Object.keys(props) }, annotations: { readOnlyHint: readOnly } });
  const AGENT = str('Agent id from list_agents');
  const TOOLS = [
    tool('list_agents', 'List the user\'s MeborAgents agents and their ids.'),
    tool('ask_agent', 'Ask an agent a question. Uses the account\'s credits and may run the agent\'s actions.', { agent_id: AGENT, question: str('Question for the agent') }, false),
    tool('list_knowledge_bases', 'List the document titles in an agent\'s knowledge base.', { agent_id: AGENT }),
    tool('search_knowledge_base', 'Search an agent\'s knowledge base.', { agent_id: AGENT, query: str('Search query') }),
    tool('get_document', 'Retrieve one knowledge base document by title.', { agent_id: AGENT, title: str('Exact document title') }),
  ];

  async function run(db, owner, grantId, name, a) {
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
      const out = await run(db, owner, at.g, p.name, p.arguments || {});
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
          await db.collection('mcp_codes').doc(sha(code)).set({ email: user.email, app: r.app, host, clientId: r.clientId, redirect: r.redirect, challenge: r.challenge, exp: Date.now() + 120e3 });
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