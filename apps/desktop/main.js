'use strict';
// ConnectWell for Windows.
//
// The interface is the web app itself, loaded from the server, so the app is
// always exactly the version that server runs and never needs reinstalling for
// a new feature. What this shell adds is what a browser tab cannot do:
//   - it keeps running in the tray when its window is closed, and starts with
//     Windows, so calls and messages still reach the computer;
//   - it turns the app's notifications into native Windows ones, with the
//     sender's face, a photo they sent, and a reply box with Mark as read on
//     messages, and a persistent, ringing toast with Accept and Decline for calls;
//   - the taskbar button and the tray icon show unread messages.
//
// Security: the page runs sandboxed, with context isolation and no Node access.
// The window only ever shows the configured server — any other address opens in
// the default browser — and camera, microphone and notifications are granted to
// that one origin alone. The bridge the page talks to (preload.js) checks the
// sender of every message again here.

const {
    app, BrowserWindow, Menu, Notification, Tray, clipboard, ipcMain, nativeImage, nativeTheme,
    net, powerMonitor, session, shell,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pick, tr } = require('./strings');
const toasts = require('./toasts');

/* ---------------- configuration ----------------
   app-config.json is written by apps/build.mjs into a build made for one server
   and is never committed. Without it the app asks for an address on first start
   and remembers it. */

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const BAKED = readJson(path.join(__dirname, 'app-config.json')) || {};
const APP_NAME = BAKED.name || 'ConnectWell';
// Must equal the installer's appId: Windows files toasts under the shortcut's
// AppUserModelID, and a mismatch makes notifications silently disappear.
const APP_ID = BAKED.appId || 'app.connectwell.desktop';

app.setName(APP_NAME);
app.setAppUserModelId(APP_ID);

let lang = 'en';
const S = (key, vars) => tr(lang, key, { name: APP_NAME, ...vars });

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = {};
function saveSettings() {
    try {
        fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
        fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
    } catch { /* not fatal: defaults apply next time */ }
}

// https only — except a server on this very machine, for development.
function normalizeUrl(raw) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch { return null; }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
    if (u.username || u.password) return null;
    u.hash = '';
    u.search = '';
    if (!u.pathname.endsWith('/')) u.pathname += '/';
    return u.toString();
}

const serverUrl = () => normalizeUrl(BAKED.url) || normalizeUrl(settings.serverUrl);

// Inside the app: same origin and under its path. Everything else is "the web".
function inScope(target) {
    const base = serverUrl();
    if (!base) return false;
    try {
        const t = new URL(target);
        const b = new URL(base);
        return t.origin === b.origin && (t.pathname + '/').startsWith(b.pathname);
    } catch { return false; }
}

const sameOrigin = (target) => {
    try { return new URL(target).origin === new URL(serverUrl()).origin; } catch { return false; }
};

/* ---------------- single instance ---------------- */

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on('second-instance', () => showWindow());
    app.whenReady().then(start);
}

let win = null;
let tray = null;
let quitting = false;
let unread = 0;

const asset = (name) => path.join(__dirname, 'assets', name);
// Windows reads toast images from disk, which cannot see inside app.asar; the
// assets folder is unpacked beside it (see electron-builder.config.cjs).
const diskAsset = (name) => asset(name).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const appIcon = () => nativeImage.createFromPath(asset('app.png'));

function start() {
    settings = readJson(settingsFile()) || {};
    lang = pick(app.getPreferredSystemLanguages?.()[0] || app.getLocale());
    Menu.setApplicationMenu(null);
    guardPermissions();
    createTray();
    createWindow();
    Notification.handleActivation?.((details) => onActivation(details || {}));
    toasts.prunePictures(picturesDir(), PICTURE_MAX_AGE_MS);
    setInterval(() => toasts.prunePictures(picturesDir(), PICTURE_MAX_AGE_MS), 6 * 3600_000).unref?.();

    // Starting with Windows is what makes "calls still reach you" true after a
    // restart, so a packaged install opts in once; the tray menu turns it off.
    if (app.isPackaged && settings.autostartSet !== true) {
        setOpenAtLogin(true);
        settings.autostartSet = true;
        saveSettings();
    }

    // After sleep the socket can look open while it is long dead; a fresh load
    // of a window nobody is looking at is the quickest honest reconnect.
    powerMonitor.on('resume', () => {
        if (win && !win.isVisible() && serverUrl()) win.webContents.reload();
    });
    nativeTheme.on('updated', refreshTray);
}

