// App orchestrator: boot, auth, WebSocket, sidebar, modals, admin panel.

import { api, postBytes } from './api.js';
import { makeAvatar } from './avatar.js';
import {
    S, $, h, bus, net, toast, popSound, ringStop, avatarEl, userName, convTitle, convOther,
    fmtListTime, fmtSize, userAvatar, userById, convAvatarSrc, closeControl, svgIcon,
    ask, handle, isolate,
} from './core.js';
import {
    initChat, openConv, closeConv, renderHeader, onMsgNew, onMsgDeleted, onTyping, markRead, reconcileActive,
    sysText, onMsgReaction, onRead, onMsgEdited, onDelReq, primeDelReqs, saveDraft, clearDrafts,
    jumpToMessage, markReadUpTo, sendReply, keepUnsent,
} from './chat.js';
import {
    initCalls, onCallState, onCallRing, onCallDeclined, onCallEnded, onRtc, updateChip, joinCall,
} from './calls.js';
import { t, applyStatic, num, digits } from './i18n.js';
import { ecoOn, setEco } from './eco.js';
import { BACKGROUNDS, chatBg, setChatBg } from './bg.js';
import { initInstall, setApps } from './install.js';
import {
    initNotify, setPushKey, syncPush, enableNotifications, notificationState,
    isDesktopApp, forgetDevice, sendTest, notifyLocal, closeNotifications, setUnread,
    reportActivity, startActivityReporting, openIntents, openActions, offerNotifications,
} from './notify.js';

// A table of literal keys rather than 'app.bg.' + name: the i18n check scans the
// source for string literals, and a key assembled at runtime is invisible to it.
// Same reason THEME_TITLE_KEY below is written out in full.
const BG_LABEL_KEY = {
    plain: 'app.bg.plain', slate: 'app.bg.slate', ocean: 'app.bg.ocean',
    forest: 'app.bg.forest', sand: 'app.bg.sand', dots: 'app.bg.dots',
    grid: 'app.bg.grid', weave: 'app.bg.weave', stripe: 'app.bg.stripe',
};

let ws = null;
let wsBackoff = 1000;
let authed = false;
let booted = false;
let pendingPoll = null;

/* ---------------- views ---------------- */

function show(viewId) {
    for (const id of ['view-auth', 'view-pending', 'view-app']) $(id).hidden = id !== viewId;
}

/* ---------------- boot ---------------- */

async function boot() {
    try {
        const { user } = await api('api/me');
        if (user.status === 'pending') return showPending();
        await enterApp();
    } catch {
        show('view-auth');
    } finally {
        // In the same step that filled the first view, so the browser draws the
        // view and the end of the loading screen as one frame, with no blank
        // between them.
        $('loading').remove();
    }
}

// The version comes from the server (package.json) so the badge can never drift
// from the build that is actually deployed. Year is rendered client-side.
async function initFooter() {
    let version = '';
    let brand = 'ConnectWell';
    try {
        const health = await api('api/health');
        version = health.version || '';
        brand = health.brand || brand;
    } catch { /* unreachable server: still show the copyright */ }
    // One key per shape rather than glued fragments: a translator must be able to
    // move the year and the version around each other. The brand is passed in as
    // a slot so it never enters a dictionary — it belongs to whoever runs this
    // instance and comes from their own config.
    const vars = { version: digits(version), year: new Date().getFullYear(), brand };
    const label = version ? t('app.footer.copyrightVersion', vars) : t('app.footer.copyright', vars);
    for (const el of document.querySelectorAll('.app-foot')) el.textContent = label;
}

/* ---------------- notifications ----------------
   The mechanics — permission, background delivery, who shows what — live in
   notify.js. The browser's own permission is the on/off switch; there is no
   second toggle to disagree with it. */

// The tag of the notification ringing for a conversation's call, and the call
// it rang for, so a late timeout never closes a newer call's ring.
const ringTag = (convId) => 'cw-ring-' + convId;
const ringing = new Map();   // convId -> callId

function stopRingNotice(convId) {
    if (convId == null) return;
    ringing.delete(convId);
    closeNotifications(ringTag(convId));
}

function notifSection() {
    const wrap = h('div', {});
    const paint = () => {
        wrap.textContent = '';
        const line = (key) => wrap.append(h('p', { class: 'field-hint', text: t(key) }));
        const state = notificationState();
        if (state === 'unsupported') return line('app.notif.unsupported');
        if (state === 'denied') return line('app.notif.blocked');
        if (state === 'default') {
            line('app.notif.hint');
            wrap.append(h('button', {
                class: 'btn small', type: 'button', text: t('app.notif.enable'),
                onclick: async () => {
                    if (await enableNotifications() === 'local') toast(t('app.notif.pushFailed'), 6000);
                    paint();
                    offerNotifications();
                },
            }));
            return;
        }
        line('app.notif.enabled');
        // Said plainly, because it decides whether a call can reach you with the
        // app closed — and in a browser without background delivery it cannot.
        line(isDesktopApp() ? 'app.notif.desktop'
            : state === 'on' ? 'app.notif.background' : 'app.notif.foregroundOnly');
        wrap.append(h('button', {
            class: 'btn small ghost', type: 'button', text: t('app.notif.test'),
            onclick: async (e) => {
                const btn = e.currentTarget;
                btn.disabled = true;
                try { await sendTest(); toast(t('app.notif.testSent')); }
                catch (err) { toast(err.message); }
                btn.disabled = false;
            },
        }));
    };
    paint();
    return wrap;
}

// Where a tapped notification leads. Runs once the app is signed in and its
// socket is up (see openIntents): answering a call needs both.
function handleIntent(intent) {
    if (intent.admin) {
        if (S.me?.role === 'admin') adminModal();
        return;
    }
    if (!S.convs.has(intent.conv)) return;
    // Declined from the Windows app's call toast: no window needed for a no.
    if (intent.call && intent.decline) {
        net.send('call:decline', { callId: intent.call });
        return;
    }
    if (intent.call) {
        // Matched by conversation, not by call id: if the caller has hung up and
        // rung again, the call to pick up is the one ringing now.
        const call = S.calls.get(intent.conv);
        if (call && !call.participants.some((p) => p.userId === S.me.id)) {
            if (intent.answer) {
                joinCall(call.callId, call.convId, call.kind);
            } else {
                openConv(intent.conv);
                onCallRing({ callId: call.callId, convId: call.convId, kind: call.kind, from: call.startedBy });
            }
            return;
        }
        // Over by now: the conversation holds the record of it.
        openConv(intent.conv);
        return;
    }
    if (intent.reply) {
        openConv(intent.conv).then(() => {
            if (S.activeConvId === intent.conv) $('composer-input')?.focus();
        });
        return;
    }
    if (intent.msg) { jumpToMessage(intent.conv, intent.msg); return; }
    openConv(intent.conv);
}

// What was done in a Windows message notification: Mark as read, or a reply
// typed into it. Resolves to whether it worked. A reply that was not sent waits
// in the conversation's draft, and the Windows app says so.
async function handleAction({ act, conv, msg, text }) {
    const convId = Number(conv);
    if (!S.convs.has(convId) || (act !== 'read' && act !== 'reply')) return false;
    // Answering is having read it, so both start here, while the notification's
    // message is still the newest one from the others.
    markReadUpTo(convId, msg);
    closeNotifications('cw-conv-' + convId);
    if (act === 'read') return true;
    const content = String(text || '').trim();
    if (!content) return true;
    try {
        await sendReply(convId, content);
        return true;
    } catch {
        keepUnsent(convId, content);
        return false;
    }
}

/* What a notification shows besides its words: the face of the person it is
   about (their photo, or their initials), a group's photo in the corner, and a
   photo that came with a message. The same rules as the server's pushes
   (lib/push.js), so a notification looks the same whoever shows it. */

function noticePerson(id) {
    return { name: userName(id), photo: userAvatar(userById(id)) };
}

const NOTICE_PICTURE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
function noticePicture(m) {
    return m.type === 'image' && !m.purged && NOTICE_PICTURE_MIMES.has(m.mime)
        && m.fileSize > 0 && m.fileSize <= 10 * 1024 * 1024 ? 'api/files/' + m.id : null;
}

const messageLabels = () => ({
    reply: t('chat.reply'), read: t('push.mark_read'),
    hint: t('push.reply_hint'), send: t('ui.composer.send'),
});

/* ---------------- activity ----------------
   The bell: missed calls and reactions to this user's messages, collected in
   one place so nothing that happened while they were away has to be hunted for
   conversation by conversation. Clicking an item leads to the message itself. */

let activityUnseen = 0;

const badgeCount = (n) => (n > 99 ? num(99) + '+' : num(n));

function paintActivityBadge() {
    const b = $('activity-badge');
    if (!b) return;
    b.hidden = activityUnseen === 0;
    b.textContent = badgeCount(activityUnseen);
}

// One line describing what happened, in the viewer's language.
function activityLabel(item) {
    if (item.kind === 'missed_call') {
        return t(item.msgSysKey === 'sys.call_missed_video'
            ? 'activity.missed_video' : 'activity.missed_voice');
    }
    return t('activity.react', { emoji: item.emoji || '' });
}

