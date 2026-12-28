// Whop connection for customers' own Whop businesses (read only).
// Separate from MeborAgents' own plan billing (WHOP_API_KEY / WHOP_WEBHOOK_SECRET).
//   whop_connections/{owner}   connected business, enabled agents, approved promo codes
//   whop_accounts/{biz_id}     business -> owner, used to route webhooks
//   whop_oauth/{state|ticket}  short-lived, single-use sign-in state
//   whop_checks/{chat}         emailed one-time code for a customer
import crypto from 'crypto';

const API = 'https://api.whop.com/api/v1';
const OAUTH = 'https://api.whop.com/oauth';
const API_VERSION = '2026-12-23';
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const rand = () => crypto.randomBytes(32).toString('base64url');
const lower = v => String(v || '').trim().toLowerCase();
const envReady = () => ['WHOP_APP_ID', 'WHOP_APP_API_KEY', 'WHOP_APP_CLIENT_SECRET', 'WHOP_APP_REDIRECT_URI'].every(k => process.env[k]);
const appUrl = () => String(process.env.APP_URL || 'https://meboragents.com').replace(/\/$/, '');
const checkoutUrl = u => !u ? null : /^https?:\/\//i.test(u) ? u : `https://whop.com${u.startsWith('/') ? '' : '/'}${u}`;

const day = v => {
    const d = new Date(typeof v === 'number' || /^\d+$/.test(v) ? Number(v) * 1000 : v);
    return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' });
};
// Spell out what the dates mean, so the model never has to guess why one is missing.
function renewal(m) {
    const end = day(m.current_period_end || m.renewal_period_end || m.expires_at || '');
    if (['canceled', 'expired'].includes(m.status)) return end ? `Ended or ends on ${end}` : 'This membership has ended';
    if (end) return m.cancel_at_period_end ? `Access ends on ${end}. It will not renew.` : m.billing_period_days ? `Renews on ${end}` : `Access ends on ${end}`;
    return m.billing_period_days ? 'Whop did not return the renewal date' : 'One-time or free membership: it does not renew and has no end date';
}
const fn = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const TOOLS = [
    fn('whop_products', 'List the products currently on sale with their prices and checkout links.'),
    fn('whop_promo_codes', 'Get the promo codes the business allows you to offer. Use for a buyer who is hesitating about price.'),
    fn('whop_send_code', 'Start verifying a customer before showing membership or payment details: emails them a one-time code.',
        { email_or_username: { type: 'string', description: 'The email or Whop username the customer gave' } }, ['email_or_username']),
    fn('whop_customer', 'Membership status, renewal date and payment history of the verified customer. Pass the code the customer received, if not verified yet.',
        { code: { type: 'string', description: '6-digit code the customer typed' } }),
];