app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { /* the tray keeps the app alive */ });
// Nothing in this app embeds other pages.
app.on('web-contents-created', (e, contents) => {
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
});

/* ---------------- the window ---------------- */

// The page's own background (--bg in public/app.css). The window stands in it for
// a moment before the page appears.
const BACKGROUND = { dark: '#0e1013', light: '#eef1f5' };

function createWindow() {
    const b = settings.bounds || {};
    win = new BrowserWindow({
        width: b.width || 1100, height: b.height || 760, x: b.x, y: b.y,
        minWidth: 360, minHeight: 480,
        show: false,
        title: APP_NAME,
        icon: appIcon(),
        backgroundColor: settings.background || BACKGROUND[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'],
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            spellcheck: true,
            // Left ON on purpose: switching throttling off also makes a hidden
            // window report itself as visible, and the app marks messages read
            // while it believes it is being looked at.
            backgroundThrottling: true,
        },
    });
    if (b.maximized) win.maximize();

    const hidden = process.argv.includes('--hidden');
    win.once('ready-to-show', () => { if (!hidden) win.show(); });

    win.on('close', (e) => {
        rememberBounds();
        if (quitting) return;
        // Closing the window is not quitting: calls must still be able to ring.
        e.preventDefault();
        win.hide();
        if (!settings.trayHintShown) {
            settings.trayHintShown = true;
            saveSettings();
            toast({ title: APP_NAME, body: S('trayHint') });
        }
    });
    win.on('focus', () => win.flashFrame(false));

    const wc = win.webContents;
    // A new page has to say again that it takes actions (see act()).
    wc.on('did-start-navigation', (details, url, isInPlace, isMainFrame) => {
        const mainFrame = details?.isMainFrame ?? isMainFrame;
        const sameDocument = details?.isSameDocument ?? isInPlace;
        if (mainFrame && !sameDocument) actionsReady = false;
    });
    // The page says its background in its theme-color (js/theme.js), which knows
    // when someone chose light or dark in the app. Remembered for the next start.
    wc.on('did-change-theme-color', (e, color) => {
        if (!color || color === settings.background) return;
        settings.background = color;
        saveSettings();
        win.setBackgroundColor(color);
    });
    wc.on('will-navigate', (e, target) => {
        if (inScope(target)) return;
        e.preventDefault();
        openOutside(target);
    });
    wc.setWindowOpenHandler(({ url }) => {
        openOutside(url);
        return { action: 'deny' };
    });
    wc.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
        // -3 is an aborted load (a navigation replaced it), not a failure.
        if (isMainFrame && code !== -3 && inScope(url)) showLocalPage('offline.html');
    });
    wc.on('before-input-event', (e, input) => {
        if (input.type !== 'keyDown') return;
        const reload = input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r');
        if (reload) { e.preventDefault(); loadApp(); }
    });
    wc.on('context-menu', (e, params) => contextMenu(params));

    loadApp();
}

function loadApp() {
    const url = serverUrl();
    if (url) win.loadURL(url);
    else showLocalPage('setup.html');
}

function showLocalPage(file) {
    win.loadFile(path.join(__dirname, 'pages', file));
}

function showWindow() {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
}

function rememberBounds() {
    if (!win || win.isMinimized()) return;
    settings.bounds = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    saveSettings();
}