// What the reaction landed on, so the owner knows which message before jumping.
function activitySnippet(item) {
    if (item.kind !== 'reaction') return '';
    if (item.msgType === 'text') {
        const text = item.msgContent || '';
        return text.length > 80 ? text.slice(0, 80) + '…' : text;
    }
    if (item.msgContent) return item.msgContent;   // a file's caption names it best
    return previewLabel({ type: item.msgType, fileName: item.msgFileName });
}

function activityModal() {
    openModal(async (modal, close) => {
        modal.append(h('h3', { text: t('activity.title') }));
        const list = h('div', { class: 'list' });
        modal.append(list);
        let data;
        try { data = await api('api/activity'); }
        catch (e) { toast(e.message); close(); return; }
        // Closed (backdrop tap) while the list was loading: nothing was shown,
        // so nothing may be acknowledged — or the dots and badge would vanish
        // for items the user never laid eyes on.
        if (!modal.isConnected) return;

        if (!data.items.length) {
            list.append(h('p', { class: 'field-hint', text: t('activity.empty') }));
        }
        for (const item of data.items) {
            const conv = S.convs.get(item.convId);
            const row = h('button', {
                class: 'activity-row' + (item.seenAt ? '' : ' unseen'), type: 'button',
                onclick: () => {
                    close();
                    if (S.convs.has(item.convId)) jumpToMessage(item.convId, item.messageId);
                },
            });
            const actor = S.users.get(item.actorId);
            row.append(avatarEl(userName(item.actorId), { src: userAvatar(actor) }));
            const mid = h('div', { class: 'u-mid' }, [
                h('div', { class: 'u-name', dir: 'auto', text: userName(item.actorId) }),
                h('div', { class: 'a-what', text: activityLabel(item) }),
            ]);
            const snippet = activitySnippet(item);
            if (snippet) mid.append(h('div', { class: 'a-snippet', dir: 'auto', text: snippet }));
            mid.append(h('div', { class: 'a-sub' }, [
                ...(conv?.type === 'group' ? [h('bdi', { text: convTitle(conv) }), t('app.separator')] : []),
                fmtListTime(item.createdAt),
            ]));
            row.append(mid);
            if (!item.seenAt) row.append(h('span', { class: 'a-dot', 'aria-hidden': 'true' }));
            list.append(row);
        }

        // Opening the panel is the acknowledgement: the badge clears, while the
        // dots stay for this viewing so what was new is still visible.
        if (data.unseen > 0) {
            api('api/activity/seen', { method: 'POST' }).catch(() => { /* next open retries */ });
        }
        activityUnseen = 0;
        paintActivityBadge();
    });
}

function onActivityNew(item) {
    activityUnseen++;
    paintActivityBadge();
    // A missed call already rang; only a reaction earns a fresh sound, and only
    // when the owner is not looking at that conversation right now.
    if (item.kind === 'reaction' && (item.convId !== S.activeConvId || document.hidden)) {
        popSound();
    }
    // A missed call takes the place of the ring it ends; a reaction is its own.
    notifyLocal({
        kind: item.kind === 'reaction' ? 'react' : 'call',
        tag: item.kind === 'reaction' ? 'cw-react-' + item.messageId : 'cw-call-' + item.convId,
        title: userName(item.actorId),
        body: activityLabel(item),
        intent: { conv: item.convId, msg: item.kind === 'reaction' ? item.messageId : undefined },
        from: noticePerson(item.actorId),
    });
}

/* ---------------- efficiency mode ---------------- */

function ecoSection() {
    const wrap = h('div', {});
    const paint = () => {
        wrap.textContent = '';
        wrap.append(h('p', { class: 'field-hint', text: t('app.eco.hint') }));
        const seg = h('div', { class: 'seg' });
        for (const [on, key] of [[false, 'app.eco.off'], [true, 'app.eco.on']]) {
            seg.append(h('button', {
                class: 'seg-opt' + (ecoOn() === on ? ' active' : ''), type: 'button', text: t(key),
                onclick: () => { setEco(on); paint(); },
            }));
        }
        wrap.append(seg);
    };
    paint();
    return wrap;
}

/* ---------------- theme ---------------- */

// Cycles system -> light -> dark. The actual resolution lives in js/theme.js so
// the toggle and the pre-paint pass share one implementation.
const THEME_CYCLE = ['system', 'light', 'dark'];
// Keys, not text: resolving these at module scope would freeze the title in the
// language that happened to be active when this file was first evaluated.
const THEME_TITLE_KEY = {
    system: 'app.theme.title.system',
    light: 'app.theme.title.light',
    dark: 'app.theme.title.dark',
};

// Shared so the header toggle and the profile selector never disagree.
function paintThemeBtn() {
    const btn = $('btn-theme');
    if (!btn || !window.cwTheme) return;
    const pref = window.cwTheme.preference();
    btn.dataset.pref = pref;
    btn.title = t(THEME_TITLE_KEY[pref]);
}

function initTheme() {
    const btn = $('btn-theme');
    if (!btn || !window.cwTheme) return;
    paintThemeBtn();
    btn.addEventListener('click', () => {
        const cur = window.cwTheme.preference();
        const next = THEME_CYCLE[(THEME_CYCLE.indexOf(cur) + 1) % THEME_CYCLE.length];
        window.cwTheme.set(next);
        paintThemeBtn();
    });
}

function showPending() {
    show('view-pending');
    clearInterval(pendingPoll);
    pendingPoll = setInterval(async () => {
        try {
            const { user } = await api('api/me');
            if (user.status === 'active') {
                clearInterval(pendingPoll);
                await enterApp();
            }
        } catch (e) {
            if (e.status === 401 || e.status === 403) {
                clearInterval(pendingPoll);
                show('view-auth');
            }
        }
    }, 15_000);
}

async function enterApp() {
    const data = await api('api/bootstrap');
    applyBootstrap(data);
    authed = true;
    show('view-app');
    if (!booted) {
        booted = true;
        initChat();
        initCalls();
        initSidebar();
    }
    renderMe();
    renderConvList();
    connectWs();
    startActivityReporting();
    // Re-registered on every start: cheap, and it repairs a registration the
    // server dropped or a key that changed. The offer waits for the answer, so
    // it is never shown to someone who is already set up.
    syncPush().finally(offerNotifications);
}

function applyBootstrap(data) {
    S.me = data.me;
    S.users = new Map(data.users.map((u) => [u.id, u]));
    S.convs = new Map(data.conversations.map((c) => [c.id, c]));
    S.online = new Set(data.online);
    S.calls = new Map(data.calls.map((c) => [c.convId, c]));
    primeDelReqs(data.deleteRequests);
    activityUnseen = data.activityUnseen || 0;
    paintActivityBadge();
    setPushKey(data.push?.key);
    setApps(data.apps);
    if (S.activeConvId && !S.convs.has(S.activeConvId)) closeConv();
}

async function resync() {
    try {
        const data = await api('api/bootstrap');
        applyBootstrap(data);
        renderMe();
        renderConvList();
        if (S.activeConvId) { renderHeader(); await reconcileActive(); }
        updateChip();
    } catch { /* next reconnect will retry */ }
}

/* ---------------- connection state ----------------
   The socket dropping is the visible symptom of a bad network, and on the
   connections this app is used over it happens often. Saying so plainly beats
   letting messages quietly fail to send. */

function setOnlineState(up) {
    const bar = $('conn-bar');
    if (!bar) return;
    bar.hidden = up;
    if (!up) bar.textContent = t('app.conn.lost');
    // Nothing else to do: the bar is a row in the body's column, so showing it
    // moves the interface down by exactly its own height, whatever that is.
}

/* ---------------- websocket ---------------- */

function wsUrl() {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const base = location.pathname.replace(/\/$/, '');
    return proto + location.host + base + '/ws';
}

function connectWs() {
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    ws = new WebSocket(wsUrl());
    ws.onopen = () => {
        wsBackoff = 1000;
        setOnlineState(true);
        resync(); // catch anything missed while offline
    };
    ws.onmessage = (e) => {
        let msg;
        try { msg = JSON.parse(e.data); } catch { return; }
        const fn = EVENTS[msg.t];
        if (fn) fn(msg.d);
    };
    ws.onclose = (e) => {
        ws = null;
        if (authed) setOnlineState(false);
        // 4001 = account disabled, 4002 = logged out elsewhere in this browser.
        if (e.code === 4001 || e.code === 4002) { location.reload(); return; }
        if (authed) {
            setTimeout(connectWs, wsBackoff);
            wsBackoff = Math.min(wsBackoff * 2, 15_000);
        }
    };
    ws.onerror = () => ws?.close();
}

// Parameter is `type`, not `t`: a parameter named `t` would shadow the imported
// translator inside this function. The wire field is still `t`.
net.send = (type, d) => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: type, d }));
};

