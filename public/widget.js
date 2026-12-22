(async function () {
    // ── Prevent Duplicate Initialization ─────────────────────────────────────
    if (document.getElementById('cc-widget-bubble') || document.getElementById('cc-widget-window')) {
        return;
    }

    const scriptTag  = document.currentScript;
    const businessId = scriptTag?.getAttribute('data-business-id');
    // Set by the dashboard's Test Agent page, so agents on any channel can be previewed.
    const isPreview  = scriptTag?.getAttribute('data-preview') === 'true';

    if (!businessId) {
        console.error('Comex AI Widget Error: Missing data-business-id attribute.');
        return;
    }

    // ── Session State ────────────────────────────────────────────────────────
    let chatHistory  = [];
    let savedMessages = [];
    let isSending    = false;
    let savePastChatsEnabled = false;

    const SESSION_KEY = `comex_widget_session_${businessId}`;
    const CHATS_KEY   = `comex_widget_chats_${businessId}`;

    const newConvId = () => {
        const a = new Uint32Array(3);
        crypto.getRandomValues(a);
        return `conv-${Date.now()}-${Array.from(a).map(n => n.toString(36)).join('')}`;
    };

    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}

    function loadSession() {
        try {
            const raw = sessionStorage.getItem(SESSION_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (e) { return null; }
    }
    function readChats() {
        try {
            const a = JSON.parse(localStorage.getItem(CHATS_KEY) || '[]');
            return Array.isArray(a) ? a : [];
        } catch (e) { return []; }
    }
    function writeChats(a) {
        try { localStorage.setItem(CHATS_KEY, JSON.stringify(a.slice(0, 30))); } catch (e) {}
    }
    // AI-generated chat titles: asked once per conversation after the first bot reply; falls back to the first message.
    const titleRequested = new Set();
    function requestChatTitle(id, userText, botText) {
        if (titleRequested.has(id)) return;
        titleRequested.add(id);
        fetch('https://comex-backend.vercel.app/api/chat/title', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ businessId, userMessage: String(userText || '').slice(0, 400), botReply: String(botText || '').slice(0, 400) })
        }).then(r => r.json()).then(d => {
            const t = d && typeof d.title === 'string' ? d.title.trim() : '';
            if (!t) return;
            const chats = readChats();
            const c = chats.find(x => x.id === id);
            if (!c) return;
            c.title = t.slice(0, 60);
            c.aiTitle = true;
            writeChats(chats);
            try { if (menuPanel && menuPanel.classList.contains('open')) renderMenu(); } catch (e) {}
        }).catch(() => {});
    }
    function persistPastChat() {
        if (!savePastChatsEnabled) return;
        const first = savedMessages.find(m => m.k === 'user');
        if (!first) return;
        const all = readChats();
        const prev = all.find(c => c.id === conversationId);
        const chats = all.filter(c => c.id !== conversationId);
        const keepAi = !!(prev && prev.aiTitle && prev.title);
        chats.unshift({
            id: conversationId,
            title: keepAi ? prev.title : String(first.text || 'Chat').slice(0, 40),
            aiTitle: keepAi,
            updatedAt: Date.now(),
            messages: savedMessages.slice(-100),
            history: chatHistory.slice(-30),
        });
        writeChats(chats);
        if (!keepAi) {
            const firstBot = savedMessages.find(m => m.k === 'bot' && String(m.text || '').trim());
            if (firstBot) requestChatTitle(conversationId, first.text, firstBot.text);
        }
    }
    function saveSession() {
        try {
            sessionStorage.setItem(SESSION_KEY, JSON.stringify({
                conversationId,
                chatHistory: chatHistory.slice(-30),
                messages: savedMessages.slice(-100),
                humanSessionActive, humanRequestId, humanLastPollISO,
                humanRenderedIds: Array.from(humanRenderedIds),
            }));
        } catch (e) {}
        persistPastChat();
    }
    function clearHumanFromSession() {
        humanSessionActive = false; humanRequestId = null; humanLastPollISO = null;
        humanRenderedIds = new Set();
        saveSession();
    }

    const existingSession = loadSession();
    let conversationId = existingSession?.conversationId || newConvId();

    // ── Human handoff session state ──────────────────────────────────────────
    let humanSessionActive = !!(existingSession?.humanSessionActive && existingSession?.humanRequestId);
    let humanRequestId     = existingSession?.humanRequestId || null;
    let humanPollTimer     = null;
    let humanLastPollISO   = existingSession?.humanLastPollISO || null;
    let humanRenderedIds   = new Set(existingSession?.humanRenderedIds || []);
    let humanPollInFlight  = false;
    if (existingSession?.chatHistory?.length) chatHistory = existingSession.chatHistory;
    if (existingSession?.messages?.length) savedMessages = existingSession.messages;

    // ── Default Configuration ────────────────────────────────────────────────
    let config = {
        name: 'AI Assistant',
        position: 'bottom-right',
        logoBase64: null,
        uiWidgets: {},
        designConfig: {
            themeColor:      '#0f172a',
            typebarSize:      'standard',
            sendButtonStyle: 'icon',
            loadingAnim:      'dots',
            voiceEnabled:    false
        },
        behaviorConfig: {
            allowOutOfTopic: true,
            allowWebSearch: true,
            allowHallucination: false,
            allowAppointmentBooking: false,
            allowHumanHandoff: true,
            allowSavePastChats: false
        },
        messageConfig: {
            user: { showTime: true, editMessage: true, copy: true },
            bot:  { showTime: true, copy: true, regenerate: true, report: true }
        }
    };
    try {
        const r = await fetch(`https://comex-backend.vercel.app/api/config?businessId=${encodeURIComponent(businessId)}`);
        if (r.ok) {
            const result = await r.json();
            if (result.success) {
                if (result.agentBuildMode === 'email' && !isPreview) {
                    return;
                }
                config.name        = result.name        || config.name;
                config.position    = result.position    || config.position;
                config.logoBase64  = result.logoBase64  || config.logoBase64;
                config.designConfig = { ...config.designConfig, ...(result.designConfig || {}) };
                config.uiWidgets = (result.uiWidgets && typeof result.uiWidgets === 'object') ? result.uiWidgets : {};
                if (result.behaviorConfig) config.behaviorConfig = { ...config.behaviorConfig, ...result.behaviorConfig };
                if (result.messageConfig) {
                    config.messageConfig = {
                        user: { ...config.messageConfig.user, ...(result.messageConfig.user || {}) },
                        bot:  { ...config.messageConfig.bot,  ...(result.messageConfig.bot  || {}) }
                    };
                }
            }
        }
    } catch (err) {
        console.warn('Comex Widget: Could not fetch config, using defaults.', err);
    }

    const { themeColor, typebarSize, sendButtonStyle, loadingAnim, voiceEnabled } = config.designConfig;
    const userMsgCfg = config.messageConfig.user;
    const botMsgCfg  = config.messageConfig.bot;
    const humanHandoffEnabled = config.behaviorConfig.allowHumanHandoff !== false;
    savePastChatsEnabled = !!config.behaviorConfig.allowSavePastChats;
    // Save Chats is off: make sure no chats saved earlier (while it was on) linger in this browser.
    if (!savePastChatsEnabled) { try { localStorage.removeItem(CHATS_KEY); } catch (e) {} }
    const LOADING_ANIM = ['dots', 'pulse', 'spinner'].includes(loadingAnim) ? loadingAnim : 'dots';
    const ANIM_DEFAULT_CAPTION = { dots: '', pulse: 'Thinking deeply…', spinner: 'Analyzing…' }[LOADING_ANIM];

    // ── Position Computations ────────────────────────────────────────────────
    const positions = {
        'bottom-right': { bubble: 'bottom:24px; right:24px;', window: 'bottom:96px; right:24px; transform-origin: bottom right;' },
        'bottom-left':  { bubble: 'bottom:24px; left:24px;',  window: 'bottom:96px; left:24px; transform-origin: bottom left;'  },
        'top-right':    { bubble: 'top:24px; right:24px;',    window: 'top:96px; right:24px; transform-origin: top right;'     },
        'top-left':     { bubble: 'top:24px; left:24px;',     window: 'top:96px; left:24px; transform-origin: top left;'      }
    };
    const pos = positions[config.position] || positions['bottom-right'];

    // ── Inject Modern CSS & Micro-Interactions ───────────────────────────────
    const style = document.createElement('style');
    style.textContent = `
        @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:ital,wght@0,400;0,500;0,600;0,700;0,800&display=swap');

        #cc-widget-window, #cc-widget-window *, .cc-confirm-overlay *, .cc-report-overlay * { box-sizing: border-box; }

        #cc-widget-bubble {
            position: fixed; ${pos.bubble}
            width: 60px; height: 60px; background-color: ${themeColor};
            border-radius: 50%; display: flex; align-items: center; justify-content: center;
            cursor: pointer; color: #fff; background-size: cover; background-position: center;
            box-shadow: 0 10px 26px -6px ${themeColor}88, 0 4px 10px rgba(15,23,42,0.16), inset 0 1px 1px rgba(255,255,255,0.3);
            border: 2px solid rgba(255,255,255,0.4);
            transition: transform .25s cubic-bezier(0.34,1.56,0.64,1), box-shadow .25s ease;
            z-index: 999999; user-select: none; will-change: transform;
        }
        #cc-widget-bubble:hover { transform: scale(1.07) translateY(-2px); box-shadow: 0 14px 30px -6px ${themeColor}aa, 0 6px 14px rgba(15,23,42,0.2); }
        #cc-widget-bubble:active { transform: scale(.94); }
        #cc-widget-bubble svg { width: 26px; height: 26px; fill: currentColor; }

        #cc-widget-window {
            position: fixed; ${pos.window}
            width: 400px; height: 680px; max-height: calc(100vh - 120px);
            background: #fff; border: 1px solid rgba(226,232,240,.9); border-radius: 24px;
            display: none; flex-direction: column; overflow: hidden;
            box-shadow: 0 28px 65px -14px rgba(15,23,42,.28), 0 0 0 1px rgba(15,23,42,.03);
            z-index: 999999; color: #0f172a; opacity: 0;
            font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            transform: scale(.94) translateY(16px); will-change: transform, opacity;
            transition: opacity .3s cubic-bezier(0.16,1,0.3,1), transform .3s cubic-bezier(0.16,1,0.3,1);
        }
        #cc-widget-window.cc-open { display: flex; opacity: 1; transform: scale(1) translateY(0); }
        #cc-widget-window.cc-closed { opacity: 0; transform: scale(.94) translateY(16px); pointer-events: none; }

        .cc-header {
            padding: 16px 20px; color: #fff; flex-shrink: 0; position: relative; overflow: hidden;
            display: flex; align-items: center; justify-content: space-between;
            background: linear-gradient(135deg, ${themeColor} 0%, ${themeColor}e6 100%);
        }
        .cc-header::before {
            content: ''; position: absolute; top: -60%; right: -20%; width: 260px; height: 260px;
            background: radial-gradient(circle, rgba(255,255,255,.18) 0%, transparent 65%); pointer-events: none;
        }
        .cc-header-left { display: flex; align-items: center; gap: 12px; position: relative; z-index: 1; min-width: 0; }
        .cc-avatar-container { position: relative; flex-shrink: 0; }
        .cc-avatar {
            width: 44px; height: 44px; border-radius: 50%; background: rgba(255,255,255,.22);
            border: 2px solid rgba(255,255,255,.45); display: flex; align-items: center; justify-content: center;
            color: #fff; box-shadow: 0 4px 12px rgba(0,0,0,.12);
        }
        .cc-avatar svg { width: 21px; height: 21px; fill: currentColor; }
        .cc-status-dot { width: 12px; height: 12px; background: #22c55e; border: 2px solid ${themeColor}; border-radius: 50%; position: absolute; bottom: 0; right: 0; }
        .cc-bot-title { font-weight: 800; font-size: 15.5px; letter-spacing: -.01em; margin-bottom: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .cc-bot-status { font-size: 12px; opacity: .9; font-weight: 500; }

        .cc-header-actions { display: flex; gap: 6px; position: relative; z-index: 1; }
        .cc-close-btn, .cc-endchat-btn {
            width: 34px; height: 34px; border-radius: 50%; cursor: pointer; color: #fff;
            background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.22);
            display: flex; align-items: center; justify-content: center; transition: all .2s cubic-bezier(0.16,1,0.3,1);
        }
        .cc-close-btn:hover { background: rgba(255,255,255,.28); transform: rotate(90deg); }
        .cc-endchat-btn:hover { background: rgba(239,68,68,.9); border-color: transparent; transform: scale(1.06); }
        .cc-close-btn svg, .cc-endchat-btn svg { width: 16px; height: 16px; stroke: currentColor; }

        /* ── Past chats menu (three-dot) ── */
        .cc-menu-btn {
            width: 34px; height: 34px; border-radius: 50%; cursor: pointer; color: #fff;
            background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.22);
            display: none; align-items: center; justify-content: center; transition: background .2s;
        }
        .cc-menu-btn:hover { background: rgba(255,255,255,.28); }
        .cc-menu-btn svg { width: 16px; height: 16px; }
        .cc-menu-panel {
            position: absolute; top: 68px; right: 14px; width: 260px; max-height: 340px; overflow-y: auto;
            background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 8px; z-index: 5;
            box-shadow: 0 18px 40px rgba(15,23,42,.22); display: none;
        }
        .cc-menu-panel.open { display: block; animation: ccFadeIn .2s ease forwards; }
        .cc-menu-new {
            width: 100%; text-align: left; background: ${themeColor}; color: #fff; border: none;
            border-radius: 10px; padding: 10px 12px; font-family: inherit; font-weight: 700; font-size: 13px;
            cursor: pointer; margin-bottom: 6px;
        }
        .cc-menu-label { font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: .06em; color: #94a3b8; padding: 8px 6px 4px; }
        .cc-menu-empty { font-size: 12.5px; color: #94a3b8; padding: 8px 6px; }
        .cc-menu-chat { display: flex; align-items: center; gap: 6px; padding: 9px 10px; border-radius: 10px; cursor: pointer; }
        .cc-menu-chat:hover, .cc-menu-chat.active { background: #f1f5f9; }
        .cc-menu-chat-main { flex: 1; min-width: 0; }
        .cc-menu-chat-title { font-size: 13px; font-weight: 700; color: #0f172a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .cc-menu-chat-date { font-size: 11px; color: #94a3b8; }
        .cc-menu-del { background: none; border: none; color: #94a3b8; cursor: pointer; font-size: 12px; }
        .cc-menu-del:hover { color: #ef4444; }

        .cc-confirm-overlay, .cc-report-overlay {
            position: fixed; inset: 0; background: rgba(15,23,42,.55); backdrop-filter: blur(5px);
            display: flex; align-items: center; justify-content: center; padding: 20px;
            font-family: 'Plus Jakarta Sans', -apple-system, sans-serif; animation: ccFadeIn .2s ease forwards;
        }
        .cc-confirm-overlay { z-index: 1000001; } .cc-report-overlay { z-index: 1000000; }
        .cc-confirm-card, .cc-report-card {
            background: #fff; border-radius: 22px; width: 100%; padding: 24px; transform: scale(.95);
            box-shadow: 0 24px 50px rgba(0,0,0,.25); animation: ccPopIn .25s cubic-bezier(0.34,1.56,0.64,1) forwards;
        }
        .cc-confirm-card { max-width: 320px; text-align: center; }
        .cc-report-card { max-width: 400px; max-height: 90vh; overflow-y: auto; }
        @keyframes ccPopIn { to { transform: scale(1); } }
        .cc-confirm-card p { font-size: 14.5px; font-weight: 700; margin: 0 0 20px; line-height: 1.5; }
        .cc-confirm-actions, .cc-report-actions { display: flex; gap: 10px; }
        .cc-report-actions { margin-top: 20px; }
        .cc-confirm-actions button, .cc-report-actions button { flex: 1; padding: 12px; border-radius: 12px; font-weight: 700; font-size: 13.5px; cursor: pointer; border: none; font-family: inherit; transition: all .2s; }
        .cc-confirm-cancel, .cc-rcancel { background: #f1f5f9; color: #475569; }
        .cc-confirm-cancel:hover, .cc-rcancel:hover { background: #e2e8f0; }
        .cc-confirm-ok { background: #ef4444; color: #fff; box-shadow: 0 6px 14px rgba(239,68,68,.28); }
        .cc-confirm-ok:hover { background: #dc2626; transform: translateY(-1px); }
        .cc-rsubmit { background: ${themeColor}; color: #fff; box-shadow: 0 6px 14px ${themeColor}55; }
        .cc-rsubmit:hover { transform: translateY(-1px); }
        .cc-rsubmit:disabled { opacity: .6; cursor: not-allowed; transform: none; }

        .cc-chatbox {
            flex: 1; padding: 18px 18px 12px; overflow-y: auto; display: flex; flex-direction: column; gap: 16px;
            background: #f8fafc; scroll-behavior: smooth;
        }
        .cc-chatbox::-webkit-scrollbar { width: 5px; }
        .cc-chatbox::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 10px; }

        .cc-welcome-card {
            background: #fff; border: 1px solid #e2e8f0; border-radius: 20px; padding: 18px;
            box-shadow: 0 8px 24px -10px rgba(15,23,42,.06); animation: ccFadeIn .35s ease forwards;
        }
        .cc-welcome-card p { margin: 0 0 14px; font-size: 13.5px; color: #475569; line-height: 1.55; font-weight: 500; }
        .cc-suggested-grid { display: flex; flex-direction: column; gap: 8px; }
        .cc-suggested-chip {
            background: #f8fafc; border: 1px solid #e2e8f0; padding: 11px 14px; border-radius: 13px;
            font-size: 13px; color: #334155; cursor: pointer; font-weight: 600;
            display: flex; align-items: center; justify-content: space-between; transition: all .2s cubic-bezier(0.16,1,0.3,1);
        }
        .cc-suggested-chip:hover { background: #fff; border-color: ${themeColor}; color: ${themeColor}; transform: translateY(-1px); box-shadow: 0 6px 14px rgba(15,23,42,.06); }

        .cc-bubble-container { display: flex; flex-direction: column; width: 100%; animation: ccFadeIn .28s cubic-bezier(0.16,1,0.3,1) forwards; }
        @keyframes ccFadeIn { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }

        /* ── Agent sender row (Avatar + Label before every agent message) ── */
        .cc-sender-row {
            display: flex; align-items: center; gap: 8px; margin-bottom: 6px;
        }
        .cc-msg-avatar {
            width: 24px; height: 24px; border-radius: 50%; background: ${themeColor}; color: #fff;
            display: flex; align-items: center; justify-content: center; flex-shrink: 0;
            background-size: cover; background-position: center;
            border: 1.5px solid rgba(15,23,42,.08); box-shadow: 0 2px 6px rgba(15,23,42,.1);
        }
        .cc-msg-avatar svg { width: 13px; height: 13px; fill: currentColor; }
        .cc-agent .cc-msg-avatar { background: #059669; }
        .cc-sender-name {
            font-size: 12px; font-weight: 700; color: #334155; letter-spacing: -.01em;
        }
        .cc-agent-body {
            padding-left: 32px; display: flex; flex-direction: column; align-items: flex-start; width: 100%;
        }

        .cc-bubble { max-width: 86%; padding: 12px 15px; border-radius: 16px; font-size: 13.8px; line-height: 1.56; word-break: break-word; font-weight: 500; }
        .cc-bubble p { margin: 0 0 6px; } .cc-bubble p:last-child { margin-bottom: 0; }
        .cc-bubble ul, .cc-bubble ol { margin: 4px 0 6px 18px; padding: 0; } .cc-bubble li { margin-bottom: 3px; }
        .cc-bubble a { color: inherit; text-decoration: underline; text-underline-offset: 2px; font-weight: 700; }
        .cc-sources { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 10px; padding-top: 9px; border-top: 1px solid rgba(128,128,128,0.22); }
        .cc-src-label { font-size: 11px; font-weight: 600; opacity: .65; margin-right: 2px; }
        .cc-bubble a.cc-src { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 50%; background: #fff; border: 1px solid rgba(128,128,128,0.35); overflow: hidden; text-decoration: none; color: #334155; font-size: 12px; font-weight: 700; transition: transform .15s ease; }
        .cc-bubble a.cc-src:hover { transform: translateY(-1px); }
        .cc-bubble a.cc-src img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; background: #fff; padding: 4px; box-sizing: border-box; border-radius: 50%; }
        .cc-bubble a.cc-src .cc-src-fb { line-height: 1; }
        .cc-bubble code { background: rgba(15,23,42,.07); padding: 1px 6px; border-radius: 6px; font-size: .86em; }

        .cc-user { align-items: flex-end; }
        .cc-user .cc-bubble {
            background: linear-gradient(135deg, ${themeColor}, ${themeColor}e0);
            color: #fff; border-bottom-right-radius: 4px;
            box-shadow: 0 6px 16px -6px ${themeColor}77;
        }
        .cc-ai { align-items: flex-start; }
        .cc-ai .cc-bubble {
            background: #fff; color: #0f172a; border-top-left-radius: 4px;
            border: 1px solid #e2e8f0; box-shadow: 0 2px 8px rgba(15,23,42,.04);
        }
        .cc-agent { align-items: flex-start; }
        .cc-agent .cc-bubble {
            background: #ecfdf5; color: #065f46; border-top-left-radius: 4px;
            border: 1px solid #a7f3d0; box-shadow: 0 2px 8px rgba(6,95,70,.05);
        }
        .cc-system-note { align-self: center; font-size: 11.5px; color: #64748b; font-weight: 700; padding: 5px 14px; background: #e8edf3; border-radius: 100px; }

        /* ── Interactive booking calendar (Calendly times) ── */
        .cc-cal { width: 100%; max-width: 330px; margin-top: 8px; background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; box-shadow: 0 6px 20px -8px rgba(15,23,42,.12); overflow: hidden; font-size: 13px; color: #0f172a; animation: ccFadeIn .35s cubic-bezier(0.16,1,0.3,1) forwards; }
        .cc-cal-head { padding: 13px 15px 10px; border-bottom: 1px solid #f1f5f9; }
        .cc-cal-title { font-weight: 800; font-size: 14px; line-height: 1.3; }
        .cc-cal-sub { display: flex; align-items: center; gap: 5px; margin-top: 3px; font-size: 11.5px; color: #64748b; font-weight: 600; }
        .cc-cal-sub svg { width: 12px; height: 12px; stroke: currentColor; fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
        .cc-cal-stage { display: grid; padding: 10px 12px 6px; }
        .cc-cal-pane { grid-area: 1 / 1; transition: opacity .26s ease, transform .3s cubic-bezier(0.16,1,0.3,1), visibility 0s linear 0s; }
        .cc-cal-pane.cc-off { opacity: 0; visibility: hidden; pointer-events: none; transition: opacity .2s ease, transform .3s cubic-bezier(0.16,1,0.3,1), visibility 0s linear .3s; }
        .cc-cal-pane.cc-off.cc-left { transform: translateX(-26px); }
        .cc-cal-pane.cc-off.cc-right { transform: translateX(26px); }
        .cc-cal-nav { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
        .cc-cal-month { font-weight: 800; font-size: 13.5px; }
        .cc-cal-navbtn { width: 28px; height: 28px; border-radius: 50%; border: none; background: transparent; color: #334155; cursor: pointer; display: flex; align-items: center; justify-content: center; transition: background .15s; }
        .cc-cal-navbtn:hover:not(:disabled) { background: #f1f5f9; }
        .cc-cal-navbtn:disabled { opacity: .3; cursor: default; }
        .cc-cal-navbtn svg { width: 15px; height: 15px; stroke: currentColor; fill: none; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }
        .cc-cal-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 3px; text-align: center; }
        .cc-cal-dow { font-size: 10px; font-weight: 800; color: #94a3b8; letter-spacing: .04em; padding: 4px 0; text-transform: uppercase; }
        .cc-cal-day { aspect-ratio: 1 / 1; border: none; border-radius: 50%; background: transparent; font: inherit; font-size: 12.5px; font-weight: 600; color: #cbd5e1; cursor: default; position: relative; display: flex; align-items: center; justify-content: center; padding: 0; }
        .cc-cal-day.cc-avail { background: ${themeColor}14; color: ${themeColor}; font-weight: 800; cursor: pointer; transition: transform .15s, background .15s, color .15s; }
        .cc-cal-day.cc-avail:hover { background: ${themeColor}; color: #fff; transform: scale(1.08); }
        .cc-cal-day.cc-today::after { content: ''; position: absolute; bottom: 4px; left: 50%; width: 4px; height: 4px; margin-left: -2px; border-radius: 50%; background: currentColor; opacity: .7; }
        .cc-cal-day:focus-visible, .cc-cal-slot:focus-visible, .cc-cal-back:focus-visible, .cc-cal-navbtn:focus-visible { outline: 2px solid ${themeColor}; outline-offset: 2px; }
        .cc-cal-back { display: inline-flex; align-items: center; gap: 4px; border: none; background: transparent; color: #475569; font: inherit; font-size: 12px; font-weight: 700; cursor: pointer; padding: 4px 6px 4px 2px; border-radius: 8px; }
        .cc-cal-back:hover { background: #f1f5f9; }
        .cc-cal-back svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }
        .cc-cal-daytitle { font-weight: 800; font-size: 13.5px; margin: 4px 2px 8px; }
        .cc-cal-daytitle small { display: block; font-size: 11px; color: #64748b; font-weight: 600; margin-top: 1px; }
        .cc-cal-slots { display: flex; flex-direction: column; gap: 7px; max-height: 214px; overflow-y: auto; padding: 2px 3px 4px 1px; scrollbar-width: thin; }
        .cc-cal-slot { display: block; text-align: center; padding: 10px 12px; border: 1.5px solid ${themeColor}55; border-radius: 10px; color: ${themeColor}; font-weight: 800; font-size: 13px; text-decoration: none; background: #fff; transition: background .15s, color .15s, border-color .15s, transform .15s; }
        .cc-cal-slot:hover { background: ${themeColor}; border-color: ${themeColor}; color: #fff; transform: translateY(-1px); }
        .cc-cal-slot.cc-chosen { background: ${themeColor}; border-color: ${themeColor}; color: #fff; }
        .cc-cal-note { min-height: 16px; padding: 0 15px; font-size: 11.5px; font-weight: 700; color: ${themeColor}; }
        button.cc-cal-slot { width: 100%; font: inherit; font-weight: 800; font-size: 13px; cursor: pointer; }
        .cc-cal-sum { display: flex; align-items: center; gap: 10px; padding: 10px 12px; margin: 2px 0 10px; border-radius: 12px; background: ${themeColor}14; }
        .cc-cal-sum svg { width: 20px; height: 20px; flex-shrink: 0; stroke: ${themeColor}; fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
        .cc-cal-sum b { display: block; font-size: 13px; font-weight: 800; }
        .cc-cal-sum span { display: block; font-size: 11.5px; color: #64748b; font-weight: 600; margin-top: 1px; }
        .cc-cal input.cc-cal-in { display: block; width: 100%; box-sizing: border-box; margin: 0 0 8px; padding: 10px 12px; border: 1.5px solid #e2e8f0; border-radius: 10px; font: inherit; font-size: 13px; font-weight: 600; color: #0f172a; background: #f8fafc; outline: none; transition: border-color .15s, box-shadow .15s, background .15s; }
        .cc-cal input.cc-cal-in:focus { border-color: ${themeColor}; background: #fff; box-shadow: 0 0 0 3px ${themeColor}14; }
        .cc-cal input.cc-cal-in:disabled { opacity: .6; }
        .cc-cal-err { min-height: 0; font-size: 11.5px; font-weight: 700; color: #dc2626; line-height: 1.4; margin: 0 2px 6px; }
        .cc-cal-err:empty { display: none; }
        .cc-cal-err a { color: ${themeColor}; text-decoration: underline; }
        .cc-cal-confirm { display: block; width: 100%; padding: 11px 12px; border: none; border-radius: 10px; background: ${themeColor}; color: #fff; font: inherit; font-size: 13px; font-weight: 800; cursor: pointer; transition: transform .15s, opacity .15s, box-shadow .15s; box-shadow: 0 6px 14px -6px ${themeColor}; }
        .cc-cal-confirm:hover:not(:disabled) { transform: translateY(-1px); }
        .cc-cal-confirm:disabled { opacity: .65; cursor: default; }
        .cc-cal-done { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 10px 6px 6px; }
        .cc-cal-tick { width: 46px; height: 46px; border-radius: 50%; background: #dcfce7; display: flex; align-items: center; justify-content: center; animation: ccCalPop .45s cubic-bezier(0.16,1,0.3,1) both; }
        .cc-cal-tick svg { width: 24px; height: 24px; stroke: #16a34a; fill: none; stroke-width: 3; stroke-linecap: round; stroke-linejoin: round; }
        .cc-cal-done-title { font-weight: 800; font-size: 15px; margin-top: 10px; }
        .cc-cal-done-lines { display: flex; flex-direction: column; gap: 2px; margin-top: 8px; font-size: 13px; }
        .cc-cal-done-lines b { font-weight: 800; }
        .cc-cal-dim { color: #64748b; font-size: 11.5px; font-weight: 600; }
        .cc-cal-done-mail { margin-top: 10px; font-size: 11.5px; color: #475569; font-weight: 600; line-height: 1.45; }
        .cc-cal-done-links { display: flex; gap: 14px; margin-top: 10px; font-size: 12px; font-weight: 800; }
        .cc-cal-done-links a { color: ${themeColor}; text-decoration: none; }
        .cc-cal-done-links a:hover { text-decoration: underline; }
        @keyframes ccCalPop { from { transform: scale(.4); opacity: 0; } to { transform: scale(1); opacity: 1; } }
        .cc-cal-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 15px 12px; font-size: 11px; color: #64748b; font-weight: 600; border-top: 1px solid #f1f5f9; margin-top: 6px; }
        .cc-cal-tz { display: flex; align-items: center; gap: 5px; min-width: 0; }
        .cc-cal-tz span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .cc-cal-tz svg { width: 12px; height: 12px; flex-shrink: 0; stroke: currentColor; fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
        .cc-cal-foot a { color: ${themeColor}; font-weight: 800; text-decoration: none; white-space: nowrap; }
        .cc-cal-foot a:hover { text-decoration: underline; }
        @media (prefers-reduced-motion: reduce) { .cc-cal, .cc-cal-pane { animation: none !important; transition: none !important; } }
        .cc-meta-row { display: flex; align-items: center; gap: 8px; margin-top: 4px; padding: 0 4px; }
        .cc-user .cc-meta-row { flex-direction: row-reverse; }
        .cc-meta { font-size: 10.5px; color: #94a3b8; font-weight: 600; }
        .cc-msg-actions { display: flex; gap: 2px; opacity: 0; transition: opacity .2s; }
        .cc-bubble-container:hover .cc-msg-actions { opacity: 1; }
        .cc-action-btn { background: transparent; border: none; cursor: pointer; color: #94a3b8; width: 24px; height: 24px; display: flex; align-items: center; justify-content: center; border-radius: 7px; padding: 0; transition: all .15s; }
        .cc-action-btn:hover { background: #e2e8f0; color: #1e293b; transform: scale(1.08); }
        .cc-action-btn.cc-reported { color: #ef4444; }
        .cc-action-btn svg { width: 13.5px; height: 13.5px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }

        .cc-widget-row { align-self: flex-start; width: 100%; max-width: 330px; animation: ccFadeIn .4s cubic-bezier(0.16,1,0.3,1) forwards; }
        .cc-widget-row .cw-card input { width: 100%; padding: 10px 12px; border: 1.5px solid #e2e8f0; border-radius: 11px; margin: 4px 0 10px; font: inherit; font-size: 13px; outline: none; background: #f8fafc; transition: border-color .2s, box-shadow .2s; }
        .cc-widget-row .cw-card input:focus { border-color: ${themeColor}; background: #fff; box-shadow: 0 0 0 4px ${themeColor}1f; }
        .cc-widget-row .cw-submit:disabled { opacity: .6; cursor: not-allowed; }

        .cc-footer { padding: 12px 16px 10px; background: #fff; border-top: 1px solid #eef2f6; display: flex; gap: 10px; align-items: center; flex-shrink: 0; }
        .cc-input-wrapper { flex: 1; position: relative; display: flex; align-items: center; }
        .cc-input {
            width: 100%; background: #f1f5f9; border: 1.5px solid transparent; color: #0f172a; outline: none; font-family: inherit;
            padding: ${typebarSize === 'large' ? '14px 44px 14px 16px' : '11px 44px 11px 16px'};
            font-size: 13.8px; border-radius: 14px; font-weight: 500; transition: all .2s ease;
        }
        .cc-input::placeholder { color: #94a3b8; }
        .cc-input:focus { border-color: ${themeColor}; background: #fff; box-shadow: 0 0 0 3px ${themeColor}1a; }
        .cc-send-btn {
            background: ${themeColor}; border: none; color: #fff; cursor: pointer; display: flex; align-items: center; justify-content: center;
            padding: ${sendButtonStyle === 'pill' ? '0 20px' : '0'}; width: ${sendButtonStyle === 'pill' ? 'auto' : '42px'}; height: 42px;
            border-radius: ${sendButtonStyle === 'pill' ? '14px' : '12px'}; font-weight: 700; font-family: inherit; font-size: 13.5px; flex-shrink: 0;
            box-shadow: 0 6px 14px -4px ${themeColor}88; transition: all .2s cubic-bezier(0.16,1,0.3,1);
        }
        .cc-send-btn svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2.5; stroke-linecap: round; stroke-linejoin: round; transition: transform .2s; }
        .cc-send-btn:hover:not(:disabled) { transform: scale(1.05); } .cc-send-btn:hover:not(:disabled) svg { transform: translateX(1.5px); }
        .cc-send-btn:active:not(:disabled) { transform: scale(.95); }
        .cc-send-btn:disabled { opacity: .4; cursor: not-allowed; box-shadow: none; }

        .cc-mic-btn { position: absolute; right: 8px; background: none; border: none; color: #64748b; cursor: pointer; padding: 6px; display: ${voiceEnabled ? 'flex' : 'none'}; align-items: center; justify-content: center; border-radius: 50%; transition: all .2s; }
        .cc-mic-btn:hover { color: #0f172a; background: #e2e8f0; }
        .cc-mic-btn svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2; }
        .cc-mic-btn.recording { color: #ef4444; background: #fef2f2; }

        .cc-typing { display: none; align-self: flex-start; flex-direction: column; width: 100%; }
        .cc-typing.visible { display: flex; animation: ccFadeIn .25s ease forwards; }
        .cc-typing-dots {
            display: inline-flex; align-items: center; gap: 5px; background: #fff; border: 1px solid #e2e8f0;
            padding: 12px 16px; border-radius: 16px; border-top-left-radius: 4px;
            box-shadow: 0 2px 8px rgba(15,23,42,.04); margin-left: 32px; width: fit-content;
        }
        .cc-dot { width: 6.5px; height: 6.5px; border-radius: 50%; background: ${themeColor}; opacity: .55; animation: ccBounce 1.4s ease-in-out infinite; }
        .cc-dot:nth-child(2) { animation-delay: .2s; } .cc-dot:nth-child(3) { animation-delay: .4s; }
        @keyframes ccBounce { 0%,80%,100% { transform: translateY(0); } 40% { transform: translateY(-5px); } }

        .cc-brand-footer { text-align: center; font-size: 11px; color: #94a3b8; padding: 0 0 10px; background: #fff; font-weight: 600; }
        .cc-brand-footer a { color: #64748b; text-decoration: none; font-weight: 800; } .cc-brand-footer a:hover { color: ${themeColor}; }

        .cc-report-card h3 { margin: 0 0 4px; font-size: 17px; font-weight: 800; }
        .cc-report-card p.cc-rsub { margin: 0 0 16px; font-size: 12.5px; color: #64748b; font-weight: 500; }
        .cc-rfield { margin-bottom: 14px; }
        .cc-rfield label { display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 6px; text-transform: uppercase; letter-spacing: .04em; }
        .cc-rfield input, .cc-rfield textarea { width: 100%; border: 1.5px solid #e2e8f0; border-radius: 11px; padding: 10px 12px; font-family: inherit; font-size: 13.5px; outline: none; resize: vertical; transition: border-color .2s; }
        .cc-rfield input:focus, .cc-rfield textarea:focus { border-color: ${themeColor}; }
        .cc-rfield textarea[readonly] { background: #f8fafc; color: #64748b; }
        .cc-rphone-row { display: flex; gap: 8px; } .cc-rphone-row input:first-child { width: 78px; flex-shrink: 0; }
        .cc-rstars { display: flex; gap: 6px; }
        .cc-rstar { font-size: 24px; cursor: pointer; color: #cbd5e1; user-select: none; transition: color .15s, transform .15s; }
        .cc-rstar.active { color: #f59e0b; } .cc-rstar:hover { transform: scale(1.2); }
        .cc-rerror { color: #ef4444; font-size: 12px; font-weight: 700; margin-bottom: 12px; display: none; }


        /* ── Response animations (Style Studio: Typing Dots / Soft Pulse / Classic Spinner) ── */
        .cc-typing-dots { align-items: center; gap: 9px; max-width: calc(100% - 44px); }
        .cc-dots { display: inline-flex; align-items: center; gap: 5px; }
        .cc-spinner {
            width: 16px; height: 16px; border-radius: 50%; flex-shrink: 0;
            border: 3px solid #e2e8f0; border-top-color: ${themeColor};
            animation: ccSpin 1s linear infinite;
        }
        @keyframes ccSpin { to { transform: rotate(360deg); } }
        .cc-pulse-orb { position: relative; width: 14px; height: 14px; flex-shrink: 0; border-radius: 50%; background: ${themeColor}; animation: ccSoftPulse 1.6s ease-in-out infinite; }
        .cc-pulse-orb::after { content: ''; position: absolute; inset: -5px; border-radius: 50%; background: ${themeColor}; opacity: .25; animation: ccSoftRing 1.6s ease-in-out infinite; }
        @keyframes ccSoftPulse { 0%,100% { transform: scale(.8); opacity: .6; } 50% { transform: scale(1.1); opacity: 1; } }
        @keyframes ccSoftRing { 0%,100% { transform: scale(.8); opacity: .05; } 50% { transform: scale(1.35); opacity: .28; } }
        .cc-typing-caption { font-size: 12.5px; font-weight: 600; color: #475569; line-height: 1.35; animation: ccCaptionIn .25s ease; }
        .cc-typing-caption:empty { display: none; }
        .cc-anim-pulse .cc-typing-caption { font-style: italic; animation: ccCaptionIn .25s ease, ccPulseText 1.2s ease-in-out .25s infinite alternate; }
        @keyframes ccPulseText { from { opacity: .55; } to { opacity: 1; } }
        @keyframes ccCaptionIn { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: translateY(0); } }
        @media (prefers-reduced-motion: reduce) {
            .cc-dot, .cc-pulse-orb, .cc-pulse-orb::after, .cc-anim-pulse .cc-typing-caption { animation: none; }
            .cc-spinner { animation-duration: 2.4s; }
        }

        /* ── Refresh (clear chat) button — shown only when Save Chats is off ── */
        .cc-refresh-btn {
            width: 34px; height: 34px; border-radius: 50%; cursor: pointer; color: #fff;
            background: rgba(255,255,255,.14); border: 1px solid rgba(255,255,255,.22);
            display: none; align-items: center; justify-content: center; transition: background .2s;
        }
        .cc-refresh-btn:hover { background: rgba(255,255,255,.28); }
        .cc-refresh-btn svg { width: 16px; height: 16px; stroke: currentColor; fill: none; transition: transform .45s cubic-bezier(0.16,1,0.3,1); }
        .cc-refresh-btn.cc-spin svg { transform: rotate(360deg); }

        /* ── Liquid Glass ──────────────────────────────────────────────────────
           Refractive, light-catching surfaces: heavy blur + saturation, a bright
           specular rim, inner glow, a highlight that follows the pointer, spring
           motion, and (Chromium only) a gentle SVG refraction of the backdrop. */
        #cc-widget-window {
            --lg-x: 28%; --lg-y: 0%;
            background:
                radial-gradient(120% 72% at var(--lg-x) var(--lg-y), rgba(255,255,255,.5) 0%, rgba(255,255,255,0) 58%),
                linear-gradient(160deg, rgba(255,255,255,.44) 0%, rgba(255,255,255,.2) 50%, ${themeColor}18 100%);
            -webkit-backdrop-filter: blur(22px) saturate(190%) brightness(1.06);
            backdrop-filter: blur(22px) saturate(190%) brightness(1.06);
            border: 1px solid rgba(255,255,255,.5);
            box-shadow:
                0 34px 80px -18px rgba(15,23,42,.45),
                0 8px 24px -8px rgba(15,23,42,.2),
                inset 0 1.5px 1px rgba(255,255,255,.95),
                inset 0 -1.5px 1px rgba(255,255,255,.35),
                inset 1.5px 0 1px rgba(255,255,255,.55),
                inset -1.5px 0 1px rgba(255,255,255,.25),
                inset 0 0 42px rgba(255,255,255,.22);
            transition: opacity .3s cubic-bezier(0.16,1,0.3,1), transform .6s cubic-bezier(0.34,1.56,0.64,1);
        }
        #cc-widget-window.cc-closed { transition: opacity .25s ease, transform .3s cubic-bezier(0.16,1,0.3,1); }
        #cc-widget-window.cc-lg-refract {
            -webkit-backdrop-filter: blur(14px) url(#cc-liquid-refract) saturate(190%) brightness(1.06);
            backdrop-filter: blur(14px) url(#cc-liquid-refract) saturate(190%) brightness(1.06);
        }
        /* static sheen + one-shot light sweep every time the window opens */
        #cc-widget-window::before {
            content: ''; position: absolute; inset: 0; z-index: 2; pointer-events: none; border-radius: inherit;
            background: linear-gradient(115deg, rgba(255,255,255,.26) 0%, rgba(255,255,255,0) 30%, rgba(255,255,255,0) 70%, rgba(255,255,255,.14) 100%);
        }
        #cc-widget-window::after {
            content: ''; position: absolute; inset: 0; z-index: 2; pointer-events: none; border-radius: inherit; opacity: 0;
            background: linear-gradient(105deg, transparent 38%, rgba(255,255,255,.5) 50%, transparent 62%);
            background-size: 260% 100%; background-position: 130% 0;
        }
        #cc-widget-window.cc-open::after { animation: ccLiquidSweep 1.2s cubic-bezier(0.22,1,0.36,1) .12s 1 both; }
        @keyframes ccLiquidSweep { 0% { opacity: 0; background-position: 130% 0; } 15% { opacity: 1; } 100% { opacity: 0; background-position: -30% 0; } }

        .cc-header {
            background: linear-gradient(135deg, ${themeColor}d9 0%, ${themeColor}96 100%);
            border-bottom: 1px solid rgba(255,255,255,.38);
            box-shadow: inset 0 1.5px 1px rgba(255,255,255,.5), inset 0 -1px 1px rgba(255,255,255,.18);
        }
        .cc-header::after {
            content: ''; position: absolute; left: 0; right: 0; top: 0; height: 52%; pointer-events: none;
            background: linear-gradient(180deg, rgba(255,255,255,.3), rgba(255,255,255,0));
        }
        .cc-close-btn, .cc-endchat-btn, .cc-menu-btn, .cc-refresh-btn {
            background: linear-gradient(160deg, rgba(255,255,255,.34), rgba(255,255,255,.1));
            border: 1px solid rgba(255,255,255,.5);
            box-shadow: 0 4px 10px rgba(15,23,42,.14), inset 0 1.5px 1px rgba(255,255,255,.65), inset 0 -1px 2px rgba(255,255,255,.18);
            transition: transform .35s cubic-bezier(0.34,1.56,0.64,1), background .2s;
        }
        .cc-menu-btn:hover, .cc-refresh-btn:hover { background: linear-gradient(160deg, rgba(255,255,255,.5), rgba(255,255,255,.2)); transform: scale(1.08); }
        .cc-menu-btn:active, .cc-refresh-btn:active { transform: scale(.92); }

        .cc-chatbox { background: transparent; }
        .cc-chatbox::-webkit-scrollbar-thumb { background: rgba(100,116,139,.35); }

        .cc-welcome-card, .cc-suggested-chip, .cc-typing-dots, .cc-ai .cc-bubble {
            background: linear-gradient(145deg, rgba(255,255,255,.8) 0%, rgba(255,255,255,.5) 100%);
            border: 1px solid rgba(255,255,255,.9);
            box-shadow: 0 10px 26px -14px rgba(15,23,42,.32), inset 0 1.5px 1px rgba(255,255,255,1), inset 0 -1px 1px rgba(255,255,255,.4), inset 0 0 14px rgba(255,255,255,.35);
        }
        .cc-suggested-chip { background: linear-gradient(145deg, rgba(255,255,255,.62), rgba(255,255,255,.34)); transition: all .35s cubic-bezier(0.34,1.56,0.64,1); }
        .cc-suggested-chip:hover { background: linear-gradient(145deg, rgba(255,255,255,.92), rgba(255,255,255,.66)); transform: translateY(-2px) scale(1.01); }
        .cc-agent .cc-bubble {
            background: linear-gradient(145deg, rgba(236,253,245,.82), rgba(209,250,229,.5));
            border: 1px solid rgba(167,243,208,.9);
            box-shadow: 0 10px 26px -14px rgba(6,95,70,.3), inset 0 1.5px 1px rgba(255,255,255,.9), inset 0 0 14px rgba(255,255,255,.3);
        }
        .cc-user .cc-bubble {
            background: linear-gradient(180deg, rgba(255,255,255,.24), rgba(255,255,255,0) 55%), linear-gradient(145deg, ${themeColor}f2 0%, ${themeColor}c0 100%);
            border: 1px solid rgba(255,255,255,.38);
            box-shadow: 0 14px 28px -12px ${themeColor}aa, inset 0 1.5px 1px rgba(255,255,255,.55), inset 0 -2px 5px rgba(0,0,0,.12);
        }
        .cc-system-note { background: linear-gradient(145deg, rgba(255,255,255,.55), rgba(226,232,240,.5)); border: 1px solid rgba(255,255,255,.8); box-shadow: inset 0 1px 1px rgba(255,255,255,.9); }

        .cc-footer { background: linear-gradient(180deg, rgba(255,255,255,.32), rgba(255,255,255,.58)); border-top: 1px solid rgba(255,255,255,.8); box-shadow: inset 0 1.5px 1px rgba(255,255,255,.7); }
        .cc-input {
            background: linear-gradient(180deg, rgba(255,255,255,.52), rgba(255,255,255,.3));
            border: 1.5px solid rgba(255,255,255,.8);
            box-shadow: inset 0 2px 5px rgba(15,23,42,.09), inset 0 -1px 1px rgba(255,255,255,.85), 0 4px 14px -8px rgba(15,23,42,.25);
        }
        .cc-input:focus { background: linear-gradient(180deg, rgba(255,255,255,.9), rgba(255,255,255,.7)); border-color: ${themeColor}; box-shadow: inset 0 2px 5px rgba(15,23,42,.06), 0 0 0 3px ${themeColor}22; }
        .cc-send-btn {
            background: linear-gradient(180deg, rgba(255,255,255,.28), rgba(255,255,255,0) 55%), linear-gradient(160deg, ${themeColor}f2, ${themeColor}b8);
            border: 1px solid rgba(255,255,255,.35);
            box-shadow: 0 12px 22px -8px ${themeColor}aa, inset 0 1.5px 1px rgba(255,255,255,.6), inset 0 -2px 4px rgba(0,0,0,.14);
            transition: transform .35s cubic-bezier(0.34,1.56,0.64,1), box-shadow .2s;
        }
        .cc-brand-footer { background: rgba(255,255,255,.55); }

        .cc-menu-panel {
            background: linear-gradient(145deg, rgba(255,255,255,.9), rgba(255,255,255,.7));
            border: 1px solid rgba(255,255,255,.9);
            box-shadow: 0 22px 44px -12px rgba(15,23,42,.35), inset 0 1.5px 1px rgba(255,255,255,1);
            -webkit-backdrop-filter: blur(18px) saturate(170%); backdrop-filter: blur(18px) saturate(170%);
        }
        .cc-menu-chat:hover, .cc-menu-chat.active { background: rgba(241,245,249,.85); }
        .cc-confirm-card, .cc-report-card {
            background: linear-gradient(145deg, rgba(255,255,255,.86), rgba(255,255,255,.62));
            border: 1px solid rgba(255,255,255,.9);
            box-shadow: 0 28px 60px rgba(15,23,42,.32), inset 0 1.5px 1px rgba(255,255,255,1), inset 0 0 22px rgba(255,255,255,.35);
            -webkit-backdrop-filter: blur(24px) saturate(170%); backdrop-filter: blur(24px) saturate(170%);
        }

        /* launcher: glossy liquid orb */
        #cc-widget-bubble {
            border: 1.5px solid rgba(255,255,255,.55);
            box-shadow: 0 14px 32px -8px ${themeColor}99, 0 4px 12px rgba(15,23,42,.18), inset 0 2px 2px rgba(255,255,255,.7), inset 0 -4px 8px rgba(0,0,0,.18), inset 0 0 16px rgba(255,255,255,.22);
            -webkit-backdrop-filter: blur(10px) saturate(180%); backdrop-filter: blur(10px) saturate(180%);
            transition: transform .45s cubic-bezier(0.34,1.56,0.64,1), box-shadow .25s ease;
        }
        #cc-widget-bubble::after {
            content: ''; position: absolute; top: 3px; left: 11%; width: 78%; height: 46%; pointer-events: none;
            border-radius: 50% 50% 60% 60% / 80% 80% 40% 40%;
            background: linear-gradient(180deg, rgba(255,255,255,.6), rgba(255,255,255,0));
        }

        @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
            #cc-widget-window { background: rgba(255,255,255,.97); }
            .cc-menu-panel, .cc-confirm-card, .cc-report-card { background: #fff; }
        }

        @media (max-width: 480px) {
            #cc-widget-window.cc-lg-refract { -webkit-backdrop-filter: blur(22px) saturate(190%) brightness(1.06); backdrop-filter: blur(22px) saturate(190%) brightness(1.06); }
            #cc-widget-window { width: 100% !important; height: 100% !important; max-height: 100vh !important; inset: 0 !important; border-radius: 0 !important; transform: translateY(100%); }
            #cc-widget-window.cc-open { transform: translateY(0); }
            #cc-widget-window.cc-closed { transform: translateY(100%); opacity: 0; }
            .cc-bubble { max-width: 90%; }
        }
    `;
    document.head.appendChild(style);

    const DEFAULT_BOT_SVG = `<svg viewBox="0 0 24 24"><path d="M12 2c-4.97 0-9 4.03-9 9 0 2.12.74 4.07 1.97 5.61L4.35 19.4c-.39.39-.39 1.02 0 1.41.39.39 1.02.39 1.41 0l2.79-2.79C10.09 18.64 11.03 19 12 19c4.97 0 9-4.03 9-9s-4.03-9-9-9zm0 15c-3.31 0-6-2.69-6-6s2.69-6 6-6 6 2.69 6 6-2.69 6-6 6zm-2-7c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1zm4 0c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1zm-4 4h4c.55 0 1-.45 1-1s-.45-1-1-1h-4c-.55 0-1 .45-1 1s.45 1 1 1z"/></svg>`;
    const DEFAULT_USER_SVG = `<svg viewBox="0 0 24 24"><path d="M12 12c2.7 0 4.8-2.1 4.8-4.8S14.7 2.4 12 2.4 7.2 4.5 7.2 7.2 9.3 12 12 12zm0 2.4c-3.2 0-9.6 1.6-9.6 4.8v2.4h19.2v-2.4c0-3.2-6.4-4.8-9.6-4.8z"/></svg>`;

    function createAgentSenderHeader(isHumanAgent) {
        const row = document.createElement('div');
        row.className = 'cc-sender-row';

        const av = document.createElement('div');
        av.className = 'cc-msg-avatar';
        if (isHumanAgent) {
            av.innerHTML = DEFAULT_USER_SVG;
        } else if (config.logoBase64) {
            av.style.backgroundImage = `url('${config.logoBase64}')`;
        } else {
            av.innerHTML = DEFAULT_BOT_SVG;
        }

        const label = document.createElement('span');
        label.className = 'cc-sender-name';
        label.textContent = isHumanAgent ? 'Human Agent' : config.name;

        row.appendChild(av);
        row.appendChild(label);
        return row;
    }

    // ── Build Interactive Floating Bubble ────────────────────────────────────
    const bubble = document.createElement('div');
    bubble.id = 'cc-widget-bubble';
    if (config.logoBase64) {
        bubble.style.backgroundImage = `url('${config.logoBase64}')`;
    } else {
        bubble.innerHTML = `<svg viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 12H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z"/></svg>`;
    }
    document.body.appendChild(bubble);

    // ── Build Main Window Framework ──────────────────────────────────────────
    const win = document.createElement('div');
    win.id = 'cc-widget-window';
    win.className = 'cc-closed';

    // Header Element
    const header = document.createElement('div');
    header.className = 'cc-header';
    const headerLeft = document.createElement('div');
    headerLeft.className = 'cc-header-left';

    const avatarContainer = document.createElement('div');
    avatarContainer.className = 'cc-avatar-container';
    const avatar = document.createElement('div');
    avatar.className = 'cc-avatar';
    if (config.logoBase64) {
        avatar.style.backgroundImage = `url('${config.logoBase64}')`;
        avatar.style.backgroundSize = 'cover';
        avatar.style.backgroundPosition = 'center';
    } else {
        avatar.innerHTML = DEFAULT_BOT_SVG;
    }
    const statusDot = document.createElement('span');
    statusDot.className = 'cc-status-dot';
    avatarContainer.appendChild(avatar);
    avatarContainer.appendChild(statusDot);

    const headerInfo = document.createElement('div');
    const botNameEl = document.createElement('div');
    botNameEl.className = 'cc-bot-title';
    botNameEl.id = 'ccBotTitle';
    botNameEl.textContent = config.name;
    const statusEl = document.createElement('div');
    statusEl.className = 'cc-bot-status';
    statusEl.id = 'ccBotStatusLine';
    statusEl.textContent = 'Replies instantly';
    headerInfo.appendChild(botNameEl);
    headerInfo.appendChild(statusEl);

    headerLeft.appendChild(avatarContainer);
    headerLeft.appendChild(headerInfo);

    const headerActions = document.createElement('div');
    headerActions.className = 'cc-header-actions';

    const endChatBtn = document.createElement('button');
    endChatBtn.className = 'cc-endchat-btn';
    endChatBtn.id = 'ccEndChatBtn';
    endChatBtn.setAttribute('aria-label', 'End conversation with human agent');
    endChatBtn.title = 'End conversation';
    endChatBtn.style.display = 'none';
    endChatBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.338 1.85.573 2.81.7A2 2 0 0 1 22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.362 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91"/><line x1="22" y1="2" x2="2" y2="22"/></svg>`;

    const closeBtn = document.createElement('button');
    closeBtn.className = 'cc-close-btn';
    closeBtn.setAttribute('aria-label', 'Close chat');
    closeBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M18 6L6 18M6 6l12 12" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

    const menuBtn = document.createElement('button');
    menuBtn.className = 'cc-menu-btn';
    menuBtn.setAttribute('aria-label', 'Past chats');
    menuBtn.title = 'Past chats';
    menuBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>`;
    if (savePastChatsEnabled) menuBtn.style.display = 'flex';
    const menuPanel = document.createElement('div');
    menuPanel.className = 'cc-menu-panel';

    // Refresh: wipes this conversation. Only offered when Save Chats is off
    // (when it is on, the past-chats menu already has "New chat").
    const refreshBtn = document.createElement('button');
    refreshBtn.className = 'cc-refresh-btn';
    refreshBtn.id = 'ccRefreshBtn';
    refreshBtn.setAttribute('aria-label', 'Refresh chat');
    refreshBtn.title = 'Refresh chat (clears this conversation)';
    refreshBtn.innerHTML = `<svg viewBox="0 0 24 24" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>`;
    if (!savePastChatsEnabled) refreshBtn.style.display = 'flex';

    headerActions.appendChild(menuBtn);
    headerActions.appendChild(refreshBtn);
    headerActions.appendChild(endChatBtn);
    headerActions.appendChild(closeBtn);
    header.appendChild(headerLeft);
    header.appendChild(headerActions);
    win.appendChild(header);
    win.appendChild(menuPanel);

    // Chat Scroller Compartment
    const chatBox = document.createElement('div');
    chatBox.className = 'cc-chatbox';
    chatBox.id = 'ccChatBox';
    win.appendChild(chatBox);

    // Dynamic Context Native Onboarding Card
    const welcomeCard = document.createElement('div');
    welcomeCard.className = 'cc-welcome-card';
    welcomeCard.innerHTML = `
        <p>Hello! Welcome to our automated support helper. Choose a quick question below or type your inquiry natively.</p>
        <div class="cc-suggested-grid">
            <div class="cc-suggested-chip" data-msg="What services do you offer?">
              <span>
                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display: inline-block; vertical-align: text-bottom; margin-right: 6px;"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .6 2.2 1.5 3.1.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></svg>
                What services do you offer?
              </span> 
              ➔
            </div> 
            ${humanHandoffEnabled ? `
            <div class="cc-suggested-chip" data-msg="Speak to human support">
              <span>
                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display: inline-block; vertical-align: text-bottom; margin-right: 6px;"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                Connect to human agent
              </span> 
              ➔
            </div>` : ''}
        </div>
    `;
    chatBox.appendChild(welcomeCard);

    // Animated Typing Engine Anchor (with Agent Avatar + Name)
    const typingEl = document.createElement('div');
    typingEl.className = 'cc-typing';
    typingEl.id = 'ccTyping';
    typingEl.appendChild(createAgentSenderHeader(false));
    typingEl.setAttribute('role', 'status');
    typingEl.setAttribute('aria-live', 'polite');
    const typingDots = document.createElement('div');
    typingDots.className = `cc-typing-dots cc-anim-${LOADING_ANIM}`;
    typingDots.innerHTML = (
        LOADING_ANIM === 'spinner' ? '<span class="cc-spinner"></span>' :
        LOADING_ANIM === 'pulse'   ? '<span class="cc-pulse-orb"></span>' :
        '<span class="cc-dots"><div class="cc-dot"></div><div class="cc-dot"></div><div class="cc-dot"></div></span>'
    ) + '<span class="cc-typing-caption"></span>';
    typingEl.appendChild(typingDots);
    chatBox.appendChild(typingEl);

    // Caption under/next to the animation (e.g. "Searching the web…" while a tool runs)
    const typingCaptionEl = typingDots.querySelector('.cc-typing-caption');
    function setTypingCaption(text) {
        const next = String(text || '').trim() || ANIM_DEFAULT_CAPTION;
        if (typingCaptionEl.textContent !== next) typingCaptionEl.textContent = next;
        chatBox.scrollTop = chatBox.scrollHeight;
    }
    function showTyping() {
        setTypingCaption('');
        typingEl.classList.add('visible');
        chatBox.scrollTop = chatBox.scrollHeight;
    }
    function hideTyping() { typingEl.classList.remove('visible'); }

    // Interactive Widget Footer Element
    const footer = document.createElement('div');
    footer.className = 'cc-footer';

    const inputWrapper = document.createElement('div');
    inputWrapper.className = 'cc-input-wrapper';

    const inputEl = document.createElement('input');
    inputEl.type = 'text';
    inputEl.className = 'cc-input';
    inputEl.id = 'ccInput';
    inputEl.placeholder = 'Type a message…';
    inputEl.setAttribute('autocomplete', 'off');

    const micBtn = document.createElement('button');
    micBtn.className = 'cc-mic-btn';
    micBtn.id = 'ccMicBtn';
    micBtn.setAttribute('aria-label', 'Voice input');
    micBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v1a7 7 0 0 1-14 0v-1M12 19v3M8 22h8"/></svg>`;

    inputWrapper.appendChild(inputEl);
    inputWrapper.appendChild(micBtn);

    const sendBtn = document.createElement('button');
    sendBtn.className = 'cc-send-btn';
    sendBtn.id = 'ccSendBtn';
    sendBtn.setAttribute('aria-label', 'Send message');
    if (sendButtonStyle === 'pill') {
        sendBtn.textContent = 'Send';
    } else {
        sendBtn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M5 12h14M12 5l7 7-7 7"/></svg>`;
    }

    footer.appendChild(inputWrapper);
    footer.appendChild(sendBtn);
    win.appendChild(footer);

    // White label branding link
    const brandFooter = document.createElement('div');
    brandFooter.className = 'cc-brand-footer';
    brandFooter.innerHTML = 'Powered by <a href="#" target="_blank">MeborAgents</a>';
    win.appendChild(brandFooter);

    document.body.appendChild(win);

    // ── Liquid Glass: refraction filter (Chromium), pointer-following highlight ──
    (function liquidGlass() {
        const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
        if (brands.some(b => /Chromium/i.test(b.brand))) {
            const svgNS = 'http://www.w3.org/2000/svg';
            const svg = document.createElementNS(svgNS, 'svg');
            svg.setAttribute('width', '0'); svg.setAttribute('height', '0');
            svg.setAttribute('aria-hidden', 'true');
            svg.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none;';
            svg.innerHTML = '<defs><filter id="cc-liquid-refract" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">' +
                '<feTurbulence type="fractalNoise" baseFrequency="0.006 0.009" numOctaves="2" seed="7" result="n"/>' +
                '<feGaussianBlur in="n" stdDeviation="2" result="nb"/>' +
                '<feDisplacementMap in="SourceGraphic" in2="nb" scale="26" xChannelSelector="R" yChannelSelector="G"/></filter></defs>';
            document.body.appendChild(svg);
            win.classList.add('cc-lg-refract');
        }
        let raf = 0;
        win.addEventListener('pointermove', (e) => {
            if (raf) return;
            raf = requestAnimationFrame(() => {
                raf = 0;
                const r = win.getBoundingClientRect();
                if (!r.width || !r.height) return;
                win.style.setProperty('--lg-x', Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)).toFixed(1) + '%');
                win.style.setProperty('--lg-y', Math.max(0, Math.min(100, ((e.clientY - r.top) / r.height) * 100)).toFixed(1) + '%');
            });
        }, { passive: true });
    })();

    // ── Style Studio overrides (designConfig.studio) ─────────────────────────
    (function applyStudio() {
        const st = config.designConfig && config.designConfig.studio;
        if (!st || typeof st !== 'object') return;
        const e = st.el || {};
        const dev = innerWidth <= 480 ? 'mobile' : (innerWidth <= 900 ? 'tablet' : 'desktop');
        const dl = (st.delta && st.delta[dev]) || {};
        const ok = v => /^#[0-9a-f]{3,8}$/i.test(v || '');
        const num = v => (v != null && Number.isFinite(+v)) ? Math.max(0, +v) : null;
        const grad = c => `linear-gradient(135deg, ${c} 0%, ${c}dd 100%)`;
        const mv = id => { const d = dl[id]; return d && (d.dx || d.dy) ? [`translate:${Math.round(d.dx)}px ${Math.round(d.dy)}px !important`] : []; };
        const base = (o, bgf) => { const p = []; if (ok(o.bg)) p.push(`background:${bgf ? bgf(o.bg) : o.bg} !important`); if (ok(o.fg)) p.push(`color:${o.fg} !important`); return p; };
        let css = '';
        const rule = (sel, p) => { if (p.length) css += `${sel}{${p.join(';')}}\n`; };

        let o = e.header || {}, p = base(o, grad), r = num(o.r), h = num(o.h);
        if (r !== null) { p.push(`border-radius:${r}px ${r}px 0 0 !important`); if (dev !== 'mobile') rule('#cc-widget-window', [`border-radius:${r}px !important`]); }
        if (h !== null) p.push(`height:${h}px`);
        rule('.cc-header', p.concat(mv('header')));

        o = e.botMsg || {}; p = base(o); r = num(o.r);
        if (r !== null) p.push(`border-radius:${r}px !important`, `border-top-left-radius:${Math.min(r, 4)}px !important`);
        rule('.cc-ai .cc-bubble', p);

        o = e.userMsg || {}; p = base(o); r = num(o.r);
        if (r !== null) p.push(`border-radius:${r}px !important`, `border-bottom-right-radius:${Math.min(r, 4)}px !important`);
        rule('.cc-user .cc-bubble', p);

        o = e.input || {}; p = base(o); r = num(o.r); h = num(o.h);
        if (r !== null) p.push(`border-radius:${r}px !important`);
        if (h !== null) p.push(`height:${h}px !important`);
        rule('.cc-input', p);
        rule('.cc-input-wrapper', mv('input'));

        o = e.send || {}; p = base(o); r = num(o.r); h = num(o.h); const sw = num(o.w);
        if (r !== null) p.push(`border-radius:${r}px !important`);
        if (sw !== null) p.push(`width:${sw}px !important`);
        if (h !== null) p.push(`height:${h}px !important`);
        rule('.cc-send-btn', p.concat(mv('send')));

        o = e.bubble || {}; p = base(o); r = num(o.r); h = num(o.h);
        if (ok(o.bg)) { p.splice(0, p.length); p.push(`background-color:${o.bg} !important`); if (ok(o.fg)) p.push(`color:${o.fg} !important`); }
        if (r !== null) p.push(`border-radius:${r}px !important`);
        if (num(o.w) !== null) p.push(`width:${num(o.w)}px !important`);
        if (h !== null) p.push(`height:${h}px !important`);
        rule('#cc-widget-bubble', p.concat(mv('bubble')));

        if (css) { const s = document.createElement('style'); s.id = 'cc-studio-style'; s.textContent = css; document.head.appendChild(s); }
    })();

    // ── Ultra-Clean Sanitized Markdown Message Parser ─────────────────────────
    try { console.log('[MeborAgents] widget.js loaded: sources-circles v2'); } catch (e) {}
    // Splits a trailing "Sources:" block (bare URL list) off the reply so it can be shown as favicon circles.
    function splitSources(text) {
        const src = String(text || '').replace(/\r\n?/g, '\n');
        const lines = src.split('\n');
        // find the last "Sources" heading line whose remaining lines are only URLs / blanks
        for (let i = lines.length - 1; i >= 0; i--) {
            if (!/^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*(?:sources?|references?)\s*:?\s*(?:\*\*|__)?\s*:?\s*$/i.test(lines[i])) continue;
            const urls = [];
            let ok = true;
            for (let j = i + 1; j < lines.length; j++) {
                const l = lines[j].trim();
                if (!l) continue;
                const raw = (l.match(/\]\((https?:\/\/\S+?)\)\s*$/) || [])[1] || (l.match(/https?:\/\/[^\s<>\]]+/) || [])[0];
                if (!raw || !/^(?:[-*•]|\d+[.)])?\s*(?:\[[^\]]*\]\()?<?https?:\/\//.test(l)) { ok = false; break; }
                let c = raw.replace(/[.,;:!?]+$/, '');
                while (c.endsWith(')') && (c.match(/\)/g) || []).length > (c.match(/\(/g) || []).length) c = c.slice(0, -1);
                if (!urls.includes(c)) urls.push(c);
            }
            if (ok && urls.length) return { body: lines.slice(0, i).join('\n').replace(/\s+$/, ''), urls: urls.slice(0, 8) };
            return { body: src, urls: [] };
        }
        return { body: src, urls: [] };
    }

    function sourcesHtml(urls) {
        if (!urls.length) return '';
        const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        const chips = urls.map(u => {
            let host = '';
            try { host = new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
            const letter = esc((host[0] || '?').toUpperCase());
            const fav = 'https://www.google.com/s2/favicons?sz=64&domain=' + encodeURIComponent(host);
            return `<a class="cc-src" href="${esc(u)}" target="_blank" rel="noopener noreferrer" title="${esc(host)}" aria-label="${esc(host)}">` +
                   `<span class="cc-src-fb">${letter}</span>` +
                   `<img src="${fav}" alt="" loading="lazy" referrerpolicy="no-referrer" onload="this.previousSibling.style.display='none'" onerror="this.remove()">` +
                   `</a>`;
        }).join('');
        return chips ? `<div class="cc-sources"><span class="cc-src-label">Sources</span>${chips}</div>` : '';
    }

    function parseMarkdown(text) {
        const _sp = splitSources(text);
        return parseMarkdownBody(_sp.body) + sourcesHtml(_sp.urls);
    }

    function parseMarkdownBody(text) {
        let t = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
             .replace(/(^|[^*])\*(?!\*)([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
             .replace(/`([^`]+)`/g, '<code>$1</code>')
             .replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)]/g, u => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
        let html = '', list = [], type = null;
        const flush = () => { if (list.length) { html += `<${type}>${list.map(i => `<li>${i}</li>`).join('')}</${type}>`; list = []; type = null; } };
        t.split('\n').forEach(line => {
            const b = line.match(/^\s*[-*•]\s+(.*)/), n = line.match(/^\s*\d+[.)]\s+(.*)/);
            if (b || n) { const want = b ? 'ul' : 'ol'; if (type && type !== want) flush(); type = want; list.push((b || n)[1]); }
            else { flush(); if (line.trim()) html += `<p>${line.trim()}</p>`; }
        });
        flush();
        return html;
    }

    function copyToClipboard(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).catch(() => _fallbackCopy(text));
        } else {
            _fallbackCopy(text);
        }
    }
    function _fallbackCopy(text) {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.focus(); ta.select();
        try { document.execCommand('copy'); } catch (e) {}
        document.body.removeChild(ta);
    }

    // ── Custom confirm dialog ────────────────────────────────────────────────
    function ccConfirm(message) {
        return new Promise(resolve => {
            const overlay = document.createElement('div');
            overlay.className = 'cc-confirm-overlay';
            overlay.innerHTML = `
                <div class="cc-confirm-card">
                    <p>${message.replace(/</g, '&lt;')}</p>
                    <div class="cc-confirm-actions">
                        <button class="cc-confirm-cancel">Cancel</button>
                        <button class="cc-confirm-ok">End Chat</button>
                    </div>
                </div>`;
            document.body.appendChild(overlay);
            overlay.querySelector('.cc-confirm-cancel').onclick = () => { overlay.remove(); resolve(false); };
            overlay.querySelector('.cc-confirm-ok').onclick = () => { overlay.remove(); resolve(true); };
            overlay.addEventListener('click', (e) => { if (e.target === overlay) { overlay.remove(); resolve(false); } });
        });
    }

    const ICONS = {
        copy: `<svg viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`,
        check: `<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>`,
        edit: `<svg viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>`,
        regen: `<svg viewBox="0 0 24 24"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>`,
        flag: `<svg viewBox="0 0 24 24"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"></path><line x1="4" y1="22" x2="4" y2="15"></line></svg>`
    };

    // ── Interactive booking calendar ─────────────────────────────────────────
    // The backend sends { tz, eventName, durationMinutes, fullCalendarUrl, inChat, days:[{date,label,slots:[{time,url,start}]}] }.
    // Steps: 1) month grid  2) times of the chosen day  3) name + email form  4) "You're booked" screen.
    // Booking happens right here via POST /api/calendly/book. If the backend is older (no slot.start) or Calendly
    // refuses the in-chat booking, the time opens Calendly's own booking page instead.
    function buildCalendar(cal, opts) {
        opts = opts || {};
        const API = 'https://comex-backend.vercel.app';
        const mk = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
        const svg = (inner) => `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
        const safeUrl = (u) => (/^https:\/\//i.test(String(u || '')) ? String(u) : null);
        const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

        const days = (cal && Array.isArray(cal.days) ? cal.days : []).filter(d =>
            d && /^\d{4}-\d{2}-\d{2}$/.test(d.date) && Array.isArray(d.slots) && d.slots.some(s => safeUrl(s && s.url)));
        if (!days.length) return null;
        const byDate = {};
        days.forEach(d => { byDate[d.date] = d; });
        const canBookInChat = cal.inChat !== false && !!opts.businessId && days.some(d => d.slots.some(s => s && s.start));

        let todayKey = '';
        try { todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: cal.tz || undefined }).format(new Date()); }
        catch (e) { todayKey = new Date().toISOString().slice(0, 10); }

        const first = days[0].date, last = days[days.length - 1].date;
        const ym = (k) => ({ y: +k.slice(0, 4), m: +k.slice(5, 7) - 1 });
        const minYM = ym(first), maxYM = ym(last);
        let view = { ...minYM };
        const idx = (v) => v.y * 12 + v.m;
        let picked = null;

        const root = mk('div', 'cc-cal');
        root.setAttribute('role', 'group');
        root.setAttribute('aria-label', 'Choose a date and time');

        // header
        const head = mk('div', 'cc-cal-head');
        head.appendChild(mk('div', 'cc-cal-title', cal.eventName ? String(cal.eventName) : 'Select a date & time'));
        const sub = mk('div', 'cc-cal-sub');
        sub.innerHTML = svg('<circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline>');
        sub.appendChild(mk('span', '', cal.durationMinutes ? `${cal.durationMinutes} min · Select a date & time` : 'Choose a day, then a time'));
        head.appendChild(sub);
        root.appendChild(head);

        const ORDER = ['dates', 'times', 'form', 'done'];
        const panes = {};
        const stage = mk('div', 'cc-cal-stage');
        ORDER.forEach(k => { panes[k] = mk('div', 'cc-cal-pane cc-off cc-right'); panes[k].setAttribute('aria-hidden', 'true'); stage.appendChild(panes[k]); });
        root.appendChild(stage);

        const note = mk('div', 'cc-cal-note');
        note.setAttribute('aria-live', 'polite');
        root.appendChild(note);

        // footer
        const foot = mk('div', 'cc-cal-foot');
        const tzEl = mk('div', 'cc-cal-tz');
        tzEl.innerHTML = svg('<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18"></path><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"></path>');
        tzEl.appendChild(mk('span', '', String(cal.tz || '').replace(/_/g, ' ')));
        foot.appendChild(tzEl);
        const full = safeUrl(cal.fullCalendarUrl);
        if (full) {
            const a = mk('a', '', 'Open full calendar');
            a.href = full; a.target = '_blank'; a.rel = 'noopener noreferrer';
            foot.appendChild(a);
        }
        root.appendChild(foot);

        function go(name) {
            const ai = ORDER.indexOf(name);
            ORDER.forEach((k, i) => {
                const p = panes[k];
                p.classList.remove('cc-left', 'cc-right');
                if (i === ai) { p.classList.remove('cc-off'); p.setAttribute('aria-hidden', 'false'); }
                else { p.classList.add('cc-off', i < ai ? 'cc-left' : 'cc-right'); p.setAttribute('aria-hidden', 'true'); }
            });
            note.textContent = '';
            foot.style.display = name === 'done' ? 'none' : '';
        }
        const backBtn = (label, fn) => {
            const b = mk('button', 'cc-cal-back'); b.type = 'button';
            b.innerHTML = svg('<polyline points="15 18 9 12 15 6"></polyline>');
            b.appendChild(document.createTextNode(label));
            b.onclick = fn;
            return b;
        };

        // ── step 1: dates
        function renderDates() {
            const pane = panes.dates;
            pane.innerHTML = '';
            const nav = mk('div', 'cc-cal-nav');
            const prev = mk('button', 'cc-cal-navbtn'); prev.type = 'button'; prev.setAttribute('aria-label', 'Previous month');
            prev.innerHTML = svg('<polyline points="15 18 9 12 15 6"></polyline>');
            const next = mk('button', 'cc-cal-navbtn'); next.type = 'button'; next.setAttribute('aria-label', 'Next month');
            next.innerHTML = svg('<polyline points="9 18 15 12 9 6"></polyline>');
            prev.disabled = idx(view) <= idx(minYM);
            next.disabled = idx(view) >= idx(maxYM);
            prev.onclick = () => { view = { y: view.m === 0 ? view.y - 1 : view.y, m: (view.m + 11) % 12 }; renderDates(); };
            next.onclick = () => { view = { y: view.m === 11 ? view.y + 1 : view.y, m: (view.m + 1) % 12 }; renderDates(); };
            nav.appendChild(prev);
            nav.appendChild(mk('div', 'cc-cal-month', new Date(Date.UTC(view.y, view.m, 1)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })));
            nav.appendChild(next);
            pane.appendChild(nav);

            const grid = mk('div', 'cc-cal-grid');
            ['S', 'M', 'T', 'W', 'T', 'F', 'S'].forEach(d => grid.appendChild(mk('div', 'cc-cal-dow', d)));
            const lead = new Date(Date.UTC(view.y, view.m, 1)).getUTCDay();
            const count = new Date(Date.UTC(view.y, view.m + 1, 0)).getUTCDate();
            for (let i = 0; i < lead; i++) grid.appendChild(mk('div'));
            for (let d = 1; d <= count; d++) {
                const key = `${view.y}-${String(view.m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
                const btn = mk('button', 'cc-cal-day', String(d)); btn.type = 'button';
                if (key === todayKey) btn.classList.add('cc-today');
                if (byDate[key]) {
                    btn.classList.add('cc-avail');
                    btn.setAttribute('aria-label', `${byDate[key].label || key}, ${byDate[key].slots.length} times available`);
                    btn.onclick = () => showTimes(key);
                } else {
                    btn.disabled = true; btn.tabIndex = -1;
                    btn.setAttribute('aria-label', `${key}, unavailable`);
                }
                grid.appendChild(btn);
            }
            pane.appendChild(grid);
        }

        // ── step 2: times
        function showTimes(key) {
            const day = byDate[key];
            const pane = panes.times;
            pane.innerHTML = '';
            pane.appendChild(backBtn('Back', () => go('dates')));
            const title = mk('div', 'cc-cal-daytitle', day.label || key);
            title.appendChild(mk('small', '', `${day.slots.length} time${day.slots.length === 1 ? '' : 's'} available`));
            pane.appendChild(title);

            const list = mk('div', 'cc-cal-slots');
            day.slots.forEach(s => {
                const url = safeUrl(s.url);
                if (!url) return;
                if (canBookInChat && s.start) {
                    const b = mk('button', 'cc-cal-slot', s.time); b.type = 'button';
                    b.onclick = () => { picked = { key, day, slot: s }; showForm(); };
                    list.appendChild(b);
                } else {
                    // Older backend: no exact start time, so hand over to Calendly's page for this slot.
                    const a = mk('a', 'cc-cal-slot', s.time);
                    a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
                    a.addEventListener('click', () => {
                        list.querySelectorAll('.cc-chosen').forEach(n => n.classList.remove('cc-chosen'));
                        a.classList.add('cc-chosen');
                        note.textContent = `Opening Calendly for ${day.label || key} at ${s.time} — finish booking there.`;
                    });
                    list.appendChild(a);
                }
            });
            pane.appendChild(list);
            go('times');
            const firstSlot = list.querySelector('.cc-cal-slot');
            if (firstSlot) setTimeout(() => { try { firstSlot.focus({ preventScroll: true }); } catch (e) {} }, 60);
        }

        // ── step 3: confirm form
        function showForm() {
            const pane = panes.form;
            pane.innerHTML = '';
            const contact = opts.contact || {};
            pane.appendChild(backBtn('Back', () => showTimes(picked.key)));

            const sum = mk('div', 'cc-cal-sum');
            sum.innerHTML = svg('<rect x="3" y="4" width="18" height="18" rx="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line>');
            const sumText = mk('div');
            sumText.appendChild(mk('b', '', `${picked.day.label || picked.key} · ${picked.slot.time}`));
            sumText.appendChild(mk('span', '', `${cal.durationMinutes ? cal.durationMinutes + ' min · ' : ''}${String(cal.tz || '').replace(/_/g, ' ')}`));
            sum.appendChild(sumText);
            pane.appendChild(sum);

            const nameIn = mk('input', 'cc-cal-in'); nameIn.type = 'text'; nameIn.placeholder = 'Full name'; nameIn.autocomplete = 'name'; nameIn.maxLength = 120;
            nameIn.setAttribute('aria-label', 'Full name'); nameIn.value = contact.name || '';
            const emailIn = mk('input', 'cc-cal-in'); emailIn.type = 'email'; emailIn.placeholder = 'Email address'; emailIn.autocomplete = 'email'; emailIn.maxLength = 200;
            emailIn.setAttribute('aria-label', 'Email address'); emailIn.value = contact.email || '';
            const err = mk('div', 'cc-cal-err'); err.setAttribute('role', 'alert');
            const btn = mk('button', 'cc-cal-confirm', 'Confirm booking'); btn.type = 'button';
            pane.appendChild(nameIn); pane.appendChild(emailIn); pane.appendChild(err); pane.appendChild(btn);

            const showErr = (msg, fallbackUrl) => {
                err.textContent = msg;
                const fb = safeUrl(fallbackUrl);
                if (fb) {
                    err.appendChild(document.createTextNode(' '));
                    const a = mk('a', '', 'Finish on Calendly');
                    a.href = fb; a.target = '_blank'; a.rel = 'noopener noreferrer';
                    err.appendChild(a);
                }
            };

            async function submit() {
                const name = nameIn.value.trim(), email = emailIn.value.trim();
                err.textContent = '';
                if (name.length < 2) { showErr('Please enter your full name.'); nameIn.focus(); return; }
                if (!EMAIL_RE.test(email)) { showErr('Please enter a valid email address.'); emailIn.focus(); return; }
                btn.disabled = true; nameIn.disabled = true; emailIn.disabled = true;
                btn.textContent = 'Booking…';
                const unlock = () => { btn.disabled = false; nameIn.disabled = false; emailIn.disabled = false; btn.textContent = 'Confirm booking'; };
                try {
                    const r = await fetch(`${API}/api/calendly/book`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            businessId: opts.businessId, start: picked.slot.start, name, email,
                            timezone: cal.tz || undefined,
                            conversationId: typeof opts.conversationId === 'function' ? opts.conversationId() : undefined
                        })
                    });
                    let d = null;
                    try { d = await r.json(); } catch (e) {}
                    if (r.ok && d && d.success) {
                        contact.name = name; contact.email = email;
                        cal.booked = { day: d.day, time: d.time, tz: d.tz, email: d.email || email, eventName: d.eventName, durationMinutes: d.durationMinutes, rescheduleUrl: d.rescheduleUrl, cancelUrl: d.cancelUrl };
                        showDone(cal.booked);
                        if (typeof opts.onBooked === 'function') { try { opts.onBooked(cal.booked); } catch (e) {} }
                        return;
                    }
                    unlock();
                    if (d && d.code === 'slot_unavailable') {
                        // Someone else took it: drop it from the list and send the visitor back to pick another time.
                        const dd = byDate[picked.key];
                        dd.slots = dd.slots.filter(s => s !== picked.slot);
                        if (!dd.slots.length) { delete byDate[picked.key]; renderDates(); go('dates'); }
                        else showTimes(picked.key);
                        note.textContent = (d.message || 'That time was just taken.') + ' Please choose another.';
                        return;
                    }
                    showErr((d && d.message) || 'We could not complete the booking. Please try again.', d && d.fallbackUrl);
                } catch (e) {
                    unlock();
                    showErr('Connection problem. Please check your internet and try again.');
                }
            }
            btn.onclick = submit;
            [nameIn, emailIn].forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }));
            go('form');
            setTimeout(() => { try { (nameIn.value ? emailIn : nameIn).focus({ preventScroll: true }); } catch (e) {} }, 80);
        }

        // ── step 4: confirmation
        function showDone(b) {
            const pane = panes.done;
            pane.innerHTML = '';
            const wrap = mk('div', 'cc-cal-done');
            const tick = mk('div', 'cc-cal-tick');
            tick.innerHTML = svg('<polyline points="20 6 9 17 4 12"></polyline>');
            wrap.appendChild(tick);
            wrap.appendChild(mk('div', 'cc-cal-done-title', "You're booked!"));
            const lines = mk('div', 'cc-cal-done-lines');
            if (b.eventName) lines.appendChild(mk('b', '', String(b.eventName)));
            lines.appendChild(mk('span', '', `${b.day} · ${b.time}`));
            lines.appendChild(mk('span', 'cc-cal-dim', `${b.durationMinutes ? b.durationMinutes + ' min · ' : ''}${String(b.tz || '').replace(/_/g, ' ')}`));
            wrap.appendChild(lines);
            if (b.email) wrap.appendChild(mk('div', 'cc-cal-done-mail', `A confirmation email is on its way to ${b.email}.`));
            const links = mk('div', 'cc-cal-done-links');
            const rs = safeUrl(b.rescheduleUrl), cn = safeUrl(b.cancelUrl);
            if (rs) { const a = mk('a', '', 'Reschedule'); a.href = rs; a.target = '_blank'; a.rel = 'noopener noreferrer'; links.appendChild(a); }
            if (cn) { const a = mk('a', '', 'Cancel'); a.href = cn; a.target = '_blank'; a.rel = 'noopener noreferrer'; links.appendChild(a); }
            if (links.childNodes.length) wrap.appendChild(links);
            pane.appendChild(wrap);
            go('done');
        }

        renderDates();
        if (cal.booked) showDone(cal.booked); else go('dates');
        return root;
    }

    // Fallback for a backend that has not been updated yet: it answers with a markdown list of Calendly links
    // ("- **Mon, Dec 7:** [4:30 AM](https://calendly.com/…/2026-12-07T09:30:00Z) · …"). Turn that list into calendar data.
    function extractCalendarFromReply(reply) {
        try {
            const text = String(reply || '');
            const head = text.search(/\*{0,2}Available times\s*\(([^)]+)\)/i);
            if (head < 0) return null;
            const tz = (text.slice(head).match(/Available times\s*\(([^)]+)\)/i) || [])[1] || '';
            const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
            const linkRe = /\[([^\]\n]{1,20})\]\((https:\/\/[^)\s]+)\)/g;
            const days = [];
            for (const line of text.slice(head).split('\n')) {
                const m = line.match(/^\s*[-*]\s*\*{0,2}\s*([A-Za-z]{3,9},?\s+[A-Za-z]{3,9}\.?\s+\d{1,2})\s*:\s*\*{0,2}\s*(.+)$/);
                if (!m) continue;
                const label = m[1].replace(/\s+/g, ' ').trim();
                const md = label.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})$/);
                if (!md || MONTHS[md[1].toLowerCase()] === undefined) continue;
                const slots = [];
                let lm, ref = null;
                linkRe.lastIndex = 0;
                while ((lm = linkRe.exec(m[2]))) {
                    slots.push({ time: lm[1].trim(), url: lm[2] });
                    const iso = lm[2].match(/(\d{4})-(\d{2})-(\d{2})T/);
                    if (iso && !ref) ref = Date.UTC(+iso[1], +iso[2] - 1, +iso[3]);
                }
                if (!slots.length || ref === null) continue;
                const mon = MONTHS[md[1].toLowerCase()], dom = +md[2];
                let ts = null;
                for (const y of [new Date(ref).getUTCFullYear() - 1, new Date(ref).getUTCFullYear(), new Date(ref).getUTCFullYear() + 1]) {
                    const t = Date.UTC(y, mon, dom);
                    if (Math.abs(t - ref) <= 2 * 86400000) { ts = t; break; }
                }
                if (ts === null) continue;
                const dt = new Date(ts);
                const date = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
                const prev = days.find(d => d.date === date);
                if (prev) prev.slots.push(...slots); else days.push({ date, label, slots });
            }
            if (!days.length) return null;
            days.sort((a, b) => (a.date < b.date ? -1 : 1));
            const fullM = text.match(/\[Open the full calendar\]\((https:\/\/[^)\s]+)\)/i);
            const intro = text.slice(0, head).replace(/\n{3,}/g, '\n\n').trim();
            return { text: intro || 'Here are the open times. Pick a date and time.', cal: { tz, eventName: '', durationMinutes: 0, fullCalendarUrl: fullM ? fullM[1] : null, days } };
        } catch (e) { return null; }
    }

    // Name/email the visitor typed into a booking form, so a second booking in this session is pre-filled.
    const calContact = {};
    function mountCalendar(cal) {
        return buildCalendar(cal, {
            businessId,
            contact: calContact,
            conversationId: () => conversationId,
            onBooked: (b) => {
                // Let the AI know the booking is done (worded so it does not re-trigger the booking flow).
                chatHistory.push({ role: 'assistant', content: `Confirmed for ${b.day} at ${b.time} (${b.tz}). A confirmation email was sent to ${b.email}.` });
                saveSession();
            }
        });
    }

    function appendMsg(text, isUser, opts) {
        opts = opts || {};

        if (!opts.noSave) {
            const rec = { k: isUser ? 'user' : (opts.isAgent ? 'agent' : 'bot'), text: String(text || '') };
            if (!isUser && opts.cal) rec.cal = opts.cal;
            savedMessages.push(rec);
        }

        const container = document.createElement('div');
        container.className = `cc-bubble-container ${isUser ? 'cc-user' : (opts.isAgent ? 'cc-agent' : 'cc-ai')}`;

        // Render Agent Logo + Name row before every AI/Human agent message
        if (!isUser) {
            container.appendChild(createAgentSenderHeader(!!opts.isAgent));
        }

        const bubbleEl = document.createElement('div');
        bubbleEl.className = 'cc-bubble';

        if (isUser) {
            bubbleEl.textContent = text;
        } else {
            bubbleEl.innerHTML = parseMarkdown(text);
        }

        const metaCfg = isUser ? userMsgCfg : botMsgCfg;
        const metaRow = document.createElement('div');
        metaRow.className = 'cc-meta-row';

        const actionsEl = document.createElement('div');
        actionsEl.className = 'cc-msg-actions';

        if (isUser) {
            if (userMsgCfg.copy) {
                const btn = document.createElement('button');
                btn.className = 'cc-action-btn'; btn.title = 'Copy';
                btn.innerHTML = ICONS.copy;
                btn.onclick = () => {
                    copyToClipboard(text);
                    btn.innerHTML = ICONS.check;
                    setTimeout(() => btn.innerHTML = ICONS.copy, 1200);
                };
                actionsEl.appendChild(btn);
            }
            if (userMsgCfg.editMessage && !opts.isHuman) {
                const btn = document.createElement('button');
                btn.className = 'cc-action-btn'; btn.title = 'Edit message';
                btn.innerHTML = ICONS.edit;
                btn.onclick = () => {
                    inputEl.value = text;
                    inputEl.focus();
                };
                actionsEl.appendChild(btn);
            }
        } else {
            if (botMsgCfg.copy) {
                const btn = document.createElement('button');
                btn.className = 'cc-action-btn'; btn.title = 'Copy';
                btn.innerHTML = ICONS.copy;
                btn.onclick = () => {
                    copyToClipboard(text);
                    btn.innerHTML = ICONS.check;
                    setTimeout(() => btn.innerHTML = ICONS.copy, 1200);
                };
                actionsEl.appendChild(btn);
            }
            if (botMsgCfg.regenerate && !opts.noRegenerate && !opts.isAgent) {
                const btn = document.createElement('button');
                btn.className = 'cc-action-btn'; btn.title = 'Regenerate answer';
                btn.innerHTML = ICONS.regen;
                btn.onclick = () => regenerateAnswer(container, bubbleEl, metaRow);
                actionsEl.appendChild(btn);
            }
            if (botMsgCfg.report && !opts.noReport && !opts.isAgent) {
                const btn = document.createElement('button');
                btn.className = 'cc-action-btn'; btn.title = 'Report this answer';
                btn.innerHTML = ICONS.flag;
                btn.onclick = () => openReportModal(text, btn);
                actionsEl.appendChild(btn);
            }
        }

        if (isUser) metaRow.appendChild(actionsEl);

        if (metaCfg.showTime) {
            const timeEl = document.createElement('div');
            timeEl.className = 'cc-meta';
            const now = new Date();
            timeEl.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            metaRow.appendChild(timeEl);
        }

        if (!isUser) metaRow.appendChild(actionsEl);

        if (isUser) {
            container.appendChild(bubbleEl);
            container.appendChild(metaRow);
        } else {
            const bodyWrap = document.createElement('div');
            bodyWrap.className = 'cc-agent-body';
            bodyWrap.appendChild(bubbleEl);
            if (opts.cal) { const calEl = mountCalendar(opts.cal); if (calEl) bodyWrap.appendChild(calEl); }
            bodyWrap.appendChild(metaRow);
            container.appendChild(bodyWrap);
        }

        chatBox.insertBefore(container, typingEl);
        chatBox.scrollTop = chatBox.scrollHeight;
        return { container, bubbleEl };
    }

    function appendSystemNote(text) {
        const note = document.createElement('div');
        note.className = 'cc-system-note';
        note.textContent = text;
        chatBox.insertBefore(note, typingEl);
        chatBox.scrollTop = chatBox.scrollHeight;
    }

    // ── Past chats: menu, switch, continue ───────────────────────────────────
    const escM = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    function resetChatUI() {
        chatBox.querySelectorAll('.cc-bubble-container, .cc-widget-row, .cc-system-note').forEach(n => n.remove());
    }
    function renderSaved(m) {
        appendMsg(m.text, m.k === 'user', { noSave: true, isAgent: m.k === 'agent', noRegenerate: true, noReport: m.k !== 'bot', cal: m.cal });
    }
    function closeMenu() { menuPanel.classList.remove('open'); }
    function renderMenu() {
        const chats = readChats();
        menuPanel.innerHTML =
            `<button class="cc-menu-new" data-act="new">＋ New chat</button><div class="cc-menu-label">Past chats</div>` +
            (chats.length
                ? chats.map(c => `<div class="cc-menu-chat ${c.id === conversationId ? 'active' : ''}" data-id="${escM(c.id)}">
                    <div class="cc-menu-chat-main">
                        <div class="cc-menu-chat-title">${escM(c.title)}</div>
                        <div class="cc-menu-chat-date">${escM(new Date(c.updatedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }))}</div>
                    </div>
                    <button class="cc-menu-del" data-del="${escM(c.id)}" aria-label="Delete chat">✕</button>
                </div>`).join('')
                : `<div class="cc-menu-empty">No saved chats yet.</div>`);
    }
    function canSwitchChat() {
        if (humanSessionActive) {
            appendSystemNote('End the live conversation before switching chats.');
            closeMenu();
            return false;
        }
        return !isSending;
    }
    function startNewChat() {
        if (!canSwitchChat()) return;
        conversationId = newConvId();
        chatHistory = [];
        savedMessages = [];
        resetChatUI();
        welcomeCard.style.display = '';
        saveSession();
        closeMenu();
    }
    function loadPastChat(id) {
        if (!canSwitchChat()) return;
        const c = readChats().find(x => x.id === id);
        if (!c) return;
        conversationId = c.id;
        chatHistory = (c.history || []).slice();
        savedMessages = (c.messages || []).slice();
        resetChatUI();
        welcomeCard.style.display = 'none';
        savedMessages.forEach(renderSaved);
        saveSession();
        closeMenu();
    }

    menuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (menuPanel.classList.contains('open')) { closeMenu(); return; }
        renderMenu();
        menuPanel.classList.add('open');
    });
    menuPanel.addEventListener('click', (e) => {
        e.stopPropagation();
        const del = e.target.closest('[data-del]');
        if (del) { writeChats(readChats().filter(c => c.id !== del.dataset.del)); renderMenu(); return; }
        if (e.target.closest('[data-act="new"]')) { startNewChat(); return; }
        const row = e.target.closest('.cc-menu-chat');
        if (row) loadPastChat(row.dataset.id);
    });
    win.addEventListener('click', closeMenu);

    // Refresh: clear this conversation completely (Save Chats off). Nothing is kept.
    function refreshChat() {
        if (savePastChatsEnabled || isSending) return;
        if (humanSessionActive) {
            appendSystemNote('End the live conversation before refreshing the chat.');
            return;
        }
        refreshBtn.classList.add('cc-spin');
        setTimeout(() => refreshBtn.classList.remove('cc-spin'), 500);
        conversationId = newConvId();
        chatHistory = [];
        savedMessages = [];
        resetChatUI();
        welcomeCard.style.display = '';
        inputEl.value = '';
        try { sessionStorage.removeItem(SESSION_KEY); } catch (e) {}
        try { localStorage.removeItem(CHATS_KEY); } catch (e) {}
        saveSession();
        chatBox.scrollTop = 0;
        inputEl.focus();
    }
    refreshBtn.addEventListener('click', (e) => { e.stopPropagation(); refreshChat(); });

    // ── Widget Studio cards (designed in the dashboard) ──────────────────────
    const escW = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const colW = (c, d) => /^#[0-9a-f]{3,8}$/i.test(c || '') ? c : d;

    const SVG_PATHS = {
        check:'<circle cx="12" cy="12" r="10"/><path d="m8 12 3 3 5-6"/>',
        user:'<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
        package:'<path d="m21 8-9-5-9 5 9 5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>',
        form:'<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
        chat:'<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
        tag:'<path d="M20 13 13 20a2 2 0 0 1-3 0L3 13V3h10l7 7a2 2 0 0 1 0 3z"/><circle cx="7.5" cy="7.5" r="1"/>',
        book:'<path d="M4 19V5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 2z"/><path d="M8 7h8"/>',
        plug:'<path d="M9 2v6M15 2v6M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v5"/>',
        rocket:'<path d="M5 15c-1 1-2 4-2 6 2 0 5-1 6-2"/><path d="M12 15 9 12c1-5 5-9 12-9 0 7-4 11-9 12z"/><circle cx="15" cy="9" r="1"/>',
        bell:'<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a2 2 0 0 0 3.4 0"/>',
        alert:'<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
        stop:'<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
        clock:'<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
        bolt:'<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
        headset:'<path d="M3 14v-2a9 9 0 0 1 18 0v2"/><rect x="2" y="14" width="4" height="6" rx="1"/><rect x="18" y="14" width="4" height="6" rx="1"/>',
        trend:'<path d="m22 7-8.5 8.5-5-5L2 17"/><path d="M16 7h6v6"/>',
        bag:'<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/>',
        star:'<path d="m12 2 3 6.9 7.5.6-5.7 4.9 1.8 7.3L12 17.8 5.4 21.7l1.8-7.3L1.5 9.5 9 8.9z"/>',
        calendar:'<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
        heart:'<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z"/>',
        gift:'<rect x="3" y="8" width="18" height="4"/><path d="M12 8v13M19 12v9H5v-9"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 0 1 0 5"/>',
        mail:'<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>'
    };
    const iconHtml = v => {
        v = String(v == null ? '' : v);
        if (v.startsWith('svg:') && SVG_PATHS[v.slice(4)])
            return `<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-0.125em">${SVG_PATHS[v.slice(4)]}</svg>`;
        if (/^(data:image\/|https?:\/\/)/i.test(v))
            return `<img src="${v.replace(/"/g, '&quot;')}" alt="" style="width:100%;height:100%;object-fit:contain;border-radius:6px;">`;
        return escW(v);
    };
    function customWidgetHtml(def, ctx) {
        ctx = ctx || {};
        const raw = String((def.config || {}).html || '').replace(/\{\{(\w+)\}\}/g, (m, k) => ctx[k] !== undefined ? escW(ctx[k]) : '');
        const d = '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;font-family:inherit}</style></head><body>' + raw +
            '<script>' +
            'window.sendToChat=function(t){parent.postMessage({ccSend:String(t)},"*")};' +
            'function collectAndSubmit(root,btn){' +
            'var fields={},emptyReq=false;' +
            'var els=(root||document).querySelectorAll("input,select,textarea");' +
            'els.forEach(function(el,idx){' +
            'var t=(el.getAttribute("type")||"text").toLowerCase();' +
            'if(["hidden","submit","button","reset","image"].indexOf(t)!==-1)return;' +
            'var k=el.getAttribute("name")||el.getAttribute("data-key")||el.id||el.getAttribute("placeholder")||("field_"+(idx+1));' +
            'k=String(k).trim().toLowerCase().replace(/[^a-z0-9_]+/g,"_").replace(/^_+|_+$/g,"")||("field_"+(idx+1));' +
            'var v=t==="checkbox"?el.checked:(t==="radio"?(el.checked?el.value:undefined):el.value);' +
            'if(v===undefined)return;' +
            'if(el.hasAttribute("required")&&!String(v).trim())emptyReq=true;' +
            'fields[k]=typeof v==="string"?v.trim():v;' +
            '});' +
            'if(emptyReq){if(btn){var o=btn.textContent;btn.textContent="Please fill required fields";setTimeout(function(){btn.textContent=o;},1500);}return;}' +
            'if(btn){btn.disabled=true;btn.textContent="Saving…";}' +
            'parent.postMessage({ccWidgetSubmit:{fields:fields}},"*");' +
            '}' +
            'document.addEventListener("submit",function(ev){ev.preventDefault();collectAndSubmit(ev.target,ev.target.querySelector("button[type=submit],input[type=submit],button"));});' +
            'document.addEventListener("click",function(ev){' +
            'var b=ev.target.closest("[data-cc-submit],button[type=submit]");' +
            'if(b&&!b.closest("form")){ev.preventDefault();collectAndSubmit(document,b);}' +
            'else if(!b){var anyBtn=ev.target.closest("button");if(anyBtn&&!anyBtn.getAttribute("onclick")&&!anyBtn.closest("form")&&document.querySelectorAll("input,select,textarea").length>0){ev.preventDefault();collectAndSubmit(document,anyBtn);}}' +
            '});' +
            'function h(){parent.postMessage({ccHeight:document.documentElement.scrollHeight},"*")}' +
            'try{new ResizeObserver(h).observe(document.body)}catch(e){}addEventListener("load",h);' +
            '<\/script></body></html>';
        return `<iframe class="cw-custom" sandbox="allow-scripts allow-forms" srcdoc="${d.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" style="width:100%;max-width:340px;height:120px;border:0;background:transparent;display:block;"></iframe>`;
    }
    window.addEventListener('message', e => {
        if (!e.data) return;
        const fr = Array.from(document.querySelectorAll('iframe.cw-custom')).find(f => f.contentWindow === e.source);
        if (!fr) return;
        if (e.data.ccHeight) fr.style.height = Math.min(800, Math.max(40, e.data.ccHeight)) + 'px';
        if (typeof e.data.ccSend === 'string' && fr.__send) fr.__send(e.data.ccSend);
        if (e.data.ccWidgetSubmit && fr.__submit) fr.__submit(e.data.ccWidgetSubmit.fields);
    });

    function widgetToHtml(def, ctx) {
        if ((def.config || {}).mode === 'custom') return customWidgetHtml(def, ctx);
        ctx = ctx || {};
        const c = def.config || {};
        const accent = colW(c.accent, '#5b3df5'), bg = colW(c.bg, '#ffffff'), tx = colW(c.text, '#15121f');
        const r = Math.max(0, Math.min(32, parseInt(c.radius, 10) || 16));
        const t = v => escW(String(v || '').replace(/\{\{(\w+)\}\}/g, (m, k) => ctx[k] !== undefined ? ctx[k] : ''));
        let body = '';
        if (def.category === 'appointment_form') {
            body = (c.fields || []).map(f => `<label style="font-size:.74rem;font-weight:700;display:block;">${escW(f.label)}<input data-key="${escW(f.key)}" type="${['date','time','email','number'].includes(f.type) ? f.type : 'text'}"></label>`).join('') +
                `<button type="button" class="cw-submit" style="width:100%;padding:12px;border:none;border-radius:${Math.min(r, 14)}px;background:${accent};color:#fff;font-weight:800;font-family:inherit;cursor:pointer;">${t(c.button || 'Submit')}</button>`;
        } else if (def.category === 'tracker') {
            const cur = parseInt(ctx.step, 10), steps = c.steps || [];
            body = `<div style="display:flex;justify-content:space-between;margin:10px 0 12px;">${steps.map((s, i) => `<div style="flex:1;text-align:center;font-size:.68rem;font-weight:700;opacity:${i <= cur ? 1 : .45};"><div style="width:14px;height:14px;border-radius:50%;margin:0 auto 5px;background:${i <= cur ? accent : '#d2d3ea'};"></div>${escW(s)}</div>`).join('')}</div>` +
                (c.fields || []).map(f => `<div style="display:flex;justify-content:space-between;font-size:.8rem;padding:3px 0;"><span style="opacity:.65;">${escW(f.label)}</span><strong>${t('{{' + f.key + '}}')}</strong></div>`).join('');
        } else {
            body = (c.fields || []).map(f => `<div style="display:flex;justify-content:space-between;gap:10px;font-size:.82rem;padding:5px 0;border-bottom:1px solid ${accent}22;"><span style="opacity:.65;">${escW(f.label)}</span><strong style="text-align:right;">${t('{{' + f.key + '}}')}</strong></div>`).join('');
            if (c.button) body += `<div style="margin-top:10px;text-align:center;padding:9px;border-radius:10px;background:${accent};color:#fff;font-weight:800;font-size:.8rem;">${t(c.button)}</div>`;
        }
        return `<div class="cw-card" style="width:100%;background:${bg};color:${tx};border-radius:${r}px;border:1px solid ${accent}44;box-shadow:0 10px 26px -10px ${accent}66;overflow:hidden;font-family:inherit;">
            <div style="background:${accent};color:#fff;padding:14px 16px;display:flex;gap:10px;align-items:center;"><span style="font-size:1.4rem;display:inline-flex;width:28px;height:28px;align-items:center;justify-content:center;">${iconHtml(c.icon)}</span><div><div style="font-weight:800;font-size:.95rem;">${t(c.title)}</div><div style="font-size:.76rem;opacity:.9;">${t(c.subtitle)}</div></div></div>
            <div style="padding:14px 16px;">${body}${c.footer ? `<div style="margin-top:10px;font-size:.72rem;opacity:.65;">${t(c.footer)}</div>` : ''}</div></div>`;
    }

    async function submitWidgetToDatabase(def, fields, rowEl) {
        try {
            const r = await fetch('https://comex-backend.vercel.app/api/widget/submit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    businessId,
                    conversationId,
                    widgetId: def.id || null,
                    widgetName: (def.config && def.config.title) || def.name || def.category,
                    category: def.category || 'custom',
                    fields,
                }),
            });
            const data = await r.json();
            const defs = config.uiWidgets || {};
            const bookedDef = (defs.appointment_booked || [])[0];

            if (data.success && data._widget && data._widget.category === 'appointment_booked' && bookedDef) {
                if (rowEl) rowEl.remove();
                appendWidget(bookedDef, data._widget.ctx || fields);
                saveSession();
                return;
            }

            if (rowEl) {
                const accent = colW(def.config && def.config.accent, themeColor);
                rowEl.innerHTML = `<div class="cw-card" style="width:100%;background:#fff;color:#0f172a;border-radius:16px;border:1px solid ${accent}44;padding:16px;box-shadow:0 10px 26px -10px ${accent}44;">
                    <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px;color:${accent};font-weight:800;font-size:.92rem;">
                        ${iconHtml('svg:check')} <span>Submitted &amp; Saved</span>
                    </div>
                    <div style="font-size:.8rem;color:#475569;line-height:1.5;">
                        ${Object.entries(fields).map(([k, v]) => `<div><strong style="color:#0f172a;">${escW(k)}:</strong> ${escW(v)}</div>`).join('')}
                    </div>
                </div>`;
            }
            saveSession();
        } catch (err) {
            if (rowEl) {
                const btn = rowEl.querySelector('.cw-submit');
                if (btn) { btn.disabled = false; btn.textContent = 'Retry Submit'; }
            }
        }
    }

    function appendWidget(def, ctx) {
        const row = document.createElement('div');
        row.className = 'cc-widget-row';
        row.innerHTML = widgetToHtml(def, ctx);
        const _cf = row.querySelector('iframe.cw-custom');
        if (_cf) {
            _cf.__send = t => { inputEl.value = t; sendMessage(); };
            _cf.__submit = fields => submitWidgetToDatabase(def, fields, row);
        }
        const btn = row.querySelector('.cw-submit');
        if (btn) btn.onclick = () => {
            const v = {};
            let missing = false;
            row.querySelectorAll('input[data-key], select[data-key], textarea[data-key]').forEach(i => {
                v[i.dataset.key] = i.value.trim();
                if (!v[i.dataset.key]) missing = true;
            });
            if (missing) {
                btn.textContent = 'Please fill every field';
                setTimeout(() => { btn.textContent = (def.config && def.config.button) || 'Submit'; }, 1600);
                return;
            }
            btn.disabled = true;
            btn.textContent = 'Saving…';
            submitWidgetToDatabase(def, v, row);
        };
        chatBox.insertBefore(row, typingEl);
        chatBox.scrollTop = chatBox.scrollHeight;
    }

    function resolveWidgetMatch(reply, data, userMsg) {
        const defs = config.uiWidgets || {};
        const first = c => (defs[c] || [])[0];
        const pick = (c, id) => (defs[c] || []).find(d => d.id === id) || first(c);
        const w = data && data._widget;

        if (w && w.category && pick(w.category, w.id)) {
            const def = pick(w.category, w.id);
            const ctxMsg = (def.config && def.config.contextMessage) || '';
            return { def, ctx: w.ctx || {}, contextText: ctxMsg || null };
        }

        if (/APPOINTMENT BOOKED/.test(reply) && first('appointment_booked')) {
            const g = re => (reply.match(re) || [])[1] || '';
            const def = first('appointment_booked');
            return {
                def,
                ctx: { date: g(/Date:\s*(.+)/), time: g(/Time:\s*(.+)/), name: g(/Name:\s*(.+)/), contact: g(/Contact:\s*(.+)/) },
                contextText: null,
            };
        }

        if (first('appointment_form') && config.behaviorConfig.allowAppointmentBooking && /\b(book|appointment|schedule|reserve)\b/i.test(userMsg || '')) {
            const def = first('appointment_form');
            const customCtx = def.config && def.config.contextMessage;
            return {
                def,
                ctx: {},
                contextText: customCtx !== undefined && customCtx !== '' ? customCtx : 'Okay, fill the following form for booking:',
            };
        }

        const msgLow = String(userMsg || '').toLowerCase();
        for (const cat of Object.keys(defs)) {
            if (['appointment_booked', 'appointment_form', 'human_joined'].includes(cat)) continue;
            for (const def of (defs[cat] || [])) {
                const kwRaw = (def.config && def.config.triggerKeywords) || '';
                const kws = kwRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
                if (kws.length && kws.some(k => msgLow.includes(k))) {
                    const ctxMsg = (def.config && def.config.contextMessage) || '';
                    return { def, ctx: {}, contextText: ctxMsg || null };
                }
            }
        }

        return null;
    }

    // ── Human handoff: poll for agent replies ────────────────────────────────
    function startHumanPolling() {
        endChatBtn.style.display = 'flex';
        if (humanPollTimer) return;
        humanSessionActive = true;
        statusEl.textContent = 'Waiting for a team member…';
        saveSession();
        humanPollTimer = setInterval(pollHumanMessages, 4000);
        pollHumanMessages();
    }

    function stopHumanPolling(reason) {
        clearHumanFromSession();
        if (humanPollTimer) { clearInterval(humanPollTimer); humanPollTimer = null; }
        statusEl.textContent = 'Replies instantly';
        endChatBtn.style.display = 'none';
        if (reason) appendSystemNote(reason);
    }

    async function pollHumanMessages(isInitialReplay) {
        if (!humanRequestId || humanPollInFlight) return;
        humanPollInFlight = true;
        try {
            const url = `https://comex-backend.vercel.app/api/human/poll?requestId=${encodeURIComponent(humanRequestId)}` +
                        (humanLastPollISO ? `&sinceTs=${encodeURIComponent(humanLastPollISO)}` : '');
            const r = await fetch(url);
            const data = await r.json();
            if (!data.success) return;

            if (data.status === 'active') {
                statusEl.textContent = 'A team member has joined';
                if (!humanRenderedIds.has('__joined_widget') && ((config.uiWidgets || {}).human_joined || []).length) {
                    humanRenderedIds.add('__joined_widget');
                    const agentName = data.agentEmail ? String(data.agentEmail).split('@')[0] : 'A team member';
                    appendWidget(config.uiWidgets.human_joined[0], { agent: agentName });
                }
            } else if (data.status === 'pending') {
                statusEl.textContent = 'Waiting for a team member…';
            }

            (data.messages || []).forEach(m => {
                humanLastPollISO = m.createdAt;
                if (humanRenderedIds.has(m.id)) return;
                humanRenderedIds.add(m.id);

                if (m.sender === 'agent' && !m.isSystem) {
                    appendMsg(m.text, false, { isAgent: true, noRegenerate: true, noReport: true });
                } else if (m.sender === 'agent' && m.isSystem) {
                    appendSystemNote(m.text);
                }
            });
            saveSession();

            if (data.status === 'closed') {
                stopHumanPolling("This conversation was closed — you're chatting with the AI assistant again.");
            }
        } catch (err) {}
        finally {
            humanPollInFlight = false;
        }
    }

    // ── Chat transport: streams tool captions, falls back to plain JSON ──────
    // The backend answers with newline-delimited JSON when asked for stream:true:
    //   {"type":"status","caption":"Searching the web…"} … {"type":"final", …reply payload…}
    // Errors / rate limits (plain JSON) and older backends are handled transparently.
    // The visitor's own time zone, so booking times show in their local time instead of the calendar owner's.
    function customerTimezone() {
        try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; }
    }

    async function requestChat(payload, onStatus) {
        const r = await fetch('https://comex-backend.vercel.app/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...payload, stream: true, calendarWidget: true, timezone: customerTimezone() })
        });
        const ct = r.headers.get('content-type') || '';
        if (!ct.includes('ndjson') || !r.body || !r.body.getReader) {
            let data = null;
            try { data = await r.json(); } catch (e) {}
            return { ok: r.ok && !!data, data };
        }
        const reader = r.body.getReader();
        const decoder = new TextDecoder();
        let buf = '', final = null;
        const handle = (line) => {
            line = line.trim();
            if (!line) return;
            let msg;
            try { msg = JSON.parse(line); } catch (e) { return; }
            if (msg.type === 'status') { if (onStatus) onStatus(msg.caption); }
            else if (msg.type === 'final') { final = msg; }
        };
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
        }
        buf += decoder.decode();
        handle(buf);
        return { ok: !!final && final.success !== false, data: final };
    }

    // ── Regenerate Answer ────────────────────────────────────────────────────
    async function regenerateAnswer(container, bubbleEl, metaRow) {
        let lastUserContent = null;
        for (let i = chatHistory.length - 1; i >= 0; i--) {
            if (chatHistory[i].role === 'user') { lastUserContent = chatHistory[i].content; break; }
        }
        if (!lastUserContent) return;

        bubbleEl.innerHTML = '<p style="opacity:.6;">Regenerating…</p>';

        try {
            const historyForCall = chatHistory.slice(0, -1);
            const res = await requestChat({
                businessId, message: lastUserContent, conversationId,
                history: historyForCall.slice(-10)
            }, (caption) => {
                const p = bubbleEl.querySelector('p');
                if (p && caption) p.textContent = caption;
            });
            const data = res.data || {};
            let reply = data.answer || data.reply || "Sorry, I couldn't process that.";
            if (!data.calendar) { const fx = extractCalendarFromReply(reply); if (fx) { reply = fx.text; data.calendar = fx.cal; } }
            bubbleEl.innerHTML = parseMarkdown(reply);
            const oldCal = container.querySelector('.cc-cal'); if (oldCal) oldCal.remove();
            if (data.calendar) { const calEl = mountCalendar(data.calendar); if (calEl) bubbleEl.insertAdjacentElement('afterend', calEl); }
            if (chatHistory.length && chatHistory[chatHistory.length - 1].role === 'assistant') {
                chatHistory[chatHistory.length - 1].content = reply;
            } else {
                chatHistory.push({ role: 'assistant', content: reply });
            }
            for (let i = savedMessages.length - 1; i >= 0; i--) {
                if (savedMessages[i].k === 'bot') { savedMessages[i].text = reply; if (data.calendar) savedMessages[i].cal = data.calendar; else delete savedMessages[i].cal; break; }
            }
            saveSession();
        } catch (err) {
            bubbleEl.innerHTML = '<p>Could not regenerate. Please try again.</p>';
        }
    }

    // ── Report Modal ────────────────────────────────────────────────────────
    function openReportModal(botMessageText, triggerBtn) {
        const overlay = document.createElement('div');
        overlay.className = 'cc-report-overlay';
        overlay.innerHTML = `
            <div class="cc-report-card">
                <h3>Report this answer</h3>
                <p class="cc-rsub">Help us improve by letting us know what went wrong.</p>
                <div class="cc-rerror" id="ccRErr"></div>
                <div class="cc-rfield">
                    <label>Email *</label>
                    <input type="email" id="ccREmail" placeholder="you@example.com">
                </div>
                <div class="cc-rfield">
                    <label>Mobile Number *</label>
                    <div class="cc-rphone-row">
                        <input type="text" id="ccRCode" placeholder="+1">
                        <input type="text" id="ccRPhone" placeholder="Mobile number">
                    </div>
                </div>
                <div class="cc-rfield">
                    <label>What went wrong? *</label>
                    <textarea id="ccRText" rows="3" placeholder="Describe the issue with this answer..."></textarea>
                </div>
                <div class="cc-rfield">
                    <label>Bot's Answer (auto-filled)</label>
                    <textarea id="ccRBotMsg" rows="3" readonly></textarea>
                </div>
                <div class="cc-rfield">
                    <label>Feedback Rating (optional)</label>
                    <div class="cc-rstars" id="ccRStars">
                        ${[1,2,3,4,5].map(n => `<span class="cc-rstar" data-v="${n}">★</span>`).join('')}
                    </div>
                </div>
                <div class="cc-report-actions">
                    <button class="cc-rcancel" id="ccRCancel">Cancel</button>
                    <button class="cc-rsubmit" id="ccRSubmit">Submit Report</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);
        overlay.querySelector('#ccRBotMsg').value = botMessageText;

        let rating = 0;
        overlay.querySelectorAll('.cc-rstar').forEach(star => {
            star.onclick = () => {
                rating = parseInt(star.getAttribute('data-v'), 10);
                overlay.querySelectorAll('.cc-rstar').forEach(s => {
                    s.classList.toggle('active', parseInt(s.getAttribute('data-v'), 10) <= rating);
                });
            };
        });

        overlay.querySelector('#ccRCancel').onclick = () => overlay.remove();
        overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });

        overlay.querySelector('#ccRSubmit').onclick = async () => {
            const email = overlay.querySelector('#ccREmail').value.trim();
            const code  = overlay.querySelector('#ccRCode').value.trim();
            const phone = overlay.querySelector('#ccRPhone').value.trim();
            const rtext = overlay.querySelector('#ccRText').value.trim();
            const errEl = overlay.querySelector('#ccRErr');

            if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                errEl.textContent = 'Please enter a valid email address.'; errEl.style.display = 'block'; return;
            }
            if (!phone) {
                errEl.textContent = 'Please enter your mobile number.'; errEl.style.display = 'block'; return;
            }
            if (!rtext) {
                errEl.textContent = 'Please describe the issue.'; errEl.style.display = 'block'; return;
            }
            errEl.style.display = 'none';

            const submitBtn = overlay.querySelector('#ccRSubmit');
            submitBtn.disabled = true; submitBtn.textContent = 'Submitting…';

            try {
                const r = await fetch('https://comex-backend.vercel.app/api/report/submit', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        businessId, conversationId,
                        email, countryCode: code, mobileNumber: phone,
                        writtenReport: rtext, botMessage: botMessageText,
                        feedbackRating: rating || null
                    })
                });
                const data = await r.json();
                if (data.success) {
                    overlay.remove();
                    if (triggerBtn) triggerBtn.classList.add('cc-reported');
                } else {
                    errEl.textContent = data.message || 'Could not submit report.'; errEl.style.display = 'block';
                    submitBtn.disabled = false; submitBtn.textContent = 'Submit Report';
                }
            } catch (err) {
                errEl.textContent = 'Connection error. Please try again.'; errEl.style.display = 'block';
                submitBtn.disabled = false; submitBtn.textContent = 'Submit Report';
            }
        };
    }

    // ── Widget Handlers ──────────────────────────────────────────────────────
    function openWidget() {
        win.style.display = 'flex';
        requestAnimationFrame(() => {
            win.classList.remove('cc-closed');
            win.classList.add('cc-open');
            inputEl.focus();
        });
    }

    function closeWidget() {
        closeMenu();
        win.classList.remove('cc-open');
        win.classList.add('cc-closed');
        setTimeout(() => { if (win.classList.contains('cc-closed')) win.style.display = 'none'; }, 300);
    }

    bubble.addEventListener('click', () => {
        if (win.classList.contains('cc-open')) {
            closeWidget();
        } else {
            openWidget();
        }
    });

    closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeWidget();
    });

    endChatBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!humanRequestId) return;
        const ok = await ccConfirm('End this conversation with the human agent? This cannot be undone.');
        if (!ok) return;
        try {
            await fetch('https://comex-backend.vercel.app/api/human/close', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ requestId: humanRequestId, closedBy: 'user' })
            });
        } catch (err) {}
        stopHumanPolling('You ended this conversation.');
    });

    // ── Onboarding Chip Listeners ────────────────────────────────────────────
    win.querySelectorAll('.cc-suggested-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            inputEl.value = chip.getAttribute('data-msg');
            sendMessage();
            welcomeCard.style.display = 'none';
        });
    });

    // ── Core Async Transmission Controller ────────────────────────────────────
    async function sendMessage() {
        const text = inputEl.value.trim();
        if (!text || isSending) return;

        isSending = true;
        sendBtn.disabled = true;
        inputEl.value = '';
        welcomeCard.style.display = 'none';

        appendMsg(text, true);
        chatHistory.push({ role: 'user', content: text });
        chatBox.scrollTop = chatBox.scrollHeight;
        saveSession();

        if (humanSessionActive && humanRequestId) {
            try {
                await fetch('https://comex-backend.vercel.app/api/human/send-message', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ requestId: humanRequestId, sender: 'user', text })
                });
            } catch (err) {}
            isSending = false;
            sendBtn.disabled = false;
            inputEl.focus();
            return;
        }

        showTyping();

        try {
            const res = await requestChat({
                businessId,
                message: text,
                conversationId,
                history: chatHistory.slice(-10)
            }, setTypingCaption);

            hideTyping();

            if (!res.ok || !res.data) {
                appendMsg('Sorry, something went wrong. Please try again.', false, { noRegenerate: true, noReport: true, noSave: true });
                return;
            }

            const data = res.data;

            if (data._humanRequested) {
                const reply = data.answer || data.reply || "I've flagged this for our team — someone will join shortly.";
                appendMsg(reply, false, { noRegenerate: true, noReport: true });
                chatHistory.push({ role: 'assistant', content: reply });
                humanRequestId = data._requestId || humanRequestId;
                humanRenderedIds = new Set();
                humanLastPollISO = null;
                startHumanPolling();
                return;
            }

            let reply = data.answer || data.reply || "Sorry, I couldn't process that.";
            if (!data.calendar) { const fx = extractCalendarFromReply(reply); if (fx) { reply = fx.text; data.calendar = fx.cal; } }
            const matchedWidget = resolveWidgetMatch(reply, data, text);
            if (matchedWidget) {
                if (matchedWidget.contextText) {
                    appendMsg(matchedWidget.contextText, false, { noRegenerate: true, noReport: true });
                }
                appendWidget(matchedWidget.def, matchedWidget.ctx);
            } else {
                appendMsg(reply, false, { cal: data.calendar || null });
            }
            chatHistory.push({ role: 'assistant', content: reply });
            saveSession();

        } catch (err) {
            hideTyping();
            appendMsg('Connection interrupted. Please try again.', false, { noRegenerate: true, noReport: true, noSave: true });
        } finally {
            isSending = false;
            sendBtn.disabled = false;
            inputEl.focus();
        }
    }

    sendBtn.addEventListener('click', sendMessage);
    inputEl.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } });

    // ── Native Speech Webkit Recognition Bridge ──────────────────────────────
    if (voiceEnabled) {
        const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (SR) {
            const recognition = new SR();
            recognition.lang  = 'en-US';
            recognition.interimResults = false;
            let isRecording = false;

            micBtn.addEventListener('click', () => {
                if (isRecording) {
                    recognition.stop();
                } else {
                    micBtn.classList.add('recording');
                    isRecording = true;
                    recognition.start();
                }
            });
            recognition.onresult = e => {
                inputEl.value = e.results[0][0].transcript;
                micBtn.classList.remove('recording');
                isRecording = false;
                sendMessage();
            };
            recognition.onerror = recognition.onend = () => {
                micBtn.classList.remove('recording');
                isRecording = false;
            };
        }
    }

    // Check for a teammate taking over an active web conversation.
    setInterval(async () => {
        if (humanSessionActive || !win.classList.contains('cc-open')) return;
        try {
            const r = await fetch('https://comex-backend.vercel.app/api/helpdesk/web-state', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({businessId,conversationId})});
            const d = await r.json();
            if (d.requestId && !humanSessionActive) { humanRequestId=d.requestId; humanLastPollISO=null; humanRenderedIds=new Set(); startHumanPolling(); }
        } catch (e) {}
    }, 5000);

    // ── Restore this tab's conversation after a refresh ──────────────────────
    if (savedMessages.length) {
        welcomeCard.style.display = 'none';
        savedMessages.forEach(renderSaved);
    }
    if (humanSessionActive && humanRequestId) {
        humanLastPollISO = null;
        startHumanPolling();
        pollHumanMessages(true);
    } else if (humanSessionActive) {
        clearHumanFromSession();
    }
})();