function openOutside(target) {
    if (/^https?:\/\//i.test(target) || /^mailto:/i.test(target)) shell.openExternal(target);
}

function contextMenu(params) {
    const items = [];
    for (const word of (params.dictionarySuggestions || []).slice(0, 4)) {
        items.push({ label: word, click: () => win.webContents.replaceMisspelling(word) });
    }
    if (items.length) items.push({ type: 'separator' });
    if (params.isEditable) {
        items.push(
            { label: S('cut'), role: 'cut', enabled: params.editFlags.canCut },
            { label: S('copy'), role: 'copy', enabled: params.editFlags.canCopy },
            { label: S('paste'), role: 'paste', enabled: params.editFlags.canPaste },
            { type: 'separator' },
            { label: S('selectAll'), role: 'selectAll' },
        );
    } else if (params.selectionText) {
        items.push({ label: S('copy'), role: 'copy' });
    }
    if (params.linkURL && /^https?:/i.test(params.linkURL)) {
        items.push({ label: S('copyLink'), click: () => clipboard.writeText(params.linkURL) });
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
}

/* ---------------- permissions ----------------
   The server's own origin may use the camera and microphone (calls, voice and
   video messages), show notifications and go full screen. Nothing else, and no
   other origin, is ever granted anything. */

const ALLOWED = new Set(['media', 'notifications', 'fullscreen', 'clipboard-sanitized-write']);

function guardPermissions() {
    const s = session.defaultSession;
    s.setPermissionRequestHandler((wc, permission, callback, details) => {
        callback(ALLOWED.has(permission) && sameOrigin(details.requestingUrl || wc.getURL()));
    });
    s.setPermissionCheckHandler((wc, permission, origin) => ALLOWED.has(permission) && sameOrigin(origin));
}

/* ---------------- tray and unread ---------------- */

function trayImage() {
    // Windows paints the taskbar dark or light independently of apps.
    const darkBar = nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ?? nativeTheme.shouldUseDarkColors;
    return nativeImage.createFromPath(asset(`tray-${darkBar ? 'light' : 'dark'}${unread > 0 ? '-unread' : ''}.png`));
}

function createTray() {
    tray = new Tray(trayImage());
    tray.on('click', showWindow);
    refreshTray();
}

function refreshTray() {
    if (!tray) return;
    tray.setImage(trayImage());
    tray.setToolTip(unread > 0 ? `${APP_NAME} — ${S('unread', { n: unread })}` : APP_NAME);
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: S('open'), click: showWindow },
        { type: 'separator' },
        {
            label: S('startup'), type: 'checkbox', checked: openAtLogin(), enabled: app.isPackaged,
            click: (item) => setOpenAtLogin(item.checked),
        },
        // Only a build that was not made for one particular server can move.
        ...(BAKED.url ? [] : [{ label: S('changeServer'), click: () => showLocalPage('setup.html') }]),
        { type: 'separator' },
        { label: S('quit'), click: () => { quitting = true; app.quit(); } },
    ]));
}

function openAtLogin() {
    return app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin;
}

function setOpenAtLogin(on) {
    // Started by Windows it opens straight to the tray rather than in your face.
    app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
    refreshTray();
}

function setUnread(count, badgeDataUrl) {
    unread = Math.max(0, Math.min(Number(count) || 0, 99999));
    if (win) {
        let overlay = null;
        if (unread > 0 && typeof badgeDataUrl === 'string' && badgeDataUrl.startsWith('data:image/png;base64,')) {
            // Drawn at 32 px by the page side, shown as the 16 px overlay.
            overlay = nativeImage.createEmpty();
            overlay.addRepresentation({ scaleFactor: 2, dataURL: badgeDataUrl });
        }
        win.setOverlayIcon(overlay, unread > 0 ? S('unread', { n: unread }) : '');
    }
    refreshTray();
}

/* ---------------- notifications ----------------
   The page decides WHAT to say and in which language (it only asks while the
   person is not actively looking at it), and draws the face and shrinks the
   photo; this decides how Windows shows them (the XML is in toasts.js). One
   live notification per tag, so a conversation's burst replaces itself, listing
   its newest lines, and a call's toast can be withdrawn when the ringing stops. */

const live = new Map();      // tag -> Notification
const threads = new Map();   // a conversation's tag -> the lines its toast lists

const picturesDir = () => path.join(app.getPath('userData'), 'notice-pictures');
const PICTURE_MAX_AGE_MS = 3 * 86400_000;
const FACE_MAX_BYTES = 512 * 1024;
const PHOTO_MAX_BYTES = 3 * 1024 * 1024;

function toast({ title, body }) {
    if (!Notification.isSupported()) return null;
    const n = new Notification({ title, body, icon: appIcon() });
    n.on('click', showWindow);
    n.show();
    return n;
}

// `keepLines` when the toast is only being replaced by a newer one.
function closeTag(tag, { keepLines = false } = {}) {
    if (!keepLines) threads.delete(tag);
    const n = live.get(tag);
    if (!n) return;
    live.delete(tag);
    try { n.close(); } catch { /* already gone */ }
}

