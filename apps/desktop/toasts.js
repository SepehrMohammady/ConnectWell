'use strict';
// How the Windows app's notifications look and what their buttons say, as
// Windows toast XML, plus the picture files the toasts show. Kept apart from
// main.js and free of Electron, so it can be tested with plain Node.
//
// Every click or button comes back to main.js as an argument string, built and
// read here:
//   cw:open|answer|decline:<conv>:<call>   an incoming call's toast
//   cw:show:<conv>:<msg>:<admin 0|1>        any other toast's body
//   cw:reply:<conv>:<msg>                   Send, with the reply box's text
//   cw:read:<conv>:<msg>                    Mark as read
// <msg> on reply and read is the newest message the toast listed.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// XML-safe text: the five reserved characters escaped, and what XML 1.0 cannot
// hold at all removed (control characters other than tab and line breaks, half a
// surrogate pair, U+FFFE and U+FFFF). One such character in a message would
// otherwise make Windows refuse the whole toast.
function esc(s) {
    return String(s ?? '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
        .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
        .replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

// A file on disk as a URL a toast accepts. Encoded, because an install path can
// hold a space (a user name, say).
const fileUrl = (p) => 'file:///' + encodeURI(String(p).replace(/\\/g, '/'));

const args = {
    ring: (verb, n) => `cw:${verb}:${n.conv}:${n.call}`,
    show: (n) => `cw:show:${n.conv || 0}:${n.msg || 0}:${n.admin ? 1 : 0}`,
    reply: (n) => `cw:reply:${n.conv}:${n.last || 0}`,
    read: (n) => `cw:read:${n.conv}:${n.last || 0}`,
};

function parseArgs(raw) {
    const s = String(raw || '');
    let m = /^cw:(open|answer|decline):(\d+):([0-9a-f-]{8,64})$/i.exec(s);
    if (m) return { verb: m[1].toLowerCase(), conv: Number(m[2]), call: m[3] };
    m = /^cw:(reply|read):(\d+):(\d+)$/.exec(s);
    if (m) return { verb: m[1], conv: Number(m[2]), msg: Number(m[3]) };
    m = /^cw:show:(\d+):(\d+):([01])$/.exec(s);
    if (m) return { verb: 'show', conv: Number(m[1]) || undefined, msg: Number(m[2]) || undefined, admin: m[3] === '1' };
    return null;
}

// A conversation's toast lists its newest lines, oldest first. Windows shows four
// lines of text under the title.
const MAX_LINES = 4;
function addLine(lines, id, text) {
    const next = (lines || []).filter((l) => l.id !== id);
    next.push({ id, text: String(text || '') });
    next.sort((a, b) => a.id - b.id);
    return next.slice(-MAX_LINES);
}

const logoXml = (file, round) => (file
    ? `<image placement="appLogoOverride"${round ? ' hint-crop="circle"' : ''} src="${esc(fileUrl(file))}"/>`
    : '');

// An incoming call: the toast stays up and loops the Windows call sound until it
// is answered, declined, or withdrawn when the call ends. `face` is the caller's.
function ringXml(n, face) {
    return `<toast scenario="incomingCall" launch="${esc(args.ring('open', n))}" activationType="foreground">
  <visual>
    <binding template="ToastGeneric">
      <text>${esc(n.title)}</text>
      <text>${esc(n.body)}</text>
      ${logoXml(face, true)}
    </binding>
  </visual>
  <audio src="ms-winsoundevent:Notification.Looping.Call" loop="true"/>
  <actions>
    <action content="${esc(n.answer)}" arguments="${esc(args.ring('answer', n))}" activationType="foreground"/>
    <action content="${esc(n.decline)}" arguments="${esc(args.ring('decline', n))}" activationType="foreground"/>
  </actions>
</toast>`;
}

// Everything else. A person's face is round; without one the app's icon shows,
// as it is. A message's toast also shows its photo, a reply box with Send, and
// Mark as read, when the page named those buttons (pages before 0.27.0 do not).
function noticeXml(n, { face = null, picture = null, appIcon = null } = {}) {
    const l = n.labels || {};
    const answerable = n.kind === 'msg' && n.conv && l.reply && l.read;
    const actions = answerable ? `
  <actions>
    <input id="reply" type="text" placeHolderContent="${esc(l.hint || l.reply)}"/>
    <action content="${esc(l.send || l.reply)}" arguments="${esc(args.reply(n))}" activationType="foreground" hint-inputId="reply"/>
    <action content="${esc(l.read)}" arguments="${esc(args.read(n))}" activationType="foreground"/>
  </actions>` : '';
    // How a call ended is only a note: the ringing already made the noise.
    const audio = n.kind === 'call' ? '\n  <audio silent="true"/>' : '';
    return `<toast launch="${esc(args.show(n))}" activationType="foreground">
  <visual>
    <binding template="ToastGeneric">
      <text>${esc(n.title)}</text>
      <text>${esc(n.body)}</text>
      ${face ? logoXml(face, true) : logoXml(appIcon, false)}
      ${picture ? `<image src="${esc(fileUrl(picture))}"/>` : ''}
    </binding>
  </visual>${audio}${actions}
</toast>`;
}

/* ---------------- the pictures ----------------
   The page draws a face or shrinks a photo and sends it as a data: URL. Windows
   reads toast images from disk, so each is saved under the app's data folder,
   named by its content: the same face is written once and simply reused. */

const DATA_URL = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;

function savePicture(dir, dataUrl, maxBytes) {
    const m = DATA_URL.exec(typeof dataUrl === 'string' ? dataUrl : '');
    if (!m) return null;
    const bytes = Buffer.from(m[2], 'base64');
    if (!bytes.length || bytes.length > maxBytes) return null;
    // The bytes must be what the URL says they are.
    const png = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const jpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (m[1] === 'png' ? !png : !jpeg) return null;
    const file = path.join(dir, crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32) + (png ? '.png' : '.jpg'));
    try {
        fs.mkdirSync(dir, { recursive: true });
        if (fs.existsSync(file)) {
            // Still in use: keep it out of the next clear-out.
            const now = new Date();
            fs.utimesSync(file, now, now);
        } else {
            fs.writeFileSync(file, bytes);
        }
        return file;
    } catch {
        return null;
    }
}

// Pictures nobody has shown for a while go. Notifications old enough to need
// them are long gone from the screen and from the notification centre.
function prunePictures(dir, maxAgeMs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    const now = Date.now();
    for (const name of names) {
        if (!/^[0-9a-f]{32}\.(png|jpg)$/.test(name)) continue;
        const file = path.join(dir, name);
        try {
            if (now - fs.statSync(file).mtimeMs > maxAgeMs) fs.rmSync(file, { force: true });
        } catch { /* gone already */ }
    }
}

module.exports = { esc, fileUrl, args, parseArgs, addLine, ringXml, noticeXml, savePicture, prunePictures, MAX_LINES };