const EVENTS = {
    hello(d) {
        S.connId = d.connId;
        S.online = new Set(d.online);
        S.calls = new Map(d.calls.map((c) => [c.convId, c]));
        renderConvList();
        updateChip();
        for (const c of d.calls) onCallState(c);
        // The server holds background notifications for whoever is active, and
        // this connection starts out counted as not.
        reportActivity(true);
        // Signed in, loaded and connected: a tapped notification can be acted on.
        openIntents(handleIntent);
        openActions(handleAction);
    },
    'msg:new'(d) {
        const m = d.message;
        const conv = S.convs.get(m.conversationId);
        if (!conv) { resync(); return; }
        conv.lastMessage = m;
        if (m.senderId !== S.me.id && m.type !== 'system'
            && (m.conversationId !== S.activeConvId || document.hidden)) {
            conv.unread = (conv.unread || 0) + 1;
            popSound();
            // Tagged per conversation so a burst coalesces into one notification.
            notifyLocal({
                kind: 'msg', tag: 'cw-conv-' + conv.id,
                title: conv.type === 'group' ? convTitle(conv) : userName(m.senderId),
                body: previewLine(conv),
                intent: { conv: conv.id },
                from: noticePerson(m.senderId),
                group: conv.type === 'group' ? convAvatarSrc(conv) : null,
                picture: noticePicture(m),
                last: m.id,
                labels: messageLabels(),
            });
        }
        onMsgNew(m);
        renderConvList();
    },
    'msg:deleted'(d) {
        const conv = S.convs.get(d.convId);
        // Provisional only: a conv:updated with the recomputed preview and unread
        // count follows immediately, which is what actually settles the row.
        if (conv?.lastMessage?.id === d.messageId) {
            conv.lastMessage.deleted = true;
            conv.lastMessage.tombstone = !!d.tombstone;
        }
        onMsgDeleted(d.convId, d.messageId, d.tombstone);
        renderConvList();
    },
    'msg:reaction'(d) { onMsgReaction(d.convId, d.messageId, d.reactions); },
    'activity:new'(d) { onActivityNew(d.item); },
    'activity:sync'(d) { activityUnseen = d.unseen; paintActivityBadge(); },
    read(d) {
        onRead(d.convId, d.userId, d.lastReadId);
        // Read on another device, or from a notification there: this device's
        // badge and notification for the conversation are spent as well.
        // Only once it is read to the end: a newer message keeps its notification.
        if (S.me && d.userId === S.me.id) {
            const conv = S.convs.get(d.convId);
            const m = conv && conv.lastMessage;
            if (conv && (!m || d.lastReadId >= m.id || m.senderId === S.me.id)) {
                if (conv.unread) {
                    conv.unread = 0;
                    renderConvList();
                }
                closeNotifications('cw-conv-' + d.convId);
            }
        }
    },
    'msg:delreq'(d) { onDelReq(d.request); },
    'msg:edited'(d) {
        const conv = S.convs.get(d.message.conversationId);
        if (conv?.lastMessage?.id === d.message.id) conv.lastMessage = d.message;
        onMsgEdited(d.message);
        renderConvList();
    },
    'conv:new'(d) {
        S.convs.set(d.conversation.id, d.conversation);
        renderConvList();
        learnMembers(d.conversation);
    },
    'conv:updated'(d) {
        const conv = S.convs.get(d.conversation.id);
        const unread = conv?.unread || 0;
        // Merge read positions forward. This payload was built server-side a
        // moment ago and can land after a newer read event, which would otherwise
        // walk a settled tick backwards.
        const reads = (d.conversation.reads || []).map((r) => {
            const had = conv?.reads?.find((x) => x.userId === r.userId);
            return had ? { ...r, lastReadId: Math.max(had.lastReadId, r.lastReadId) } : r;
        });
        S.convs.set(d.conversation.id, { ...d.conversation, unread, reads });
        learnMembers(d.conversation);
        renderConvList();
        if (S.activeConvId === d.conversation.id) renderHeader();
    },
    'conv:removed'(d) {
        S.convs.delete(d.convId);
        S.msgs.delete(d.convId);
        saveDraft(d.convId, '');   // nothing left to send it to
        if (S.activeConvId === d.convId) closeConv();
        renderConvList();
    },
    presence(d) {
        if (d.online) S.online.add(d.userId);
        else S.online.delete(d.userId);
        renderConvList();
        if (S.activeConvId) renderHeader();
    },
    typing(d) { onTyping(d.convId, d.userId); },
    'user:pending'(d) {
        if (S.me.role === 'admin') {
            S.pendingCount += 1;
            renderAdminBadge();
            toast(t('app.toast.userPending', { name: d.user.displayName }));
            notifyLocal({
                kind: 'admin', tag: 'cw-admin',
                title: t('app.admin.title'),
                body: t('app.toast.userPending', { name: d.user.displayName }),
                intent: { admin: true },
            });
        }
    },
    // Someone was renamed, approved, blocked or deleted: refresh every place
    // their identity is shown. S.me and S.users.get(S.me.id) are separate
    // objects (both built from /bootstrap), so self updates must touch both or
    // lookups through S.users keep returning the stale record.
    'user:updated'(d) {
        if (!d || !d.user) return;
        const u = d.user;
        if (S.me && u.id === S.me.id) { S.me = u; S.users.set(u.id, u); renderMe(); }
        else if (u.status === 'active') S.users.set(u.id, u);
        else S.users.delete(u.id);
        renderConvList();
        if (S.activeConvId) renderHeader();
    },
    'call:state'(d) {
        onCallState(d);
        // Answered on this or another of my devices: the call notification is done.
        if (d.participants.some((p) => p.userId === S.me.id)) stopRingNotice(d.convId);
    },
    'call:ring'(d) {
        onCallRing(d);
        if (d.from === S.me.id) return;
        const conv = S.convs.get(d.convId);
        ringing.set(d.convId, d.callId);
        const byWindows = notifyLocal({
            kind: 'ring', tag: ringTag(d.convId), sticky: true,
            labels: { answer: t('ui.ring.accept'), decline: t('ui.ring.decline') },
            title: userName(d.from),
            body: conv?.type === 'group'
                ? t(d.kind === 'video' ? 'call.ring_sub_video_group' : 'call.ring_sub_voice_group', { title: convTitle(conv) })
                : t(d.kind === 'video' ? 'call.ring_sub_video' : 'call.ring_sub_voice'),
            intent: { conv: d.convId, call: d.callId },
            from: noticePerson(d.from),
            group: conv?.type === 'group' ? convAvatarSrc(conv) : null,
        });
        // The Windows app's call toast is already ringing; two ringtones at once
        // would be noise. The banner in the window stays, just silent.
        if (byWindows) ringStop();
        // A backstop only: the server always ends an unanswered call, and that
        // event closes this. Checked against the call id so a newer call in the
        // same conversation is never silenced by an older one's timer.
        setTimeout(() => { if (ringing.get(d.convId) === d.callId) stopRingNotice(d.convId); }, 90_000);
    },
    'call:declined'(d) {
        onCallDeclined(d);
        // My own decline, from this or another device: nothing left to ring for.
        if (d.userId === S.me.id) {
            for (const [convId, callId] of ringing) if (callId === d.callId) stopRingNotice(convId);
        }
    },
    'call:ended'(d) {
        // Read before onCallEnded forgets the call: the event may not name it.
        const convId = d.convId ?? [...S.calls.values()].find((c) => c.callId === d.callId)?.convId;
        onCallEnded(d);
        stopRingNotice(convId);
    },
    rtc(d) { onRtc(d); },
};

/* ---------------- sidebar ---------------- */

function renderMe() {
    const el = $('sb-me');
    el.textContent = '';
    el.onclick = profileModal;          // the row itself opens the profile
    el.title = t('app.sidebar.meTitle');
    el.append(avatarEl(S.me.displayName, { online: true, src: userAvatar(S.me), zoom: true }));
    el.append(h('div', {}, [
        h('div', {}, [h('bdi', { text: S.me.displayName })]),
        h('div', { class: 'uname' }, [handle(S.me.username)]),
    ]));
    $('btn-admin').hidden = S.me.role !== 'admin';
}

// The bare type label, without the speaker prefix.
function previewLabel(m) {
    switch (m.type) {
        case 'image': return t('app.preview.image');
        case 'video': return t('app.preview.video');
        case 'videomsg': return t('app.preview.videomsg');
        case 'audio': return t('app.preview.audio');
        case 'voice': return t('app.preview.voice');
        default: return t('app.preview.file', { name: m.fileName || t('app.preview.fileFallback') });
    }
}

/* A line that mixes our words with people's, in pieces. Each piece becomes a box
   of its own (.pieces in app.css), because people write in either direction,
   whatever the app's language: in one box the first letter would decide for the
   whole line, and a long message in the other direction would show its end
   instead of its beginning.

   A piece is { text } for our words and typed(text) for somebody's: a message, a
   caption, a name. The dictionary decides the order, so pieces() cuts its text at
   the slots; a slot takes one piece or several. */
const typed = (text) => ({ text: text || '', typed: true });

function pieces(key, slots) {
    return t(key).split(/\{(\w+)\}/).flatMap((s, i) => (i % 2 ? slots[s] : s ? { text: s } : []));
}

function piecesEl(cls, parts) {
    // A space or a direction mark between two slots needs no box.
    return h('div', { class: cls + ' pieces' }, parts.filter((p) => /[^\s\u200e\u200f]/.test(p.text))
        .map((p) => h('span', { dir: p.typed ? 'auto' : null, text: p.text })));
}