export function createWhop({ getDb, requireAuth, sendEmail, notify, isRateLimited, readRawBody, verifySignature, arrayUnion, canUseModel }) {
    async function api(path, query = {}) {
        const url = new URL(API + path);
        for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
        const r = await fetch(url, { headers: { Authorization: `Bearer ${process.env.WHOP_APP_API_KEY}`, 'Api-Version-Date': API_VERSION }, signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`Whop ${path} failed (HTTP ${r.status}): ${(await r.text()).slice(0, 200)}`);
        return r.json();
    }

    /* ── Agent tools ── */
    async function forAgent(ownerEmail, botId) {
        if (!ownerEmail || !process.env.WHOP_APP_API_KEY) return null;
        const c = (await getDb().collection('whop_connections').doc(ownerEmail).get()).data();
        return c?.agentIds?.includes(botId) ? c : null;
    }

    const prompt = '\n\n[WHOP]\nUse the whop_ tools for questions about products, prices, checkout links, promo codes, memberships and payments. '
        + 'Only quote prices, links and codes that a tool returned. Write every link as a bare URL on its own line, never as [text](url). Before anything about a specific customer\'s membership or payments, ask for their email or Whop username, '
        + 'call whop_send_code, then ask them for the code and call whop_customer. You cannot refund, cancel or extend anything: offer the team instead.';

    const checkRef = ctx => getDb().collection('whop_checks').doc(sha(`${ctx.businessId}|${ctx.convId}`));

    async function products(conn) {
        const [p, v] = await Promise.all([
            api('/products', { account_id: conn.accountId, first: 50 }),
            api('/variants', { account_id: conn.accountId, first: 100 }),
        ]);
        const plans = (v.data || []).filter(x => x.visibility === 'visible' && x.purchase_url);
        const plan = x => ({ price: x.formatted_price || `${x.initial_price} ${x.currency}`, billing: x.billing_type, every_days: x.billing_period || undefined, checkout_link: checkoutUrl(x.purchase_url) });
        return {
            success: true,
            products: (p.data || []).filter(x => x.visibility === 'visible').map(x => ({
                name: x.title, summary: String(x.headline || x.description || '').slice(0, 300),
                plans: plans.filter(y => y.product?.id === x.id).map(plan),
            })),
            other_plans: plans.filter(y => !y.product).map(plan),
        };
    }

    const listPromos = async conn => (await api('/promo_codes', { account_id: conn.accountId, status: 'active', first: 100 })).data || [];
    const promoView = c => ({
        code: c.code,
        discount: c.promo_type === 'percentage' ? `${c.amount_off <= 1 ? c.amount_off * 100 : c.amount_off}% off` : `${c.amount_off} ${c.currency} off`,
        product: c.product?.title || undefined, expires_at: c.expires_at || undefined,
        new_customers_only: c.new_users_only || undefined,
    });

    async function findMember(conn, who) {
        const q = lower(who).replace(/^@/, '');
        const { data = [] } = await api('/members', { account_id: conn.accountId, query: q, first: 20 });
        return data.find(m => m.user?.id && m.email && (lower(m.email) === q || lower(m.user.username) === q)) || null;
    }

    async function sendCode(conn, ctx, who) {
        const db = getDb();
        const input = lower(who).replace(/^@/, '').slice(0, 160);
        if (!input) return { success: false, error: 'Ask the customer for their email or Whop username.' };
        if (await isRateLimited(db, `whopcode:chat:${sha(ctx.businessId + ctx.convId)}`, 3, 10 * 60000)
            || await isRateLimited(db, `whopcode:who:${sha(conn.accountId + input)}`, 3, 60 * 60000)
            || await isRateLimited(db, `whopcode:owner:${sha(ctx.ownerEmail)}`, 100, 24 * 60 * 60000)) {
            return { success: false, error: 'Too many codes were requested. Ask them to try later or offer the team.' };
        }
        const member = await findMember(conn, input);
        const code = String(crypto.randomInt(100000, 1000000));
        // Saved either way, so the reply never reveals whether an account exists.
        await checkRef(ctx).set({ accountId: conn.accountId, codeHash: member ? sha(code) : sha(rand()), userId: member?.user.id || null, email: member ? lower(member.email) : null, expires: Date.now() + 10 * 60000, attempts: 0, verifiedUntil: 0 });
        if (member) await sendEmail({
            to: member.email,
            subject: `Your verification code: ${code}`,
            text: `${code} is your code to view your membership details in chat. It expires in 10 minutes. If you did not ask for it, ignore this email and do not share the code.`,
        });
        return { success: true, message: 'If an account matches, a 6-digit code was emailed to it. Ask the customer to type it here.' };
    }

    async function verified(conn, ctx, code) {
        const ref = checkRef(ctx);
        const v = (await ref.get()).data();
        if (!v || v.accountId !== conn.accountId) return null;
        if (v.verifiedUntil > Date.now()) return v;
        const typed = String(code || '').replace(/\D/g, '');
        if (!typed || v.expires < Date.now() || v.attempts >= 5) return null;
        // Count the attempt before comparing, so parallel guesses cannot skip the limit.
        if (await isRateLimited(getDb(), `whoptry:${ref.id}:${v.codeHash.slice(0, 12)}`, 5, 10 * 60000)) return null;
        if (sha(typed) !== v.codeHash || !v.userId) { await ref.update({ attempts: v.attempts + 1 }); return null; }
        await ref.update({ verifiedUntil: Date.now() + 30 * 60000, codeHash: sha(rand()) });
        // Remember who this is on the ticket, so later payment events can tag it.
        const thread = getDb().collection('helpdesk_conversations').doc(sha(JSON.stringify([ctx.businessId, ctx.source, ctx.convId])));
        if ((await thread.get()).exists) await thread.set({ whopEmail: v.email }, { merge: true });
        return v;
    }

    async function customer(conn, ctx, code) {
        const v = await verified(conn, ctx, code);
        if (!v) return { success: false, error: 'Not verified. The code is missing, wrong or expired. Send a new code if needed.' };
        const q = { account_id: conn.accountId, user_id: v.userId, first: 10 };
        const [m, p] = await Promise.all([api('/memberships', q), api('/payments', q)]);
        return {
            success: true,
            memberships: (m.data || []).map(x => ({ product: x.product?.title, status: x.status, renewal: renewal(x), manage_link: x.manage_url })),
            payments: (p.data || []).map(x => ({ date: x.paid_at || x.created_at, status: x.substatus || x.status, amount: x.total ?? x.amount_charged ?? x.presentment_total, currency: x.currency, refunded: x.refunded_amount || undefined, failure_reason: x.failure_message || undefined })),
        };
    }

    async function runTool(name, args, ctx) {
        const conn = ctx.whop;
        try {
            if (name === 'whop_products') return await products(conn);
            if (name === 'whop_promo_codes') {
                const codes = (await listPromos(conn)).filter(c => conn.approvedPromos?.includes(c.id)).map(promoView);
                return { success: true, codes, note: codes.length ? undefined : 'No codes may be offered.' };
            }
            if (!ctx.realConversation) return { success: false, error: 'Customer lookup is not available on this channel.' };
            if (name === 'whop_send_code') return await sendCode(conn, ctx, args.email_or_username);
            if (name === 'whop_customer') return await customer(conn, ctx, args.code);
            return { success: false, error: 'Unknown tool.' };
        } catch (e) {
            console.error('[Whop/Tool]', name, e.message);
            return { success: false, error: 'Whop could not be reached. Offer to pass this to the team.' };
        }
    }

    /* ── Connect ── */
    async function adminAccounts(userId) {
        const accounts = [];
        let after;
        do {
            const page = await api('/app_installations', { app_id: process.env.WHOP_APP_ID, first: 100, after });
            accounts.push(...(page.data || []).map(i => i.account).filter(Boolean));
            after = page.page_info?.has_next_page ? page.page_info.end_cursor : null;
        } while (after && accounts.length < 2000);
        const mine = [];
        for (let i = 0; i < accounts.length; i += 10) {
            await Promise.all(accounts.slice(i, i + 10).map(async a => {
                const access = await api(`/users/${encodeURIComponent(userId)}/access/${a.id}`).catch(() => null);
                if (access?.access_level === 'admin') mine.push({ id: a.id, title: a.title || a.id });
            }));
        }
        return mine;
    }

    async function disconnect(db, owner) {
        const ref = db.collection('whop_connections').doc(owner);
        const c = (await ref.get()).data();
        if (c) await db.collection('whop_accounts').doc(c.accountId).delete();
        await ref.delete();
    }

    const agentsOf = async (db, owner) => (await db.collection('user_bots').where('owner', '==', owner).get()).docs
        .filter(d => !d.data().deletedAt)
        .map(d => ({ id: d.id, name: d.data().displayName || d.data().name || 'Agent', modelOk: canUseModel(d.data().modelKey) }));

    // Browser returns here from Whop. Nothing is linked until the signed-in owner confirms (handle → finish),
    // so a sign-in link sent to someone else cannot attach their business to the sender's account.
    async function callback(req, res) {
        const go = q => { res.writeHead(302, { Location: `${appUrl()}/third-party-integrations?${q}` }); res.end(); };
        try {
            const params = new URL(req.url, appUrl()).searchParams;
            const state = params.get('state'), code = params.get('code');
            if (!state || !code) return go('whop_error=cancelled');
            const db = getDb(), ref = db.collection('whop_oauth').doc(sha(state));
            const saved = await db.runTransaction(async tx => { const s = await tx.get(ref); if (s.exists) tx.delete(ref); return s.data(); });
            if (!saved?.verifier || saved.expires < Date.now()) return go('whop_error=expired');
            const tr = await fetch(`${OAUTH}/token`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
                body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: process.env.WHOP_APP_REDIRECT_URI, client_id: process.env.WHOP_APP_ID, client_secret: process.env.WHOP_APP_CLIENT_SECRET, code_verifier: saved.verifier }),
            });
            if (!tr.ok) throw new Error(`token ${tr.status}: ${(await tr.text()).slice(0, 200)}`);
            const { access_token } = await tr.json();
            const ur = await fetch(`${OAUTH}/userinfo`, { headers: { Authorization: `Bearer ${access_token}` }, signal: AbortSignal.timeout(8000) });
            if (!ur.ok) throw new Error(`userinfo ${ur.status}`);
            const { sub } = await ur.json();
            const ticket = rand();
            await db.collection('whop_oauth').doc(sha(ticket)).set({ owner: saved.owner, accounts: await adminAccounts(sub), expires: Date.now() + 10 * 60000 });
            return go(`whop=${ticket}`);
        } catch (e) {
            console.error('[Whop/Callback]', e.message);
            return go('whop_error=failed');
        }
    }

    // POST /api/whop/{status|connect|finish|settings|disconnect}
    async function handle(req, res, op) {
        if (req.method !== 'POST') return res.status(405).json({ success: false });
        const body = req.body || {};
        const owner = lower(body.ownerEmail);
        if (!owner) return res.status(400).json({ success: false, message: 'Missing ownerEmail.' });
        if (!await requireAuth(req, res, { matches: [owner], ownerOnly: true })) return;
        const db = getDb(), ref = db.collection('whop_connections').doc(owner);
        try {
            if (!envReady()) return res.status(503).json({ success: false, message: 'Whop is not configured yet.' });
            const installUrl = `https://whop.com/apps/${process.env.WHOP_APP_ID}/install`;
            if (op === 'status') {
                const c = (await ref.get()).data();
                if (!c) return res.json({ success: true, connected: false, installUrl });
                let promos = [], promoError = false;
                try { promos = (await listPromos(c)).map(p => ({ id: p.id, ...promoView(p), approved: !!c.approvedPromos?.includes(p.id) })); }
                catch (e) { console.error('[Whop/Promos]', e.message); promoError = true; }
                const agents = (await agentsOf(db, owner)).map(a => ({ ...a, enabled: !!c.agentIds?.includes(a.id) }));
                return res.json({ success: true, connected: true, title: c.title, installUrl, agents, promos, promoError });
            }
            if (op === 'connect') {
                const state = rand(), verifier = rand();
                await db.collection('whop_oauth').doc(sha(state)).set({ owner, verifier, expires: Date.now() + 10 * 60000 });
                const url = new URL(`${OAUTH}/authorize`);
                url.search = new URLSearchParams({
                    response_type: 'code', client_id: process.env.WHOP_APP_ID, redirect_uri: process.env.WHOP_APP_REDIRECT_URI,
                    scope: 'openid profile email', state, nonce: rand(),
                    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
                }).toString();
                return res.json({ success: true, url: url.toString() });
            }
            if (op === 'finish') {
                const tref = db.collection('whop_oauth').doc(sha(body.ticket));
                const t = (await tref.get()).data();
                if (!t || t.owner !== owner || !t.accounts || t.expires < Date.now()) return res.status(400).json({ success: false, message: 'That Whop sign-in expired. Connect again.' });
                if (!t.accounts.length) return res.json({ success: true, needsInstall: true, installUrl });
                const account = t.accounts.length === 1 ? t.accounts[0] : t.accounts.find(a => a.id === body.accountId);
                if (!account) return res.json({ success: true, accounts: t.accounts });
                const previous = (await db.collection('whop_accounts').doc(account.id).get()).data()?.owner;
                if (previous && previous !== owner) await db.collection('whop_connections').doc(previous).delete();
                await disconnect(db, owner);
                await ref.set({ accountId: account.id, title: account.title, agentIds: (await agentsOf(db, owner)).map(a => a.id), approvedPromos: [], connectedAt: new Date().toISOString() });
                await db.collection('whop_accounts').doc(account.id).set({ owner });
                await tref.delete();
                return res.json({ success: true, connected: true });
            }
            if (op === 'settings') {
                if (!(await ref.get()).exists) return res.status(404).json({ success: false, message: 'Connect Whop first.' });
                const ids = v => Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 100) : [];
                const mine = new Set((await agentsOf(db, owner)).map(a => a.id));
                await ref.update({ agentIds: ids(body.agentIds).filter(id => mine.has(id)), approvedPromos: ids(body.approvedPromos) });
                return res.json({ success: true });
            }
            if (op === 'disconnect') { await disconnect(db, owner); return res.json({ success: true }); }
            return res.status(404).json({ success: false });
        } catch (e) {
            console.error('[Whop]', op, e.message);
            return res.status(500).json({ success: false, message: 'Whop request failed. Try again.' });
        }
    }

    /* ── Webhooks ── */
    const EVENTS = {
        'payment.succeeded': ['whop:paid', '💰 Whop payment received'],
        'payment.failed': ['whop:payment_failed', '⚠️ Whop payment failed'],
        'membership.activated': ['whop:member', '✅ New Whop membership'],
        'membership.deactivated': ['whop:canceled', '❌ Whop membership ended'],
        'membership.cancel_at_period_end_changed': ['whop:canceling', '⏳ Whop membership set to cancel'],
    };

    async function process_(db, owner, type, data) {
        const def = EVENTS[type];
        if (!def || (type === 'membership.cancel_at_period_end_changed' && !data.cancel_at_period_end)) return;
        const [tag, title] = def;
        let email = data.customer_email || data.user?.email || data.member?.email;
        const memberId = data.member_id || data.member?.id;
        if (!email && memberId) email = (await api(`/members/${encodeURIComponent(memberId)}`).catch(() => null))?.email;
        email = lower(email);
        if (email) {
            for (const [col, field] of [['leads', 'contactInfo'], ['helpdesk_conversations', 'whopEmail']]) {
                const found = await db.collection(col).where('owner', '==', owner).where(field, '==', email).limit(20).get();
                await Promise.all(found.docs.map(d => d.ref.update({ tags: arrayUnion(tag) })));
            }
        }
        const product = data.product?.title ? ` · ${data.product.title}` : '';
        await notify(db, owner, { title, body: `${email || 'A customer'}${product}`, url: '/?view=helpdesk', tag: `mebor-whop-${tag}` });
    }

    async function webhook(req, res) {
        if (req.method !== 'POST') return res.status(405).json({ success: false });
        const secret = process.env.WHOP_APP_WEBHOOK_SECRET;
        if (!secret) return res.status(500).json({ success: false, message: 'Webhook secret not configured.' });
        const raw = await readRawBody(req);
        const age = Math.abs(Date.now() / 1000 - Number(req.headers['webhook-timestamp']));
        if (!req.headers['webhook-id'] || !(age <= 300) || !verifySignature(req, raw, secret).ok) return res.status(401).json({ success: false, message: 'Invalid signature.' });
        let dedupe;
        try {
            const event = JSON.parse(raw.toString('utf8'));
            const data = event.data || {};
            const accountId = event.account_id || event.company_id || data.account?.id || data.company?.id;
            if (!accountId) return res.json({ success: true, ignored: true });
            const db = getDb();
            const owner = (await db.collection('whop_accounts').doc(accountId).get()).data()?.owner;
            if (!owner) return res.json({ success: true, ignored: true });
            const ref = db.collection('whop_app_events').doc(sha(req.headers['webhook-id']));
            try { await ref.create({ type: event.type, receivedAt: new Date().toISOString() }); }
            catch (e) { if (e.code === 6) return res.json({ success: true, duplicate: true }); throw e; }
            dedupe = ref;
            if (event.type === 'app_installation.deleted') await disconnect(db, owner);
            else await process_(db, owner, event.type, data);
            return res.json({ success: true });
        } catch (e) {
            console.error('[Whop/AppWebhook]', e.message);
            await dedupe?.delete().catch(() => {}); // let Whop retry
            return res.status(500).json({ success: false });
        }
    }

    return { TOOLS, prompt, forAgent, runTool, handle, callback, webhook };
}