// Whop connection for customers' own Whop businesses. Read only, unless the owner turns on automatic refunds.
// Separate from MeborAgents' own plan billing (WHOP_API_KEY / WHOP_WEBHOOK_SECRET).
//   whop_connections/{owner}   connected business, enabled agents, approved promo codes
//   whop_accounts/{biz_id}     business -> owner, used to route webhooks
//   whop_oauth/{state|ticket}  short-lived, single-use sign-in state
//   whop_refunds/{chat}        refund waiting for the customer to confirm
//
// Customers are identified only by an HS256 token that the owner's server signs with the connection's
// identitySecret: { user_id: 'user_…' (or membership_id: 'mem_…'), exp }. Typed emails and IDs are never trusted.
import crypto from 'crypto';

const API = 'https://api.whop.com/api/v1';
const OAUTH = 'https://api.whop.com/oauth';
const API_VERSION = '2026-12-23';
const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const CURRENCIES = ['usd', 'eur', 'gbp', 'inr', 'aud', 'cad', 'sgd', 'brl'];
const currencyOf = v => CURRENCIES.includes(lower(v)) ? lower(v) : 'usd'; // limits saved before this setting count as USD
const rates = new Map(); // "inr-usd" -> { rate, at }
// Reference rate from Frankfurter, cached for 6 hours. null = unknown, so the caller must not guess.
async function rateFor(from, to) {
    if (from === to) return 1;
    if (!/^[a-z]{3}$/.test(from) || !/^[a-z]{3}$/.test(to)) return null;
    const key = `${from}-${to}`, hit = rates.get(key);
    if (hit && Date.now() - hit.at < 6 * 3600000) return hit.rate;
    try {
        const res = await fetch(`https://api.frankfurter.dev/v2/rate/${from}/${to}`, { signal: AbortSignal.timeout(4000) });
        const rate = Number((await res.json()).rate);
        if (!res.ok || !(rate > 0)) return null;
        rates.set(key, { rate, at: Date.now() });
        return rate;
    } catch (e) { console.warn('[Whop] exchange rate unavailable:', e.message); return null; }
}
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
    const upcoming = ['renewing_on', 'ending_on', 'canceling_on', 'trial_ends_at', 'trial_canceling_on'].includes(m.most_recent_action) ? m.most_recent_action_at : null;
    const end = day(m.current_period_end || m.renewal_period_end || m.expires_at || upcoming || '');
    if (['canceled', 'expired'].includes(m.status)) return end ? `Ended or ends on ${end}` : 'This membership has ended';
    const ending = m.cancel_at_period_end || ['ending_on', 'canceling_on', 'trial_canceling_on'].includes(m.most_recent_action);
    if (end) return ending ? `Access ends on ${end}. It will not renew.` : m.billing_period_days ? `Renews on ${end}` : `Access ends on ${end}`;
    return m.billing_period_days ? 'Whop has no renewal date on record for this membership. Give the customer the manage link.'
        : 'One-time or free membership: it does not renew and has no end date';
}

// Returns { userId } or { membershipId } for a valid, unexpired token, otherwise null.
export function verifyIdentity(secret, token) {
    try {
        const [h, p, sig, extra] = String(token || '').split('.');
        if (!secret || !sig || extra !== undefined || token.length > 2000) return null;
        const json = v => JSON.parse(Buffer.from(v, 'base64url').toString('utf8'));
        if (json(h).alg !== 'HS256') return null;
        const want = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest();
        const got = Buffer.from(sig, 'base64url');
        if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
        const c = json(p), now = Date.now() / 1000;
        if (!(c.exp > now) || c.exp > now + 24 * 3600 || (c.nbf && c.nbf > now + 60)) return null;
        if (/^user_\w+$/.test(c.user_id || '')) return { userId: c.user_id };
        if (/^mem_\w+$/.test(c.membership_id || '')) return { membershipId: c.membership_id };
        return null;
    } catch { return null; }
}
const amountOf = p => { const v = p.total ?? p.amount_charged ?? p.presentment_total; return Number(v?.amount ?? v ?? NaN); };
const fn = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const TOOLS = [
    fn('whop_products', 'List the products currently on sale with their prices and checkout links.'),
    fn('whop_promo_codes', 'Get the promo codes the business allows you to offer. Use for a buyer who is hesitating about price.'),
];
const CUSTOMER_TOOL = fn('whop_customer', 'Membership status, renewal date and payment history of the signed-in customer.');
const REFUND_TOOL = fn('whop_refund', 'Refund one payment of the signed-in customer in full. The first call only prepares it; call again after the customer replies yes.',
    { payment_id: { type: 'string', description: 'A payment id (pay_…) returned by whop_customer' } }, ['payment_id']);