// The last message of a conversation, for the list.
function previewPieces(conv) {
    const m = conv.lastMessage;
    // Only a removal that left a marker in the thread is worth naming. Anything
    // else falls through to the conversation's own empty state rather than a
    // blank row, which is what a not-yet-replaced preview would otherwise be.
    if (!m || (m.deleted && !m.tombstone)) {
        return [{ text: conv.type === 'group' ? t('app.preview.groupCreated') : t('app.preview.sayHello') }];
    }
    if (m.deleted) return [{ text: t('app.preview.messageDeleted') }];
    // Same resolution as the bubble, so the sidebar cannot disagree with the
    // thread about what a system event says.
    if (m.type === 'system') return [{ text: sysText(m) }];

    const who = [];
    if (m.senderId === S.me.id) who.push({ text: t('app.preview.prefixYou') });
    else if (conv.type === 'group') {
        who.push({ text: t('app.preview.prefixName', { name: userName(m.senderId).split(' ')[0] }) });
    }
    if (m.type === 'text') return [...who, typed(m.content)];
    // Otherwise the sidebar advertises "📷 Photo" for a thread whose bubble
    // already reads "Removed to free space".
    if (m.purged) return [...who, { text: t('app.preview.fileRemoved') }];
    const label = m.type === 'document' && m.fileName
        ? pieces('app.preview.file', { name: typed(m.fileName) }) : [{ text: previewLabel(m) }];
    // A captioned file reads better as its caption than as "📷 Photo".
    return [...who, ...(m.content
        ? pieces('app.preview.withCaption', { label, caption: typed(m.content) }) : label)];
}

// The same as one text, for a notification. It has no boxes, so people's words
// stand in an isolate behind ours.
function previewLine(conv) {
    const parts = previewPieces(conv);
    return parts.map((p) => (p.typed && parts.length > 1 ? isolate(p.text) : p.text)).join('');
}

export function renderConvList() {
    const list = $('conv-list');
    list.textContent = '';
    const convs = [...S.convs.values()].sort((a, b) =>
        (b.lastMessage?.createdAt || b.createdAt) - (a.lastMessage?.createdAt || a.createdAt));
    for (const conv of convs) {
        const title = convTitle(conv);
        const other = convOther(conv);
        const item = h('button', {
            class: 'conv-item' + (conv.id === S.activeConvId ? ' active' : ''),
            type: 'button',
            onclick: () => { openConv(conv.id); renderConvList(); },
        });
        item.append(avatarEl(title, {
            group: conv.type === 'group',
            online: conv.type === 'direct' ? S.online.has(other) : null,
            src: convAvatarSrc(conv),
        }));
        item.append(h('div', { class: 'conv-mid' }, [
            h('div', { class: 'conv-name', dir: 'auto', text: title }),
            piecesEl('conv-prev', previewPieces(conv)),
        ]));
        const side = h('div', { class: 'conv-side' });
        const ts = conv.lastMessage?.createdAt || conv.createdAt;
        side.append(h('div', { class: 'conv-time', text: fmtListTime(ts) }));
        if (conv.unread > 0) side.append(h('div', { class: 'conv-unread', text: badgeCount(conv.unread) }));
        item.append(side);
        list.append(item);
    }
    // With nothing to list, app.css puts the big logo and the start buttons there.
    $('view-app').classList.toggle('no-chats', !convs.length);
    updateTitle();
}
bus.on('convs-changed', renderConvList);
bus.on('conv-opened', () => renderConvList());
// Reading a conversation retires the notification that announced it.
bus.on('conv-opened', (convId) => closeNotifications('cw-conv-' + convId));

function updateTitle() {
    let total = 0;
    for (const c of S.convs.values()) total += c.unread || 0;
    document.title = (total > 0 ? `(${num(total)}) ` : '') + 'ConnectWell';
    setUnread(total);
}

function renderAdminBadge() {
    const b = $('admin-badge');
    if (S.pendingCount > 0) { b.textContent = num(S.pendingCount); b.hidden = false; }
    else b.hidden = true;
}

/* ---------------- modals ---------------- */

// `build(modal, close, setGuard)`. A modal holding unsaved edits passes a guard,
// asked before ✕, Escape or the backdrop close it; `close` itself always closes
// (after saving, for instance). The guard may take its time (leaveUnsaved does),
// and by then another modal can stand in this one's place.
function openModal(build) {
    const root = $('modal-root');
    root.textContent = '';
    const modal = h('div', { class: 'modal' });
    root.append(modal);
    root.hidden = false;
    // Three ways out, because the backdrop alone is not discoverable and on a
    // phone a tall modal barely leaves any backdrop to tap.
    let detach = () => { };
    let guard = null;
    const close = () => { root.hidden = true; root.textContent = ''; detach(); };
    const tryClose = async () => { if ((!guard || await guard()) && modal.isConnected) close(); };
    detach = closeControl(modal, tryClose, t('app.close'));
    root.onclick = (e) => { if (e.target === root) tryClose(); };
    build(modal, close, (fn) => { guard = fn; });
}

function leaveUnsaved() {
    return ask(t('app.profile.unsaved'), t('app.profile.discard'), { danger: true });
}

const CHECK_SVG = 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z';
const CAMERA_SVG = 'M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4zM9 2 7.17 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2h-3.17L15 2H9zm3 15c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5z';
const TRASH_SVG = 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z';
const PERSON_REMOVE_SVG = 'M14 8c0-2.21-1.79-4-4-4S6 5.79 6 8s1.79 4 4 4 4-1.79 4-4zm3 2v2h6v-2h-6zM2 18v2h16v-2c0-2.66-5.33-4-8-4s-8 1.34-8 4z';
const PERSON_ADD_SVG = 'M14 8c0-2.21-1.79-4-4-4S6 5.79 6 8s1.79 4 4 4 4-1.79 4-4zM19 8v2h-2v2h2v2h2v-2h2v-2h-2V8h-2zM2 18v2h16v-2c0-2.66-5.33-4-8-4s-8 1.34-8 4z';

// An icon-only button. The label is both its tooltip and what a screen reader
// announces, so an icon never replaces a word for anybody who needed the word.
function iconButton(path, label, onclick, cls = '') {
    const b = h('button', {
        class: 'icon-btn' + (cls ? ' ' + cls : ''), type: 'button', title: label, 'aria-label': label, onclick,
    });
    b.append(svgIcon(path));
    return b;
}

// The ✓ beside a modal's ✕ that saves everything changed in it at once. It
// stays visible but disabled while there is nothing to save, so where saving
// happens is never a mystery.
function saveControl(modal, label) {
    modal.classList.add('has-save');
    const btn = iconButton(CHECK_SVG, label, null, 'modal-save');
    btn.disabled = true;
    modal.append(btn);
    return btn;
}

function userRowBtn(u, onclick) {
    const row = h('button', { class: 'user-row', type: 'button', onclick });
    row.append(avatarEl(u.displayName, { online: S.online.has(u.id), src: userAvatar(u) }));
    row.append(h('div', { class: 'u-mid' }, [
        h('div', { class: 'u-name', dir: 'auto', text: u.displayName }),
        h('div', { class: 'u-sub' }, [handle(u.username)]),
    ]));
    return row;
}

// Same shape as the new-chat picker: search, avatars, one tap to add.
function addMemberModal(conv) {
    openModal((modal, close) => {
        modal.append(h('h3', { text: t('app.convInfo.addMemberTitle') }));
        const search = h('input', { type: 'search', placeholder: t('app.newChat.searchPlaceholder') });
        const list = h('div', { class: 'list' });
        modal.append(search, list);
        const render = (users, q) => {
            // Members of this group are filtered out here rather than by the
            // server: the search does not know which conversation it is for.
            const addable = users === null ? null : users.filter((u) => !conv.members.includes(u.id));
            if (searchHint(list, addable, q)) return;
            for (const u of addable) {
                list.append(userRowBtn(u, async () => {
                    try {
                        await api('api/conversations/' + conv.id + '/members', {
                            method: 'POST', body: { userId: u.id },
                        });
                        S.users.set(u.id, u);
                        close();
                    } catch (e) { toast(e.message); }
                }));
            }
        };
        attachUserSearch(search, list, render);
        search.focus();
    });
}

/* Finding somebody to talk to.

   The member list is not browsable: the server only ever hands a client the
   people they already share a conversation with, so these pickers have nothing
   to list until a search is typed. Below the minimum they show a prompt rather
   than an empty box, because "nothing here" and "I have not looked yet" are
   different things and look identical otherwise. */
const SEARCH_MIN = 3;

/* A conversation can arrive naming somebody this client has never been told
   about: a stranger found by search, or one added to a group by another member.
   The roster follows from conversations, so re-reading it is what teaches this
   client the names it now legitimately needs — without ever handing it the
   names it does not. Costs a request only when an unfamiliar id appears. */
async function learnMembers(conv) {
    const unknown = (conv?.members || []).some((id) => id !== S.me.id && !S.users.has(id));
    if (!unknown) return;
    try {
        const { users } = await api('api/users');
        for (const u of users) S.users.set(u.id, u);
        renderConvList();
        if (S.activeConvId) renderHeader();
    } catch { /* the next bootstrap settles it */ }
}