function notify(n) {
    if (!Notification.isSupported()) return;
    const ring = n.kind === 'ring' && n.call && n.conv;
    let body = n.body;
    if (n.kind === 'msg' && n.conv) {
        const lines = toasts.addLine(threads.get(n.tag), n.last || 0, n.body);
        threads.set(n.tag, lines);
        body = lines.map((l) => l.text).join('\n');
    }
    closeTag(n.tag, { keepLines: true });
    const shown = { ...n, body };
    const face = n.face ? toasts.savePicture(picturesDir(), n.face, FACE_MAX_BYTES) : null;
    const picture = n.picture ? toasts.savePicture(picturesDir(), n.picture, PHOTO_MAX_BYTES) : null;
    const note = new Notification({
        toastXml: ring
            ? toasts.ringXml(shown, face || diskAsset('app.png'))
            : toasts.noticeXml(shown, { face, picture, appIcon: diskAsset('app.png') }),
    });
    // Clicks and buttons arrive through onActivation, with their arguments.
    note.on('close', () => { if (live.get(n.tag) === note) live.delete(n.tag); });
    // Refused by Windows (a picture it could not read, say): the words still get
    // through, the plain way.
    note.on('failed', () => {
        if (live.get(n.tag) === note) live.delete(n.tag);
        plain(shown);
    });
    live.set(n.tag, note);
    note.show();
    if (ring && win && !win.isFocused()) win.flashFrame(true);
}

// The fallback: the words with the app's icon, as before faces and photos. A
// call keeps its ringing toast, with the app's icon where the face would be.
function plain(n) {
    const ring = n.kind === 'ring' && n.call && n.conv;
    const note = ring
        ? new Notification({ toastXml: toasts.ringXml(n, diskAsset('app.png')) })
        : new Notification({ title: n.title, body: n.body, icon: appIcon() });
    if (!ring) note.on('click', () => openIntent(n));
    note.on('close', () => { if (live.get(n.tag) === note) live.delete(n.tag); });
    live.set(n.tag, note);
    note.show();
}

function openIntent(n, extra = {}) {
    showWindow();
    if (!win) return;
    const intent = { conv: n.conv, msg: n.msg, call: n.call, admin: n.admin, ...extra };
    win.webContents.send('cw:open', intent);
}

function onActivation(details) {
    const a = toasts.parseArgs(details.arguments);
    if (!a) { showWindow(); return; }
    if (a.verb === 'open' || a.verb === 'answer' || a.verb === 'decline') {
        closeTag('cw-ring-' + a.conv);
        if (a.verb === 'decline') {
            // Declining needs no window: the page, alive in the background, says no.
            if (win) win.webContents.send('cw:open', { conv: a.conv, call: a.call, decline: true });
            return;
        }
        openIntent({ conv: a.conv, call: a.call }, a.verb === 'answer' ? { answer: true } : {});
        return;
    }
    if (a.verb === 'reply' || a.verb === 'read') {
        closeTag('cw-conv-' + a.conv);
        const text = a.verb === 'reply' ? String(details.userInputs?.reply ?? details.reply ?? '').trim() : '';
        // Send with nothing typed: the conversation opens, ready to type there.
        if (a.verb === 'reply' && !text) { openIntent({ conv: a.conv }, { reply: true }); return; }
        act({ act: a.verb, conv: a.conv, msg: a.msg, text });
        return;
    }
    if (a.conv) threads.delete('cw-conv-' + a.conv);
    openIntent({ conv: a.conv, msg: a.msg, admin: a.admin });
}

/* ---------------- answering from a toast ----------------
   Mark as read and the reply box are done by the page, which is signed in and
   alive in the background, and it says whether that worked. A reply it could not
   send, or never answered for, comes back as a notification with the words in
   it, so nothing typed is lost. */

const acts = new Map();
let actSeq = 0;
const ACT_WAIT_MS = 20_000;
// The page says when it can take them (preload.js, as the page registers). Until
// then they wait: a toast clicked in the notification centre can start the app,
// and the page is still loading then. Any navigation starts the wait again.
let actionsReady = false;
const waitingActs = [];

function act(a) {
    const id = ++actSeq;
    acts.set(id, { ...a, timer: setTimeout(() => actDone(id, false), ACT_WAIT_MS) });
    waitingActs.push({ id, act: a.act, conv: a.conv, msg: a.msg, text: a.text });
    flushActs();
}

function flushActs() {
    while (actionsReady && win && !win.isDestroyed() && waitingActs.length) {
        const m = waitingActs.shift();
        if (acts.has(m.id)) win.webContents.send('cw:act', m);
    }
}

