// Turns an agent's Procedures into model instructions, and reads back the built-in actions.
// Built-ins (live chat, ticket) use a text marker so they work with every model, with or without tool calling.

const asList = v => Array.isArray(v) ? v : [];
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

function blocksOf(p) {
    if (asList(p.blocks).length) return p.blocks;
    const blocks = asList(p.steps).map(text => ({ type: 'step', text: String(text) }));
    if (p.webhookActionId && blocks.length) blocks[blocks.length - 1].text += ` @[action:${p.webhookActionId}]`;
    return blocks;
}
const textsOf = blocks => blocks.flatMap(b => b?.type === 'if'
    ? [...asList(b.cases).flatMap(c => [c.condition, ...asList(c.steps)]), ...asList(b.else)]
    : [b?.text]).map(t => String(t || ''));

export const activeProcedures = list => asList(list)
    .filter(p => p && p.enabled !== false && blocksOf(p).length).slice(0, 20);

export const usesBuiltinActions = list => activeProcedures(list)
    .some(p => textsOf(blocksOf(p)).some(t => /@\[builtin:(live_chat|create_ticket)\]/.test(t)));

export function linkedActionIds(list) {
    const ids = new Set();
    for (const p of activeProcedures(list)) {
        for (const t of textsOf(blocksOf(p))) for (const m of t.matchAll(/@\[action:([^\]\n]+)\]/g)) ids.add(m[1]);
        if (p.webhookActionId) ids.add(p.webhookActionId);
    }
    return ids;
}

function validZone(tz) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
const clock = (date, timeZone) => new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit',
}).format(date);

// Models are bad at time-zone arithmetic, so work out the local time for every zone a procedure mentions.
function timeLines(texts, now, customerTz) {
    const lines = [`- UTC: ${clock(now, 'UTC')}`];
    const seen = new Set();
    for (const text of texts) {
        for (const m of text.matchAll(/\b(?:UTC|GMT)\s*([+\-−])\s*(\d{1,2})(?:[:.](\d{2}))?/gi)) {
            const sign = m[1] === '+' ? 1 : -1, hours = +m[2], mins = +(m[3] || 0);
            const label = `UTC${sign > 0 ? '+' : '-'}${hours}${mins ? ':' + String(mins).padStart(2, '0') : ''}`;
            if (hours > 14 || mins > 59 || seen.has(label)) continue;
            seen.add(label);
            lines.push(`- ${label}: ${clock(new Date(now.getTime() + sign * (hours * 60 + mins) * 60000), 'UTC')}`);
        }
        for (const m of text.matchAll(/\b(?:Africa|America|Asia|Australia|Europe|Pacific)\/[A-Za-z_]+/g)) {
            if (seen.has(m[0]) || !validZone(m[0])) continue;
            seen.add(m[0]);
            lines.push(`- ${m[0]}: ${clock(now, m[0])}`);
        }
    }
    if (customerTz && validZone(customerTz)) lines.push(`- Customer's local time (${customerTz}): ${clock(now, customerTz)}`);
    return lines;
}

export function procedureInstructions({ procedures, actions = [], actionFunctionName, handoffEnabled = true, source = 'web', timezone = '', agentName = 'Assistant', now = new Date() }) {
    const list = activeProcedures(procedures);
    if (!list.length) return '';
    const tz = timezone && validZone(timezone) ? timezone : 'UTC';
    const vars = {
        current_time: `${new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(now)} (${tz})`,
        current_date: new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'long' }).format(now),
        day_of_week: new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(now),
        channel: source,
        agent_name: agentName,
    };
    const render = text => clip(text, 2000)
        .replace(/\{\{(\w+)\}\}/g, (all, key) => vars[key] ?? all)
        .replace(/@\[([^\]\n]+)\]/g, (_, token) => {
            if (token === 'builtin:live_chat') return handoffEnabled ? 'LIVE CHAT (end your reply with [[live_chat]])' : 'live chat (not available: say so and offer other help)';
            if (token === 'builtin:create_ticket') return 'CREATE TICKET (end your reply with [[create_ticket: short summary | customer contact]])';
            const action = actions.find(a => 'action:' + a.id === token);
            return action ? `the tool "${actionFunctionName(action)}"` : '(an action that is no longer available)';
        });

    const body = list.map((p, n) => {
        const lines = [`### Procedure ${n + 1}: ${clip(p.title, 120)}`, `When to use: ${render(p.trigger)}`];
        blocksOf(p).forEach((b, i) => {
            if (b?.type !== 'if') { lines.push(`${i + 1}. ${render(b?.text)}`); return; }
            lines.push(`${i + 1}. Follow only the first branch below whose condition is true:`);
            asList(b.cases).forEach((c, k) => {
                lines.push(`   ${k ? 'ELSE IF' : 'IF'} ${render(c.condition)}`);
                asList(c.steps).forEach((s, j) => lines.push(`      ${j + 1}) ${render(s)}`));
            });
            if (asList(b.else).length) {
                lines.push('   ELSE');
                b.else.forEach((s, j) => lines.push(`      ${j + 1}) ${render(s)}`));
            }
        });
        return lines.join('\n');
    }).join('\n\n');

    const builtins = usesBuiltinActions(list)
        ? '\n\nBUILT-IN ACTIONS\n'
            + 'A marker is what actually performs the action. Put it alone on the last line, only when a step calls for it, and never claim the action happened without it. Do not mention the marker to the customer.\n'
            + (handoffEnabled ? '- [[live_chat]] connects the customer to a human agent. Also use it if the customer asks for a human and no procedure says otherwise.\n' : '')
            + '- [[create_ticket: summary | contact]] opens a ticket for the team. Before using it, ask for an email or phone number if the conversation has none (skip if the customer declines). Create it once per issue.'
        : '';

    return '\n\n[PROCEDURES]\nWhen the conversation matches a procedure\'s "When to use", follow its steps in order. '
        + 'If a step needs information from the customer, ask for it and wait before going on. Never mention procedures, steps or conditions to the customer. '
        + 'Use an exact matching Pinned Answer when available. Never claim an action succeeded without a successful tool result. Do not invent business facts or steps. If no procedure matches, answer from the available knowledge and say when information is missing.\n\n'
        + 'CURRENT DATE AND TIME (use these to judge time conditions)\n'
        + timeLines(list.flatMap(p => textsOf(blocksOf(p))), now, timezone).join('\n')
        + '\n\n' + body + builtins;
}

export function takeProcedureMarkers(text) {
    let liveChat = false, ticket = null;
    const clean = String(text || '')
        .replace(/\[\[\s*live_chat\s*\]\]/gi, () => { liveChat = true; return ''; })
        .replace(/\[\[\s*create_ticket\s*(?::([^\]]*))?\]\]/gi, (_, args) => {
            const [summary, contact] = String(args || '').split('|');
            ticket = { summary: clip(summary, 300), contact: clip(contact, 160) };
            return '';
        })
        .replace(/\n{3,}/g, '\n\n').trim();
    return { text: clean, liveChat, ticket };
}