// Debounced because it goes to the server on every keystroke. The token guards
// against an earlier, slower reply landing after a later one and overwriting it.
function attachUserSearch(input, list, render) {
    let timer = null;
    let token = 0;
    const run = async () => {
        const q = input.value.trim();
        const mine = ++token;
        if (q.length < SEARCH_MIN) { render(null, q); return; }
        try {
            const { users } = await api('api/users/search?q=' + encodeURIComponent(q));
            if (mine === token) render(users, q);
        } catch (e) {
            if (mine === token) { render([], q); toast(e.message); }
        }
    };
    input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(run, 250);
    });
    render(null, '');
    return run;
}

// The prompt shown before a search is long enough to run, and the "no matches"
// line after one that found nothing.
function searchHint(list, users, q) {
    list.textContent = '';
    if (users === null) {
        list.append(h('p', { class: 'field-hint', text: t('app.search.hint', { n: SEARCH_MIN }) }));
        return true;
    }
    if (!users.length) {
        list.append(h('p', { class: 'muted', text: t('app.search.none', { q }) }));
        return true;
    }
    return false;
}

function newChatModal() {
    openModal((modal, close) => {
        modal.append(h('h3', { text: t('app.newChat.title') }));
        const search = h('input', { type: 'search', placeholder: t('app.newChat.searchPlaceholder') });
        const list = h('div', { class: 'list' });
        modal.append(search, list);
        const render = (users, q) => {
            if (searchHint(list, users, q)) return;
            for (const u of users) {
                list.append(userRowBtn(u, async () => {
                    try {
                        const { conversation } = await api('api/conversations', {
                            method: 'POST', body: { type: 'direct', userId: u.id },
                        });
                        S.users.set(u.id, u);          // just met, by name
                        S.convs.set(conversation.id, conversation);
                        close();
                        openConv(conversation.id);
                        renderConvList();
                    } catch (e) { toast(e.message); }
                }));
            }
        };
        attachUserSearch(search, list, render);
        search.focus();
    });
}

function newGroupModal() {
    openModal((modal, close) => {
        modal.append(h('h3', { text: t('app.newGroup.title') }));
        const name = h('input', { type: 'text', placeholder: t('app.newGroup.namePlaceholder'), maxlength: '50' });
        const search = h('input', { type: 'search', placeholder: t('app.newChat.searchPlaceholder') });
        const chosen = h('div', { class: 'chosen' });
        const list = h('div', { class: 'list' });
        // Keyed by id and holding the whole user, so somebody stays picked — and
        // still renders — after the search that found them is typed over.
        const picked = new Map();
        modal.append(name, search, chosen, list);

        const paintChosen = () => {
            chosen.textContent = '';
            if (!picked.size) return;
            for (const u of picked.values()) {
                const chip = h('button', {
                    class: 'chip', type: 'button', title: t('chat.reply_cancel'),
                    onclick: () => { picked.delete(u.id); paintChosen(); },
                });
                chip.append(h('bdi', { text: u.displayName }), h('span', { class: 'chip-x', text: '✕' }));
                chosen.append(chip);
            }
        };

        const render = (users, q) => {
            if (searchHint(list, users, q)) return;
            for (const u of users) {
                const row = h('label', { class: 'user-row' });
                const cb = h('input', { type: 'checkbox' });
                cb.checked = picked.has(u.id);
                cb.addEventListener('change', () => {
                    if (cb.checked) picked.set(u.id, u); else picked.delete(u.id);
                    paintChosen();
                });
                row.append(cb, avatarEl(u.displayName, { src: userAvatar(u) }), h('div', { class: 'u-mid' }, [
                    h('div', { class: 'u-name', dir: 'auto', text: u.displayName }),
                    h('div', { class: 'u-sub' }, [handle(u.username)]),
                ]));
                list.append(row);
            }
        };
        attachUserSearch(search, list, render);
        const row = h('div', { class: 'modal-row' });
        row.append(h('div', { class: 'rec-spacer' }));
        row.append(h('button', { class: 'btn small ghost', type: 'button', text: t('app.newGroup.cancel'), onclick: close }));
        row.append(h('button', {
            class: 'btn small', type: 'button', text: t('app.newGroup.create'),
            onclick: async () => {
                try {
                    const { conversation } = await api('api/conversations', {
                        method: 'POST', body: { type: 'group', name: name.value, memberIds: [...picked.keys()] },
                    });
                    for (const u of picked.values()) S.users.set(u.id, u);
                    S.convs.set(conversation.id, conversation);
                    close();
                    openConv(conversation.id);
                    renderConvList();
                } catch (e) { toast(e.message); }
            },
        }));
        modal.append(row);
    });
}

function convInfoModal() {
    const conv = S.convs.get(S.activeConvId);
    if (!conv) return;
    openModal((modal, close, setGuard) => {
        if (conv.type === 'direct') {
            const other = S.users.get(convOther(conv));
            modal.append(h('h3', { text: t('app.convInfo.directTitle') }));
            const row = h('div', { class: 'user-row' });
            row.append(avatarEl(other?.displayName || t('app.convInfo.userFallback'), {
                online: other ? S.online.has(other.id) : false, src: userAvatar(other),
            }));
            row.append(h('div', { class: 'u-mid' }, [
                h('div', { class: 'u-name', dir: 'auto', text: other?.displayName || t('app.convInfo.formerMember') }),
                // The handle and its status suffix are one key: the '@' and the '·'
                // are punctuation a translator owns. The username itself is a slot.
                h('div', {
                    class: 'u-sub',
                    text: other
                        ? t(S.online.has(other.id) ? 'app.convInfo.subOnline' : 'app.convInfo.subOffline', { username: other.username })
                        : '',
                }),
            ]));
            modal.append(row);
            return;
        }

        const mayManage = conv.createdBy === S.me.id || S.me.role === 'admin';
        // Same rule the server enforces: the photo and the name are the group's
        // identity, so they follow the creator-or-admin rule, and save together.
        const saveBtn = mayManage ? saveControl(modal, t('app.profile.save')) : null;
        const title = h('bdi', { text: conv.name });
        modal.append(h('h3', {}, [title]));
        // Anything that leaves this modal for another asks first while there
        // are edits waiting for the ✓.
        let unsaved = () => false;

        if (mayManage) {
            let savedName = conv.name;
            const name = h('input', {
                type: 'text', value: conv.name, maxlength: '50', placeholder: t('app.newGroup.namePlaceholder'),
            });
            const nameDirty = () => name.value.trim() !== savedName;
            let picker = null;
            const dirty = () => nameDirty() || picker.dirty();
            const refresh = () => { saveBtn.disabled = !dirty(); };
            picker = photoPicker({
                src: convAvatarSrc(conv), name: conv.name, group: true,
                notify: (msg) => toast(msg), onChange: refresh,
            });
            // conv:updated arrives over the socket and refreshes S.convs, the list
            // and the header, so nothing outside this modal needs patching here.
            saveBtn.onclick = async () => {
                if (!dirty()) return;
                saveBtn.disabled = true;
                try {
                    if (nameDirty()) {
                        await api('api/conversations/' + conv.id, { method: 'PATCH', body: { name: name.value } });
                        savedName = name.value.trim();
                        name.value = savedName;
                        title.textContent = savedName;
                    }
                    await picker.commit({
                        upload: async (blob) => convAvatarSrc(
                            (await postBytes('api/conversations/' + conv.id + '/avatar', blob)).conversation),
                        remove: async () => { await api('api/conversations/' + conv.id + '/avatar', { method: 'DELETE' }); },
                    });
                    toast(t('app.profile.saved'));
                } catch (e) { toast(e.message); }
                refresh();
            };
            name.addEventListener('input', refresh);
            name.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveBtn.click(); });
            unsaved = dirty;
            setGuard(() => !dirty() || leaveUnsaved());

            // The name beside the photo: the two are the group's identity.
            modal.append(h('div', { class: 'profile-head group-head' }, [picker.el, name]));
        }

        // The count, with the way to add to it at the trailing edge, in the same
        // column as the remove buttons on the rows below.
        const count = h('p', { class: 'muted', text: t('app.convInfo.memberCount', { n: conv.members.length }) });
        modal.append(h('div', { class: 'members-head' }, [
            count,
            iconButton(PERSON_ADD_SVG, t('app.convInfo.addMember'), async () => {
                if (unsaved() && !await leaveUnsaved()) return;
                addMemberModal(conv);
            }),
        ]));
        const list = h('div', { class: 'list' });
        modal.append(list);
        for (const uid of conv.members) {
            const u = uid === S.me.id ? S.me : S.users.get(uid);
            const row = h('div', { class: 'user-row' });
            row.append(avatarEl(u?.displayName || t('app.convInfo.userFallback'), { online: S.online.has(uid), src: userAvatar(u) }));
            // The creator marker wraps the whole name rather than being glued on
            // after it, so the '·' and the word order belong to the translator.
            const who = u?.displayName || t('app.convInfo.formerMember');
            row.append(h('div', { class: 'u-mid' }, [
                piecesEl('u-name', uid === conv.createdBy
                    ? pieces('app.convInfo.creator', { name: typed(who) }) : [typed(who)]),
                h('div', { class: 'u-sub' }, u ? [handle(u.username)] : []),
            ]));
            if (mayManage && uid !== S.me.id) {
                // A bare icon is easier to hit by accident than a labelled button,
                // so it asks first.
                // The modal stays open, so several can go in a row and an edit
                // waiting for the ✓ is not thrown away.
                row.append(iconButton(PERSON_REMOVE_SVG, t('app.convInfo.removeMember'), async () => {
                    if (!await ask(t('app.convInfo.removeConfirm', { name: who }),
                        t('app.convInfo.removeMember'), { danger: true })) return;
                    try {
                        await api('api/conversations/' + conv.id + '/members/' + uid, { method: 'DELETE' });
                        row.remove();
                        count.textContent = t('app.convInfo.memberCount', { n: list.children.length });
                    } catch (e) { toast(e.message); }
                }, 'danger-icon'));
            }
            list.append(row);
        }

        // Leaving keeps its words: it is the one step here that cannot be undone
        // from inside the group.
        const r2 = h('div', { class: 'modal-row' });
        r2.append(h('div', { class: 'rec-spacer' }));
        r2.append(h('button', {
            class: 'btn small danger', type: 'button', text: t('app.convInfo.leaveGroup'),
            onclick: async () => {
                if (!await ask(t('app.convInfo.leaveConfirm'), t('app.convInfo.leaveGroup'), { danger: true })) return;
                try { await api('api/conversations/' + conv.id + '/members/' + S.me.id, { method: 'DELETE' }); close(); }
                catch (e) { toast(e.message); }
            },
        }));
        modal.append(r2);
    });
}