function actDone(id, ok) {
    const a = acts.get(id);
    if (!a) return;
    acts.delete(id);
    clearTimeout(a.timer);
    const queued = waitingActs.findIndex((m) => m.id === id);
    if (queued >= 0) waitingActs.splice(queued, 1);
    if (ok || a.act !== 'reply' || !Notification.isSupported()) return;
    const tag = 'cw-unsent-' + a.conv;
    closeTag(tag);
    const note = new Notification({ title: S('replyFailed'), body: a.text, icon: appIcon() });
    note.on('click', () => openIntent({ conv: a.conv }));
    note.on('close', () => { if (live.get(tag) === note) live.delete(tag); });
    live.set(tag, note);
    note.show();
}

/* ---------------- the bridge ----------------
   Every message is checked to come from the app's own page in our own window,
   so nothing the window might ever show could drive these. */

const fromApp = (e) => !!win && e.sender === win.webContents && inScope(e.senderFrame?.url || '');
const fromLocalPage = (e) => !!win && e.sender === win.webContents && (e.senderFrame?.url || '').startsWith('file:');

const clipText = (v, max) => String(v ?? '').slice(0, max);
const posInt = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
// A picture the page drew. toasts.savePicture checks it properly.
const pictureData = (v, max) => (typeof v === 'string' && v.length <= max && v.startsWith('data:image/') ? v : null);

ipcMain.on('cw:notify', (e, raw) => {
    if (!fromApp(e) || !raw || typeof raw !== 'object') return;
    const tag = clipText(raw.tag, 64);
    if (!/^[\w-]+$/.test(tag)) return;
    const labels = raw.labels && typeof raw.labels === 'object' ? raw.labels : {};
    notify({
        kind: clipText(raw.kind, 16), tag,
        title: clipText(raw.title, 200) || APP_NAME,
        body: clipText(raw.body, 1000),
        sticky: raw.sticky === true,
        conv: posInt(raw.conv), msg: posInt(raw.msg), last: posInt(raw.last),
        call: /^[0-9a-f-]{8,64}$/i.test(String(raw.call || '')) ? String(raw.call) : undefined,
        admin: raw.admin === true,
        answer: clipText(labels.answer || 'Accept', 40),
        decline: clipText(labels.decline || 'Decline', 40),
        labels: {
            reply: clipText(labels.reply, 40), read: clipText(labels.read, 40),
            hint: clipText(labels.hint, 60), send: clipText(labels.send, 40),
        },
        face: pictureData(raw.face, 800_000),
        picture: pictureData(raw.picture, 4_200_000),
    });
});

ipcMain.on('cw:close', (e, tag) => {
    if (fromApp(e)) closeTag(String(tag));
});

ipcMain.on('cw:actions-ready', (e) => {
    if (!fromApp(e)) return;
    actionsReady = true;
    flushActs();
});

ipcMain.on('cw:act-done', (e, r) => {
    if (fromApp(e) && r && typeof r === 'object') actDone(Number(r.id), r.ok === true);
});

ipcMain.on('cw:unread', (e, count, badge) => {
    if (fromApp(e)) setUnread(count, badge);
});

// The setup and offline pages ship inside the app.
ipcMain.on('cw:shell-info', (e) => {
    e.returnValue = fromLocalPage(e)
        ? { lang, name: APP_NAME, url: serverUrl(), strings: Object.fromEntries(
            ['offlineTitle', 'offlineBody', 'retry', 'setupTitle', 'setupHint', 'setupPlaceholder',
                'setupConnect', 'setupChecking', 'setupBad', 'setupUnreachable'].map((k) => [k, S(k)])) }
        : null;
});

ipcMain.handle('cw:retry', (e) => {
    if (fromLocalPage(e)) loadApp();
});

// Saving an address checks first that a ConnectWell server answers there.
ipcMain.handle('cw:set-server', async (e, raw) => {
    if (!fromLocalPage(e) || BAKED.url) return { ok: false };
    const url = normalizeUrl(raw);
    if (!url) return { ok: false, error: 'setupBad' };
    try {
        const res = await net.fetch(url + 'api/health', { signal: AbortSignal.timeout(10_000) });
        const body = res.ok ? await res.json() : null;
        if (!body || body.ok !== true) return { ok: false, error: 'setupUnreachable' };
    } catch {
        return { ok: false, error: 'setupUnreachable' };
    }
    settings.serverUrl = url;
    saveSettings();
    loadApp();
    return { ok: true };
});