export function createWhop({ allowed, getDb, requireAuth, notify, isRateLimited, readRawBody, verifySignature, arrayUnion, canUseModel }) {
    async function api(path, query = {}, body) {
        const url = new URL(API + path);
        for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
        const headers = { Authorization: `Bearer ${process.env.WHOP_APP_API_KEY}`, 'Api-Version-Date': API_VERSION };
        if (body) headers['Content-Type'] = 'application/json';
        const r = await fetch(url, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`Whop ${path} failed (HTTP ${r.status}): ${(await r.text()).slice(0, 200)}`);
        return r.json();
    }

    // Signs a customer of this owner's own site. accountId limits it to the business the membership was bought from.
    async function signFor(ownerEmail, membershipId, accountId) {
        const conn = (await getDb().collection('whop_connections').doc(ownerEmail).get()).data();
        if (!conn?.identitySecret || conn.accountId !== accountId || !/^mem_\w+$/.test(membershipId || '')) return null;
        const part = v => Buffer.from(JSON.stringify(v)).toString('base64url');
        const data = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ membership_id: membershipId, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
        return `${data}.${crypto.createHmac('sha256', conn.identitySecret).update(data).digest('base64url')}`;
    }

    /* ── Agent tools ── */
    async function forAgent(ownerEmail, botId) {
        if (!ownerEmail || !process.env.WHOP_APP_API_KEY) return null;
        if (allowed && !await allowed(ownerEmail)) return null;
        const c = (await getDb().collection('whop_connections').doc(ownerEmail).get()).data();
        return c?.agentIds?.includes(botId) ? c : null;
    }

    const identify = (conn, token) => verifyIdentity(conn?.identitySecret, token);
    const refundsOn = conn => conn?.refundMode === 'auto';
    const toolsFor = (conn, identity) => [...TOOLS, ...(identity ? [CUSTOMER_TOOL, ...(refundsOn(conn) ? [REFUND_TOOL] : [])] : [])];
    const promptFor = (conn, identity) => '\n\n[WHOP]\nUse the whop_ tools for questions about products, prices, checkout links, promo codes, memberships and payments. '
        + 'Only quote prices, links and codes that a tool returned. Before sending any link, call the tool again in this reply, even if the product was mentioned earlier. Never build or guess a link. '
        + 'Write every link as a bare URL on its own line, never as [text](url). Never ask for an email address, username, ID or verification code to look someone up. '
        + (identity ? 'This customer is signed in: call whop_customer for their membership or payments. ' : 'This visitor is not signed in, so you cannot see any membership or payments: ask them to sign in on the website, or offer the team. ')
        + (identity && refundsOn(conn) ? 'For a refund, call whop_customer, confirm which payment, then use whop_refund. Never say a refund happened unless the tool says so. You cannot cancel or extend anything.'
            : 'You cannot refund, cancel or extend anything: offer the team instead.');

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

    // The Whop user behind a verified token. A membership token must belong to the connected business.
    async function userOf(conn, identity) {
        if (identity?.userId) return identity.userId;
        if (!identity?.membershipId) return null;
        const m = await api(`/memberships/${encodeURIComponent(identity.membershipId)}`);
        return m.account?.id === conn.accountId ? (m.user_id || m.user?.id || null) : null;
    }

    // Results are filtered again here, so a filter that Whop ignores can never show another customer's records.
    async function recordsOf(conn, userId) {
        const q = { account_id: conn.accountId, user_id: userId, first: 20 };
        const [m, p] = await Promise.all([api('/memberships', q), api('/payments', q)]);
        const memberships = (m.data || []).filter(x => (x.user_id || x.user?.id) === userId);
        const members = new Set(memberships.map(x => x.member_id || x.member?.id).filter(Boolean));
        const payments = (p.data || []).filter(x => (x.user_id || x.user?.id) === userId || members.has(x.member_id || x.member?.id));
        return { memberships, payments };
    }

    async function customer(conn, ctx) {
        const userId = await userOf(conn, ctx.whopIdentity);
        if (!userId) return { success: false, error: 'The customer is not signed in.' };
        const { memberships, payments } = await recordsOf(conn, userId);
        // A list row can lack the period dates, so read that membership on its own before giving up.
        const full = await Promise.all(memberships.slice(0, 10).map(async x =>
            x.current_period_end || x.renewal_period_end || x.expires_at || !x.billing_period_days ? x
                : { ...x, ...(await api(`/memberships/${encodeURIComponent(x.id)}`).catch(() => ({}))) }));

        // Remember who this is on the ticket, so later payment events can tag it.
        const memberId = full[0]?.member_id || full[0]?.member?.id;
        const email = lower(full[0]?.user?.email || (memberId ? (await api(`/members/${encodeURIComponent(memberId)}`).catch(() => null))?.email : ''));
        if (email) {
            const thread = getDb().collection('helpdesk_conversations').doc(sha(JSON.stringify([ctx.businessId, ctx.source, ctx.convId])));
            if ((await thread.get()).exists) await thread.set({ whopEmail: email }, { merge: true });
        }
        return {
            success: true,
            memberships: full.map(x => ({ product: x.product?.title, status: x.status, renewal: renewal(x), manage_link: x.manage_url || undefined })),
            payments: payments.slice(0, 10).map(x => ({ payment_id: x.id, date: x.paid_at || x.created_at, status: x.substatus || x.status, amount: Number.isNaN(amountOf(x)) ? undefined : amountOf(x), currency: x.currency, refunded: x.refunded_amount || undefined, failure_reason: x.failure_message || undefined })),
        };
    }

    // Two steps: prepare, then run only after a later message from the customer says yes.
    async function refund(conn, ctx, paymentId) {
        if (!refundsOn(conn)) return { success: false, error: 'Refunds go to the team. Offer to pass this on.' };
        const userId = await userOf(conn, ctx.whopIdentity);
        if (!userId || !/^pay_\w+$/.test(paymentId || '')) return { success: false, error: 'Not a payment of this signed-in customer.' };
        const pay = (await recordsOf(conn, userId)).payments.find(x => x.id === paymentId);
        if (!pay) return { success: false, error: 'Not a payment of this signed-in customer.' };
        const amount = amountOf(pay);
        if (pay.refunded_at || Number(pay.refunded_amount?.amount ?? pay.refunded_amount) > 0 || !(amount > 0)) return { success: false, error: 'This payment cannot be refunded automatically. Offer the team.' };
        // The payment is converted into the limit's currency. Without a rate we can't check the limit, so the team decides.
        if (conn.maxRefund > 0) {
            const rate = await rateFor(lower(pay.currency), currencyOf(conn.maxRefundCurrency));
            if (!rate || amount * rate > conn.maxRefund) return { success: false, error: 'This refund needs approval from the team. Offer to pass it on.' };
        }

        const db = getDb(), ref = db.collection('whop_refunds').doc(sha(`${ctx.businessId}|${ctx.convId}`));
        const said = String(ctx.userMsg || '').trim();
        const ready = await db.runTransaction(async tx => {
            const v = (await tx.get(ref)).data();
            const ok = v && v.paymentId === paymentId && v.userId === userId && v.expires > Date.now() && v.askedWith !== sha(said)
                && /^(yes|yeah|yep|confirm|confirmed|go ahead|please do|do it)\b/i.test(said);
            if (ok) tx.delete(ref);
            else tx.set(ref, { paymentId, userId, askedWith: sha(said), expires: Date.now() + 10 * 60000 });
            return ok;
        });
        if (!ready) return { success: false, needs_confirmation: true, amount, currency: pay.currency, message: 'Nothing is refunded yet. Ask the customer to reply yes to refund this payment in full.' };
        if (await isRateLimited(db, `whoprefund:user:${sha(conn.accountId + userId)}`, 1, 24 * 60 * 60000)
            || await isRateLimited(db, `whoprefund:owner:${sha(ctx.ownerEmail)}`, 20, 24 * 60 * 60000)) return { success: false, error: 'The daily refund limit is reached. Offer the team.' };
        await api(`/payments/${encodeURIComponent(paymentId)}/refund`, {}, {});
        await notify(db, ctx.ownerEmail, { title: '↩️ Whop refund issued by your agent', body: `${amount} ${pay.currency || ''} · ${paymentId}`, url: '/?view=helpdesk', tag: 'mebor-whop-refund' }).catch(e => console.error('[Whop/RefundNotify]', e.message));
        return { success: true, message: `Refund of ${amount} ${pay.currency || ''} was issued.` };
    }

    // The model can invent links, so every whop.com URL in a reply must come from Whop or the agent's knowledge.
    async function guardLinks(conn, answer, { userMsg = '', known = '', history = [], seen = [] } = {}) {
        const urls = [...new Set((String(answer).match(/https?:\/\/(?:www\.)?whop\.com\/[^\s)\]<>"'*`]*/gi) || []).map(u => u.replace(/[.,;:!?]+$/, '')))];
        if (!urls.length) return answer;
        const norm = u => String(u).replace(/\/+$/, '').toLowerCase();
        let list = [];
        try { const r = await products(conn); list = r.products; seen = [...seen, ...[...r.products.flatMap(p => p.plans), ...r.other_plans].map(p => p.checkout_link)]; }
        catch (e) { console.error('[Whop/Links]', e.message); }
        const earlierManage = history.filter(m => m?.role === 'assistant').flatMap(m => String(m.content).match(/https?:\/\/\S*\/manage\/\S+/g) || []);
        const allowed = new Set([...seen, ...earlierManage, ...(String(known).match(/https?:\/\/[^\s)\]<>"']+/g) || [])].filter(Boolean).map(norm));
        const bad = urls.filter(u => !allowed.has(norm(u))).sort((a, b) => b.length - a.length);
        if (!bad.length) return answer;
        console.warn('[Whop/Links] Replaced unverified link(s):', bad.join(' '));
        // Which product was meant? Longest names first, so "Team+ Subscription" is not read as a shorter name.
        let text = `${answer}\n${userMsg}`.toLowerCase();
        const named = [...list].filter(p => p.name).sort((a, b) => b.name.length - a.name.length).filter(p => {
            const n = p.name.toLowerCase(); if (!text.includes(n)) return false; text = text.split(n).join(' '); return true;
        });
        const real = bad.length === 1 && named.length === 1 ? named[0].plans.map(p => named[0].plans.length > 1 ? `${p.price}:\n${p.checkout_link}` : p.checkout_link).join('\n') : '';
        let out = String(answer);
        for (const u of bad) out = out.split(u).join(real);
        return real ? out : `${out.trim()}\n\nI couldn't confirm a checkout link for that, so I've left it out. Which plan would you like, or should I ask the team?`;
    }

    async function runTool(name, args, ctx) {
        const conn = ctx.whop;
        try {
            if (name === 'whop_products') {
                const r = await products(conn);
                ctx.whopSeen?.push(...[...r.products.flatMap(p => p.plans), ...r.other_plans].map(p => p.checkout_link));
                return r;
            }
            if (name === 'whop_promo_codes') {
                const codes = (await listPromos(conn)).filter(c => conn.approvedPromos?.includes(c.id)).map(promoView);
                return { success: true, codes, note: codes.length ? undefined : 'No codes may be offered.' };
            }
            if (!ctx.realConversation || !ctx.whopIdentity) return { success: false, error: 'The customer is not signed in.' };
            if (name === 'whop_customer') {
                const r = await customer(conn, ctx);
                ctx.whopSeen?.push(...(r.memberships || []).map(m => m.manage_link));
                return r;
            }
            if (name === 'whop_refund') return await refund(conn, ctx, args.payment_id);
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

    // POST /api/whop/{status|connect|finish|settings|rotate|disconnect}
    async function handle(req, res, op) {
        if (req.method !== 'POST') return res.status(405).json({ success: false });
        const body = req.body || {};
        const owner = lower(body.ownerEmail);
        if (!owner) return res.status(400).json({ success: false, message: 'Missing ownerEmail.' });
        if (!await requireAuth(req, res, { matches: [owner], ownerOnly: true })) return;
        const db = getDb(), ref = db.collection('whop_connections').doc(owner);
        try {
            // Disconnecting always works, so a downgraded account can still remove its connection.
            if (op !== 'disconnect' && allowed && !await allowed(owner)) {
                const message = 'Whop needs the Team+ plan or higher.';
                if (op !== 'status') return res.status(403).json({ success: false, message });
                return res.json({ success: true, locked: true, connected: (await ref.get()).exists, message });
            }
            if (!envReady()) return res.status(503).json({ success: false, message: 'Whop is not configured yet.' });
            const installUrl = `https://whop.com/apps/${process.env.WHOP_APP_ID}/install`;
            if (op === 'status') {
                const c = (await ref.get()).data();
                if (!c) return res.json({ success: true, connected: false, installUrl });
                let promos = [], promoError = false;
                try { promos = (await listPromos(c)).map(p => ({ id: p.id, ...promoView(p), approved: !!c.approvedPromos?.includes(p.id) })); }
                catch (e) { console.error('[Whop/Promos]', e.message); promoError = true; }
                const agents = (await agentsOf(db, owner)).map(a => ({ ...a, enabled: !!c.agentIds?.includes(a.id) }));
                if (!c.identitySecret) { c.identitySecret = rand(); await ref.update({ identitySecret: c.identitySecret }); }
                return res.json({ success: true, connected: true, title: c.title, installUrl, agents, promos, promoError,
                    identitySecret: c.identitySecret, refundMode: c.refundMode || 'team', maxRefund: c.maxRefund || 0, maxRefundCurrency: currencyOf(c.maxRefundCurrency), currencies: CURRENCIES });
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
                await ref.set({ accountId: account.id, title: account.title, agentIds: (await agentsOf(db, owner)).map(a => a.id), approvedPromos: [], identitySecret: rand(), refundMode: 'team', maxRefund: 0, maxRefundCurrency: 'usd', connectedAt: new Date().toISOString() });
                await db.collection('whop_accounts').doc(account.id).set({ owner });
                await tref.delete();
                return res.json({ success: true, connected: true });
            }
            if (op === 'settings') {
                if (!(await ref.get()).exists) return res.status(404).json({ success: false, message: 'Connect Whop first.' });
                const ids = v => Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 100) : [];
                const mine = new Set((await agentsOf(db, owner)).map(a => a.id));
                const patch = { agentIds: ids(body.agentIds).filter(id => mine.has(id)), refundMode: body.refundMode === 'auto' ? 'auto' : 'team', maxRefund: Math.max(0, Number(body.maxRefund) || 0) };
                if (body.maxRefundCurrency) patch.maxRefundCurrency = currencyOf(body.maxRefundCurrency); // an older dashboard does not send it
                if (Array.isArray(body.approvedPromos)) patch.approvedPromos = ids(body.approvedPromos); // left out when codes failed to load
                await ref.update(patch);
                return res.json({ success: true });
            }
            if (op === 'rotate') {
                if (!(await ref.get()).exists) return res.status(404).json({ success: false, message: 'Connect Whop first.' });
                await ref.update({ identitySecret: rand() });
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
        if (allowed && !await allowed(owner)) return;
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

    return { signFor, identify, toolsFor, promptFor, guardLinks, forAgent, runTool, handle, callback, webhook };
}