/* ---------------- language ---------------- */

// Without a control before sign-in, a Farsi speaker on an English-configured
// browser cannot reach Farsi at all — and the pending screen, where a new account
// waits for approval, is exactly where they would be stuck.
function initAuthLanguage() {
    for (const card of document.querySelectorAll('.auth-card')) {
        const foot = card.querySelector('.app-foot');
        if (!foot) continue;
        const seg = languageSeg((msg) => toast(msg));
        seg.classList.add('seg-compact');
        card.insertBefore(seg, foot);
    }
}

// Changing language re-reads every string, so the page reloads. Two things must
// not be swallowed: an active call or recording would be destroyed by the reload,
// and in private mode the preference cannot be stored at all — reloading then
// would silently return the user to the language they just left.
function languageIsBusy() {
    const shown = (id) => { const el = $(id); return el && !el.hidden; };
    return shown('call-overlay') || shown('rec-bar') || shown('videomsg-modal');
}

function languageSeg(notify) {
    const seg = h('div', { class: 'seg' });
    const paint = () => {
        const cur = window.cwLang ? window.cwLang.preference() : 'device';
        seg.textContent = '';
        // Each language is labelled in itself: someone looking for Farsi should
        // not have to read English to find it.
        for (const [value, key] of [
            ['device', 'app.lang.device'],
            ['en', 'app.lang.en'],
            ['fa', 'app.lang.fa'],
        ]) {
            seg.append(h('button', {
                class: 'seg-opt' + (cur === value ? ' active' : ''), type: 'button', text: t(key),
                onclick: () => {
                    if (!window.cwLang) return;
                    const stored = window.cwLang.set(value);
                    paint();
                    if (!stored) return notify(t('app.lang.notStored'), true);
                    if (languageIsBusy()) return notify(t('app.lang.laterBusy'));
                    location.reload();
                },
            }));
        }
    };
    paint();
    return seg;
}

/* ---------------- photo picker ---------------- */

// The photo half of the profile and group-info forms. Choosing a photo, or
// removing the one there is, is only a PENDING change until the form's ✓ saves
// it together with everything else — one way to commit, not three.
//
// The preview renders the OUTPUT blob rather than the chosen file, so what you
// see is byte-identical to what gets stored — which is what makes a bad crop or
// a sideways phone photo obvious before it is saved.
function photoPicker({ src, name, group = false, onChange, notify }) {
    let storedSrc = src;
    let previewUrl = null;
    let pending = null;      // a new photo, ready to upload
    let removing = false;    // the stored photo is to go

    const holder = h('div', { class: 'photo-holder' });
    const shown = () => (removing ? null : previewUrl || storedSrc);
    const clearPreview = () => {
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = null;
    };

    const input = h('input', { type: 'file', accept: 'image/*', hidden: 'hidden' });
    const chooseBtn = iconButton(CAMERA_SVG, t('app.photo.choose'), () => input.click(), 'photo-pick');
    const removeBtn = iconButton(TRASH_SVG, t('app.photo.removeTitle'), () => {
        pending = null;
        clearPreview();
        removing = !!storedSrc;
        paint();
        onChange();
    }, 'danger-icon');
    const paint = () => {
        holder.textContent = '';
        holder.append(avatarEl(name, { size: 'big', group, src: shown(), zoom: true }));
        // Nothing to remove once there is no photo.
        removeBtn.hidden = !shown();
    };
    input.addEventListener('change', async () => {
        const file = input.files && input.files[0];
        input.value = '';                       // so the same file can be chosen twice
        if (!file) return;
        try {
            pending = await makeAvatar(file);
            clearPreview();
            previewUrl = URL.createObjectURL(pending);
            removing = false;
            paint();
            onChange();
        } catch (err) { notify(err.message, true); }
    });
    paint();

    return {
        // The photo, with the camera and the bin on its lower corners.
        el: h('div', { class: 'photo-wrap' }, [
            holder,
            h('div', { class: 'photo-actions' }, [input, chooseBtn, removeBtn]),
        ]),
        dirty: () => !!pending || removing,
        // Applies the pending change: `upload(blob)` resolves to the new src.
        async commit({ upload, remove }) {
            if (pending) storedSrc = await upload(pending);
            else if (removing) { await remove(); storedSrc = null; }
            pending = null;
            removing = false;
            clearPreview();
            paint();
        },
    };
}

/* ---------------- profile ---------------- */

function profileModal() {
    openModal((modal, close, setGuard) => {
        const saveBtn = saveControl(modal, t('app.profile.save'));
        modal.append(h('h3', { text: t('app.profile.title') }));

        // Two notes, each beside what it reports on: one under the name for the
        // saved photo and name, one further down for the device settings and the
        // password — a modal this long would scroll a single one out of sight.
        const noteEl = () => h('p', { class: 'form-note', hidden: 'hidden' });
        const sayIn = (el) => (text, bad = false) => {
            el.textContent = text;
            el.className = 'form-note' + (bad ? ' bad' : ' ok');
            el.hidden = false;
        };
        const idNote = noteEl();
        const sayId = sayIn(idNote);
        const note = noteEl();
        const say = sayIn(note);

        // Both S.me and the S.users copy are refreshed: they are separate objects,
        // and lookups elsewhere go through S.users.
        const applyMe = (user) => {
            S.me = user;
            S.users.set(user.id, user);
            renderMe();
            renderConvList();
            renderHeader();
            return userAvatar(user);
        };
        // The photo, the display name and the password are this account's, on
        // every device, so they wait for the ✓. Everything between them is a
        // preference of this device and applies the moment it is chosen.
        const nameInput = h('input', { type: 'text', value: S.me.displayName, maxlength: '50' });
        const nameDirty = () => nameInput.value.trim() !== S.me.displayName;
        const curPw = h('input', { type: 'password', placeholder: t('app.profile.currentPassword'), autocomplete: 'current-password' });
        const newPw = h('input', { type: 'password', placeholder: t('app.profile.newPassword'), autocomplete: 'new-password' });
        // Only the new password counts as a change: a password manager may fill
        // the current one in by itself, which must not light up the ✓.
        const pwDirty = () => newPw.value !== '';
        let picker = null;
        const dirty = () => nameDirty() || picker.dirty() || pwDirty();
        const refresh = () => { saveBtn.disabled = !dirty(); };
        picker = photoPicker({
            src: userAvatar(S.me), name: S.me.displayName, notify: sayId, onChange: refresh,
        });
        const headName = h('div', { class: 'u-name', dir: 'auto', text: S.me.displayName });

        // Each half reports beside itself, and a wrong current password does
        // not hold back a new name, nor the other way round.
        saveBtn.onclick = async () => {
            if (!dirty()) return;
            saveBtn.disabled = true;
            if (nameDirty() || picker.dirty()) {
                try {
                    if (nameDirty()) {
                        applyMe((await api('api/me', { method: 'PATCH', body: { displayName: nameInput.value } })).user);
                    }
                    await picker.commit({
                        upload: async (blob) => applyMe((await postBytes('api/me/avatar', blob)).user),
                        remove: async () => { applyMe((await api('api/me/avatar', { method: 'DELETE' })).user); },
                    });
                    nameInput.value = S.me.displayName;
                    headName.textContent = S.me.displayName;
                    sayId(t('app.profile.saved'));
                } catch (err) { sayId(err.message, true); }
            }
            if (pwDirty()) {
                try {
                    await api('api/me/password', {
                        method: 'POST',
                        body: { currentPassword: curPw.value, newPassword: newPw.value },
                    });
                    curPw.value = '';
                    newPw.value = '';
                    say(t('app.profile.passwordUpdated'));
                } catch (err) { say(err.message, true); }
            }
            refresh();
        };
        for (const input of [nameInput, curPw, newPw]) {
            input.addEventListener('input', refresh);
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveBtn.click(); });
        }
        setGuard(() => !dirty() || leaveUnsaved());

        modal.append(h('div', { class: 'profile-head' }, [
            picker.el,
            h('div', {}, [headName, h('div', { class: 'u-sub' }, [handle(S.me.username)])]),
        ]));

        /* display name */
        modal.append(h('label', { class: 'field-label', text: t('app.profile.displayName') }));
        modal.append(nameInput, idNote);

        /* theme */
        modal.append(h('label', { class: 'field-label', text: t('app.profile.theme') }));
        const seg = h('div', { class: 'seg' });
        const paintSeg = () => {
            const cur = window.cwTheme ? window.cwTheme.preference() : 'system';
            seg.textContent = '';
            // Keys, resolved here rather than in the literal, so the labels follow
            // the language instead of whatever was active at first paint.
            for (const [value, key] of [
                ['system', 'app.profile.themeDevice'],
                ['light', 'app.profile.themeLight'],
                ['dark', 'app.profile.themeDark'],
            ]) {
                seg.append(h('button', {
                    class: 'seg-opt' + (cur === value ? ' active' : ''), type: 'button', text: t(key),
                    onclick: () => { window.cwTheme?.set(value); paintThemeBtn(); paintSeg(); },
                }));
            }
        };
        paintSeg();
        modal.append(seg);

        /* conversation backdrop */
        modal.append(h('label', { class: 'field-label', text: t('app.profile.background') }));
        const bgGrid = h('div', { class: 'bg-grid' });
        const paintBg = () => {
            bgGrid.textContent = '';
            for (const name of BACKGROUNDS) {
                // Each swatch paints itself with the very rule it selects, so the
                // preview cannot drift from the result.
                bgGrid.append(h('button', {
                    class: 'swatch' + (chatBg() === name ? ' active' : ''),
                    type: 'button', dataset: { bg: name },
                    title: t(BG_LABEL_KEY[name]), 'aria-label': t(BG_LABEL_KEY[name]),
                    onclick: () => { setChatBg(name); paintBg(); },
                }));
            }
        };
        paintBg();
        modal.append(bgGrid);

        /* language */
        modal.append(h('label', { class: 'field-label', text: t('app.profile.language') }));
        modal.append(languageSeg(say));

        /* notifications */
        modal.append(h('label', { class: 'field-label', text: t('app.eco.label') }));
        modal.append(ecoSection());

        modal.append(h('label', { class: 'field-label', text: t('app.notif.label') }));
        modal.append(notifSection());

        /* password — saved by the same ✓ */
        modal.append(h('label', { class: 'field-label', text: t('app.profile.changePassword') }));
        modal.append(curPw, newPw, note);

        /* storage — permanent copy, since the composer strip is dismissible */
        modal.append(h('label', { class: 'field-label', text: t('app.profile.storage') }));
        modal.append(h('p', { class: 'field-hint', text: t('app.profile.storageHint') }));
    });
}

/* ---------------- admin ---------------- */

// The tab captions used to be derived from the status identifier by capitalising
// it. Keys only here — resolved inside render(), never at module scope.
const ADMIN_TAB_KEY = {
    pending: 'app.admin.tab.pending',
    active: 'app.admin.tab.active',
    blocked: 'app.admin.tab.blocked',
};

// Setting somebody else's password. It is shown once, here, because the server
// stores only a hash and nobody can look it up afterwards — so the admin has to
// be able to read it off the screen to pass it on.
function setPasswordModal(user) {
    openModal((modal, close) => {
        modal.append(h('h3', { text: t('app.admin.setPasswordTitle', { name: user.displayName }) }));
        modal.append(h('p', { class: 'field-hint', text: t('app.admin.setPasswordHint') }));
        const input = h('input', {
            type: 'text', autocomplete: 'off', spellcheck: 'false',
            placeholder: t('app.admin.newPassword'),
        });
        modal.append(input);
        const row = h('div', { class: 'modal-row' });
        row.append(h('div', { class: 'rec-spacer' }));
        row.append(h('button', {
            class: 'btn small ghost', type: 'button', text: t('app.admin.suggest'),
            // Readable rather than maximally random: it is going to be typed in
            // by hand, or read down a phone line, before it is changed again.
            onclick: () => {
                const words = 'amber-brisk-cedar-delta-ember-flint-grove-larch-maple-onyx-quartz-slate'.split('-');
                const pick = () => words[Math.floor(Math.random() * words.length)];
                input.value = `${pick()}-${pick()}-${Math.floor(Math.random() * 900 + 100)}`;
                input.focus();
                input.select();
            },
        }));
        row.append(h('button', {
            class: 'btn small', type: 'button', text: t('app.admin.setPasswordSave'),
            onclick: async () => {
                const password = input.value;
                if (!password || password.length < 8) return toast(t('app.admin.passwordTooShort'));
                try {
                    await api(`api/admin/users/${user.id}/password`, {
                        method: 'POST', body: { password },
                    });
                    // Named in the toast because the admin still has to relay it,
                    // and the modal is about to close.
                    toast(t('app.admin.passwordSet', { name: user.displayName }), 8000);
                    close();
                } catch (e) { toast(e.message); }
            },
        }));
        modal.append(row);
        input.focus();
    });
}

// The instance at a glance: what it is using, what is left, and how much is
// going on inside it. Read-only — the one control is the retention sweep, which
// already refuses to delete anything unless PURGE_ENABLED is set.
function renderServer(list, stats) {
    if (!stats) {
        list.append(h('p', { class: 'muted', text: t('app.admin.loading') }));
        return;
    }
    const { server, storage, people, activity, retention } = stats;

    const section = (title, rows) => {
        list.append(h('div', { class: 'stat-head', text: title }));
        const box = h('div', { class: 'stat-grid' });
        for (const [label, value, tone] of rows) {
            if (value === null || value === undefined) continue;
            box.append(h('div', { class: 'stat-k', text: label }));
            box.append(h('div', {
                class: 'stat-v' + (tone ? ' ' + tone : ''), text: typeof value === 'number' ? num(value) : value,
            }));
        }
        list.append(box);
    };

    // Disk is the headline: it is the thing that actually runs out.
    const disk = storage.disk;
    const sizeFiles = ({ bytes, files }) => t('app.admin.sizeFiles', { n: files, size: fmtSize(bytes) });
    section(t('app.admin.statStorage'), [
        [t('app.admin.statTotal'), fmtSize(storage.totalBytes)],
        [t('app.admin.statUploads'), sizeFiles(storage.uploads)],
        [t('app.admin.statAvatars'), sizeFiles(storage.avatars)],
        [t('app.admin.statDatabase'), fmtSize(storage.database.bytes)],
        disk ? [t('app.admin.statDiskFree'), `${fmtSize(disk.free)} / ${fmtSize(disk.total)}`,
            disk.free < disk.total * 0.1 ? 'warn' : ''] : null,
    ].filter(Boolean));

    section(t('app.admin.statPeople'), [
        [t('app.admin.statActive'), people.active],
        [t('app.admin.statAdmins'), people.admins],
        [t('app.admin.statPending'), people.pending, people.pending ? 'warn' : ''],
        [t('app.admin.statBlocked'), people.blocked],
        [t('app.admin.statOnline'), people.onlineNow],
    ]);

    section(t('app.admin.statActivity'), [
        [t('app.admin.statConversations'), `${num(activity.direct)} + ${num(activity.groups)}`],
        [t('app.admin.statMessages'), activity.messages],
        [t('app.admin.statToday'), activity.messagesDay],
        [t('app.admin.statWeek'), activity.messagesWeek],
        [t('app.admin.statFiles'), activity.files],
        [t('app.admin.statCalls'), t('app.admin.callsMissed', { n: activity.calls, missed: activity.missedCalls })],
    ]);

    section(t('app.admin.statServer'), [
        [t('app.admin.statVersion'), digits(server.version)],
        [t('app.admin.statUptime'), fmtUptime(server.uptimeSec)],
        [t('app.admin.statMemory'), fmtSize(server.memoryBytes)],
        [t('app.admin.statNode'), server.node],
    ]);

    // Whether anything is actually being deleted is the line that matters most,
    // so it is stated rather than left to be inferred from the numbers above.
    section(t('app.admin.statRetention'), [
        [t('app.admin.statPurge'),
            t(retention.purgeEnabled ? 'app.admin.purgeOn' : 'app.admin.purgeOff'),
            retention.purgeEnabled ? 'warn' : ''],
        [t('app.admin.statAge'), retention.retentionDays
            ? t('app.admin.days', { n: retention.retentionDays }) : t('app.admin.purgeOff')],
        [t('app.admin.statThresholds'), `${fmtSize(retention.lowBytes)} / ${fmtSize(retention.highBytes)}`],
    ]);

    const row = h('div', { class: 'modal-row' });
    row.append(h('div', { class: 'rec-spacer' }));
    row.append(h('button', {
        class: 'btn small ghost', type: 'button', text: t('app.admin.sweep'),
        onclick: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            try {
                const r = await api('api/admin/storage/sweep', { method: 'POST' });
                // A dry run reports what it WOULD remove; a real one what it did.
                // Saying "removed 12" after a dry run would be a lie about data.
                toast(r.mode === 'purge'
                    ? t('app.admin.sweepDone', { n: r.purged, size: fmtSize(r.freed) })
                    : t('app.admin.sweepDry', { n: r.selected }), 8000);
            } catch (err) { toast(err.message); }
            btn.disabled = false;
        },
    }));
    list.append(row);
}

// Whole units only: an admin glancing at uptime wants "3 days", not a duration
// to the second.
function fmtUptime(sec) {
    if (sec < 60) return t('app.admin.seconds', { n: sec });
    if (sec < 3600) return t('app.admin.minutes', { n: Math.floor(sec / 60) });
    if (sec < 86400) return t('app.admin.hours', { n: Math.floor(sec / 3600) });
    return t('app.admin.days', { n: Math.floor(sec / 86400) });
}

async function adminModal() {
    S.pendingCount = 0;
    renderAdminBadge();
    let users;
    try { users = (await api('api/admin/users')).users; }
    catch (e) { toast(e.message); return; }

    openModal((modal, close) => {
        modal.append(h('h3', { text: t('app.admin.title') }));
        const tabs = h('div', { class: 'admin-tabs' });
        const list = h('div', { class: 'list' });
        modal.append(tabs, list);
        let tab = 'pending';
        let stats = null;

        const refresh = async () => {
            try { users = (await api('api/admin/users')).users; render(); }
            catch (e) { toast(e.message); }
        };

        const act = (path) => async () => {
            try { await api(path.url, { method: path.method || 'POST' }); await refresh(); }
            catch (e) { toast(e.message); }
        };

        const render = () => {
            tabs.textContent = '';
            const counts = { pending: 0, active: 0, blocked: 0 };
            for (const u of users) if (counts[u.status] !== undefined) counts[u.status]++;
            // `status`, not `t`: the loop variable this used to have shadowed the
            // imported translator for the whole body. The status values themselves
            // stay untranslated — they are the server's identifiers.
            for (const status of ['pending', 'active', 'blocked', 'server']) {
                if (status === 'server') {
                    tabs.append(h('button', {
                        class: 'admin-tab' + (tab === 'server' ? ' active' : ''), type: 'button',
                        text: t('app.admin.tab.server'),
                        onclick: async () => {
                            tab = 'server';
                            render();
                            try { stats = await api('api/admin/stats'); }
                            catch (e) { toast(e.message); }
                            if (tab === 'server') render();
                        },
                    }));
                    continue;
                }
                const label = t(ADMIN_TAB_KEY[status]);
                tabs.append(h('button', {
                    class: 'admin-tab' + (tab === status ? ' active' : ''), type: 'button',
                    text: counts[status] ? t('app.admin.tabCount', { label, n: counts[status] }) : label,
                    onclick: () => { tab = status; render(); },
                }));
            }
            list.textContent = '';
            if (tab === 'server') { renderServer(list, stats); return; }
            const rows = users.filter((u) => u.status === tab);
            if (rows.length === 0) list.append(h('p', { class: 'muted', text: t('app.admin.empty') }));
            for (const u of rows) {
                const row = h('div', { class: 'user-row' });
                // The admin list is fetched separately, so this row object -- not
                // S.users -- is the only source for pending/blocked accounts.
                row.append(avatarEl(u.displayName, { src: userAvatar(u) }));
                row.append(h('div', { class: 'u-mid' }, [
                    // One key wrapping the name rather than a glued ' · admin'.
                    piecesEl('u-name', u.role === 'admin'
                        ? pieces('app.admin.roleAdmin', { name: typed(u.displayName) }) : [typed(u.displayName)]),
                    h('div', { class: 'u-sub' }, [handle(u.username)]),
                ]));
                const actions = h('div', { class: 'u-actions' });
                // Role and password act on a person rather than on their approval
                // state, so they sit outside the status branches below. Never on
                // your own row: the server refuses both, and offering a control
                // that always fails is worse than not offering it.
                if (u.status === 'active' && u.id !== S.me.id) {
                    actions.append(h('button', {
                        class: 'btn small ghost', type: 'button',
                        text: t(u.role === 'admin' ? 'app.admin.demote' : 'app.admin.promote'),
                        onclick: async () => {
                            const nextRole = u.role === 'admin' ? 'member' : 'admin';
                            const up = nextRole === 'admin';
                            if (!await ask(
                                t(up ? 'app.admin.promoteConfirm' : 'app.admin.demoteConfirm', { name: u.displayName }),
                                t(up ? 'app.admin.promote' : 'app.admin.demote'))) return;
                            try {
                                await api(`api/admin/users/${u.id}/role`, {
                                    method: 'POST', body: { role: nextRole },
                                });
                                await refresh();
                            } catch (e) { toast(e.message); }
                        },
                    }));
                }
                // Only for members: the server refuses to rewrite another admin's
                // credential, so demoting them first is the honest route.
                if (u.role !== 'admin' && u.status !== 'deleted' && u.id !== S.me.id) {
                    actions.append(h('button', {
                        class: 'btn small ghost', type: 'button', text: t('app.admin.setPassword'),
                        onclick: () => setPasswordModal(u),
                    }));
                }
                if (u.role !== 'admin') {
                    if (u.status === 'pending') {
                        actions.append(h('button', { class: 'btn small', type: 'button', text: t('app.admin.approve'), onclick: act({ url: `api/admin/users/${u.id}/approve` }) }));
                        actions.append(h('button', { class: 'btn small ghost', type: 'button', text: t('app.admin.block'), onclick: act({ url: `api/admin/users/${u.id}/block` }) }));
                    } else if (u.status === 'active') {
                        actions.append(h('button', { class: 'btn small ghost', type: 'button', text: t('app.admin.block'), onclick: act({ url: `api/admin/users/${u.id}/block` }) }));
                        actions.append(h('button', {
                            class: 'btn small danger', type: 'button', text: t('app.admin.delete'),
                            // Removing somebody who is using the account is not the
                            // same as tidying away one already blocked, so it says
                            // what it will actually do before doing it.
                            onclick: async () => {
                                if (!await ask(t('app.admin.deleteConfirm', { name: u.displayName }),
                                    t('app.admin.delete'), { danger: true })) return;
                                try {
                                    await api(`api/admin/users/${u.id}`, { method: 'DELETE' });
                                    await refresh();
                                } catch (e) { toast(e.message); }
                            },
                        }));
                    } else if (u.status === 'blocked') {
                        actions.append(h('button', { class: 'btn small', type: 'button', text: t('app.admin.unblock'), onclick: act({ url: `api/admin/users/${u.id}/unblock` }) }));
                        actions.append(h('button', { class: 'btn small danger', type: 'button', text: t('app.admin.delete'), onclick: act({ url: `api/admin/users/${u.id}`, method: 'DELETE' }) }));
                    }
                }
                row.append(actions);
                list.append(row);
            }
        };
        render();
    });
}

/* ---------------- sidebar init ---------------- */

function initSidebar() {
    for (const id of ['btn-new-chat', 'btn-start-chat']) $(id).addEventListener('click', newChatModal);
    for (const id of ['btn-new-group', 'btn-start-group']) $(id).addEventListener('click', newGroupModal);
    $('chat-title-wrap').addEventListener('click', convInfoModal);
    $('btn-activity').addEventListener('click', activityModal);
    $('btn-admin').addEventListener('click', adminModal);
    $('btn-logout').addEventListener('click', async () => {
        // Drafts are this account's unsent words, held on the device. They go
        // before the session does, so the next person to sign in here never
        // sees them. The same goes for this account's notifications.
        clearDrafts();
        await forgetDevice();
        try { await api('api/logout', { method: 'POST' }); } catch { }
        location.reload();
    });
}

/* ---------------- auth forms ---------------- */

function authError(msg) {
    const el = $('auth-error');
    el.textContent = msg || '';
    el.hidden = !msg;
}

$('tab-login').addEventListener('click', () => {
    $('tab-login').classList.add('active');
    $('tab-register').classList.remove('active');
    $('form-login').hidden = false;
    $('form-register').hidden = true;
    authError();
});
$('tab-register').addEventListener('click', () => {
    $('tab-register').classList.add('active');
    $('tab-login').classList.remove('active');
    $('form-register').hidden = false;
    $('form-login').hidden = true;
    authError();
});

$('form-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    authError();
    try {
        const { user } = await api('api/login', {
            method: 'POST',
            body: { username: $('login-username').value.trim(), password: $('login-password').value },
        });
        if (user.status === 'pending') showPending();
        else await enterApp();
    } catch (err) { authError(err.message); }
});

$('form-register').addEventListener('submit', async (e) => {
    e.preventDefault();
    authError();
    try {
        const { user } = await api('api/register', {
            method: 'POST',
            body: {
                username: $('reg-username').value.trim(),
                displayName: $('reg-display').value.trim(),
                password: $('reg-password').value,
            },
        });
        if (user.status === 'pending') showPending();
        else await enterApp(); // first user = admin, goes straight in
    } catch (err) { authError(err.message); }
});

$('btn-pending-logout').addEventListener('click', async () => {
    clearInterval(pendingPoll);
    try { await api('api/logout', { method: 'POST' }); } catch { }
    location.reload();
});

applyStatic();
initTheme();
initAuthLanguage();
initInstall(openModal);
// Before boot, so a notification tap that opened the app survives the sign-in.
initNotify();
initFooter();
boot();
