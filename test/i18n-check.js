// Verifies the English extraction is a pure refactor.
//   1. every key referenced in code/markup exists in en.js
//   2. every dictionary value traces back to the original English in git HEAD
//   3. no t() at module scope (would freeze the language at load)
//   4. nothing shadows the imported t()
const fs = require('fs');
const cp = require('child_process');

process.chdir(process.argv[2] || process.cwd());

// Values deliberately RECOMBINED from fragments the original glued together at
// runtime. Each was read against HEAD by hand; a translator cannot reorder glued
// fragments, so merging them is required rather than optional.
const RECOMBINED = {
    'call.ring_sub_voice': "calls.js:197  'Incoming ' + (kind==='video'?'video':'voice') + ' call'",
    'call.ring_sub_video': 'calls.js:197  same conditional, video branch',
    'call.ring_sub_voice_group': 'calls.js:197  same, plus the group-title suffix',
    'call.ring_sub_video_group': 'calls.js:197  same, plus the group-title suffix',
    'call.chip_voice': "calls.js:300  'Ongoing ' + kind + ' call · N in'",
    'call.chip_video': 'calls.js:300  same conditional, video branch',
    'chat.purged_removed_size': "chat.js:150  'Removed to free space' + ' · ' + fmtSize(...)",
    'chat.typing_one': "chat.js:342  names + (n===1?' is':' are') + ' typing…'  -> plural key",
    'chat.typing_other': 'chat.js:342  same, plural branch',
    'app.admin.tab.blocked': 'app.js:754  t[0].toUpperCase()+t.slice(1) over a lowercase id',
    'app.admin.tab.active': 'app.js:754  same computed capitalisation',
    'app.admin.tab.pending': 'app.js:754  same computed capitalisation',
    'chat.storage_note': 'chat.js:125  one sentence split across concatenated source lines',
    'app.profile.storageHint': 'app.js:705  one paragraph split across concatenated source lines',
    'sys.member_removed_unknown': "api.js  `removed ${target?.display_name || 'a member'}` -> its own key",
};

// System-event keys are chosen by the SERVER and arrive on the message, so they
// never appear as literals in client code. Their original English lives here too.
const SERVER_FILES = ['lib/api.js', 'lib/push.js'];

// The "traces to the original English" check compares against the last commit
// BEFORE the strings were extracted. HEAD is no longer usable for this: once the
// extraction landed, the literals live in en.js rather than in the source.
//
// Pinned by subject rather than by SHA. A SHA does not survive a history
// rewrite, and this check silently failed everything the first time the history
// was rewritten. The subject is stable across rewrites and still unambiguous.
const BASELINE_SUBJECT = 'Add shared-file retention, deletion switched off by default';
const BASELINE_REF = (() => {
    try {
        const sha = cp.execSync(
            `git log --format=%H --fixed-strings --grep="${BASELINE_SUBJECT}" -1`,
            { encoding: 'utf8' }).trim();
        return sha || null;
    } catch { return null; }
})();

// Keys introduced after the baseline, which by definition have no earlier English
// to trace to. Adding a key here is a deliberate act — it is the only way to
// bypass the check, so keep the reason honest.
const NEW_SINCE_BASELINE = {
    'app.admin.callsMissed': 'numbers that stand beside words instead of a middle dot (0.28.1)',
    'app.admin.sizeFiles_one': 'numbers that stand beside words instead of a middle dot (0.28.1)',
    'app.admin.sizeFiles_other': 'numbers that stand beside words instead of a middle dot (0.28.1)',
    'app.separator': 'between a group and a time (0.28.1)',
    'app.profile.discard': 'questions in a window of the app\'s own, with named buttons (0.28.1)',
    'chat.del_ask': 'questions in a window of the app\'s own, with named buttons (0.28.1)',
    'push.mark_read': 'notifications with faces, photos, Reply and Mark as read (0.27.0)',
    'push.reply_hint': 'notifications with faces, photos, Reply and Mark as read (0.27.0)',
    'app.install.title': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.windowsTitle': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.androidTitle': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.windowsBody': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.androidBody': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.download': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.meta': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.windowsNote': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.androidNote': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.iosShare': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.iosAdd': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.iosNote': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.install.macSteps': 'install by device: the Windows or Android app, else the web app (0.26.0)',
    'app.photo.removeTitle': 'one save for profile and group, icons, video mid-call (0.26.0)',
    'app.profile.save': 'one save for profile and group, icons, video mid-call (0.26.0)',
    'app.profile.saved': 'one save for profile and group, icons, video mid-call (0.26.0)',
    'app.profile.unsaved': 'one save for profile and group, icons, video mid-call (0.26.0)',
    'app.convInfo.removeConfirm': 'one save for profile and group, icons, video mid-call (0.26.0)',
    'call.need_camera': 'one save for profile and group, icons, video mid-call (0.26.0)',
    'app.notif.background': 'background notifications and the apps (0.24.0)',
    'app.notif.foregroundOnly': 'background notifications and the apps (0.24.0)',
    'app.notif.desktop': 'background notifications and the apps (0.24.0)',
    'app.notif.test': 'background notifications and the apps (0.24.0)',
    'app.notif.testSent': 'background notifications and the apps (0.24.0)',
    'app.notif.pushFailed': 'background notifications and the apps (0.24.0)',
    'app.notif.banner': 'background notifications and the apps (0.24.0)',
    'app.notif.later': 'background notifications and the apps (0.24.0)',
    'push.answered_elsewhere': 'background notifications and the apps (0.24.0)',
    'push.declined_elsewhere': 'background notifications and the apps (0.24.0)',
    'push.delreq': 'background notifications and the apps (0.24.0)',
    'push.test': 'background notifications and the apps (0.24.0)',
    'app.search.hint': 'searchable people picker (0.23.0)',
    'app.search.none': 'searchable people picker (0.23.0)',
    'app.profile.background': 'conversation backdrop (0.22.0)',
    'app.bg.plain': 'conversation backdrop (0.22.0)',
    'app.bg.slate': 'conversation backdrop (0.22.0)',
    'app.bg.ocean': 'conversation backdrop (0.22.0)',
    'app.bg.forest': 'conversation backdrop (0.22.0)',
    'app.bg.sand': 'conversation backdrop (0.22.0)',
    'app.bg.dots': 'conversation backdrop (0.22.0)',
    'app.bg.grid': 'conversation backdrop (0.22.0)',
    'app.bg.weave': 'conversation backdrop (0.22.0)',
    'app.bg.stripe': 'conversation backdrop (0.22.0)',
    'app.admin.deleteConfirm': 'delete an active member (0.22.0)',
    'app.admin.tab.server': 'admin server panel (0.22.0)',
    'app.admin.loading': 'admin server panel (0.22.0)',
    'app.admin.statStorage': 'admin server panel (0.22.0)',
    'app.admin.statTotal': 'admin server panel (0.22.0)',
    'app.admin.statUploads': 'admin server panel (0.22.0)',
    'app.admin.statAvatars': 'admin server panel (0.22.0)',
    'app.admin.statDatabase': 'admin server panel (0.22.0)',
    'app.admin.statDiskFree': 'admin server panel (0.22.0)',
    'app.admin.statPeople': 'admin server panel (0.22.0)',
    'app.admin.statActive': 'admin server panel (0.22.0)',
    'app.admin.statAdmins': 'admin server panel (0.22.0)',
    'app.admin.statPending': 'admin server panel (0.22.0)',
    'app.admin.statBlocked': 'admin server panel (0.22.0)',
    'app.admin.statOnline': 'admin server panel (0.22.0)',
    'app.admin.statActivity': 'admin server panel (0.22.0)',
    'app.admin.statConversations': 'admin server panel (0.22.0)',
    'app.admin.statMessages': 'admin server panel (0.22.0)',
    'app.admin.statToday': 'admin server panel (0.22.0)',
    'app.admin.statWeek': 'admin server panel (0.22.0)',
    'app.admin.statFiles': 'admin server panel (0.22.0)',
    'app.admin.statCalls': 'admin server panel (0.22.0)',
    'app.admin.statServer': 'admin server panel (0.22.0)',
    'app.admin.statVersion': 'admin server panel (0.22.0)',
    'app.admin.statUptime': 'admin server panel (0.22.0)',
    'app.admin.statMemory': 'admin server panel (0.22.0)',
    'app.admin.statNode': 'admin server panel (0.22.0)',
    'app.admin.statRetention': 'admin server panel (0.22.0)',
    'app.admin.statPurge': 'admin server panel (0.22.0)',
    'app.admin.statAge': 'admin server panel (0.22.0)',
    'app.admin.statThresholds': 'admin server panel (0.22.0)',
    'app.admin.purgeOn': 'admin server panel (0.22.0)',
    'app.admin.purgeOff': 'admin server panel (0.22.0)',
    'app.admin.sweep': 'admin server panel (0.22.0)',
    'app.admin.sweepDone': 'admin server panel (0.22.0)',
    'app.admin.sweepDry': 'admin server panel (0.22.0)',
    'app.admin.seconds': 'admin server panel (0.22.0)',
    'app.admin.minutes': 'admin server panel (0.22.0)',
    'app.admin.hours': 'admin server panel (0.22.0)',
    'app.admin.days': 'admin server panel (0.22.0)',
    'app.admin.promote': 'admin password reset and role change (0.21.0)',
    'app.admin.demote': 'admin password reset and role change (0.21.0)',
    'app.admin.promoteConfirm': 'admin password reset and role change (0.21.0)',
    'app.admin.demoteConfirm': 'admin password reset and role change (0.21.0)',
    'app.admin.setPassword': 'admin password reset and role change (0.21.0)',
    'app.admin.setPasswordTitle': 'admin password reset and role change (0.21.0)',
    'app.admin.setPasswordHint': 'admin password reset and role change (0.21.0)',
    'app.admin.newPassword': 'admin password reset and role change (0.21.0)',
    'app.admin.suggest': 'admin password reset and role change (0.21.0)',
    'app.admin.setPasswordSave': 'admin password reset and role change (0.21.0)',
    'app.admin.passwordSet': 'admin password reset and role change (0.21.0)',
    'app.admin.passwordTooShort': 'admin password reset and role change (0.21.0)',
    'app.close': 'close control on modals (0.19.0)',
    'app.convInfo.addMemberTitle': 'add-member picker (0.19.0)',
    'call.no_answer': 'call no-answer timeout (0.19.0)',
    'chat.reply': 'replies (0.19.0)',
    'chat.reply_cancel': 'replies (0.19.0)',
    'chat.reply_gone': 'replies (0.19.0)',
    'chat.replying_to': 'replies (0.19.0)',
    'ui.sidebar.activity': 'activity center (0.17.0)',
    'activity.title': 'activity center (0.17.0)',
    'activity.empty': 'activity center (0.17.0)',
    'activity.react': 'activity center (0.17.0)',
    'activity.missed_voice': 'activity center (0.17.0)',
    'activity.missed_video': 'activity center (0.17.0)',
    'sys.call_missed_voice': 'activity center (0.17.0)',
    'sys.call_missed_video': 'activity center (0.17.0)',
    'sys.call_noanswer_voice': 'activity center (0.17.0)',
    'sys.call_noanswer_video': 'activity center (0.17.0)',
    'app.conn.lost': 'connection warning (0.15.0)',
    'app.eco.label': 'efficiency mode (0.15.0)',
    'app.eco.hint': 'efficiency mode (0.15.0)',
    'app.eco.on': 'efficiency mode (0.15.0)',
    'app.eco.off': 'efficiency mode (0.15.0)',
    'call.eco_note_one': 'efficiency mode (0.15.0)',
    'call.eco_note_other': 'efficiency mode (0.15.0)',
    'call.eco_note_self': 'efficiency mode (0.15.0)',
    'call.eco_join': 'efficiency mode (0.15.0)',
    'chat.send_failed': 'draft kept on a failed send (0.15.0)',
    'chat.unread_here': 'unread divider (0.15.0)',
    'app.lang.device': 'language switcher, added with the Farsi release',
    'app.lang.en': 'language switcher',
    'app.lang.fa': 'language switcher',
    'app.lang.laterBusy': 'language switcher: deferred while a call or recording is live',
    'app.lang.notStored': 'language switcher: private mode cannot persist the choice',
    'app.profile.language': 'language switcher label',
    'chat.react': 'reactions feature (0.7.0), added after the baseline',
    'chat.forward': 'forward feature (0.8.0)',
    'chat.fwd_from': 'forward feature (0.8.0)',
    'chat.fwd_title': 'forward feature (0.8.0)',
    'chat.fwd_done': 'forward feature (0.8.0)',
    'chat.download': 'save-file feature (0.8.0)',
    'app.notif.label': 'notifications (0.8.0)',
    'app.notif.hint': 'notifications (0.8.0)',
    'app.notif.enable': 'notifications (0.8.0)',
    'app.notif.enabled': 'notifications (0.8.0)',
    'app.notif.blocked': 'notifications (0.8.0)',
    'app.notif.unsupported': 'notifications (0.8.0)',
    'ui.sidebar.install': 'PWA install button (0.9.0)',
    'ui.call.flip': 'rear-camera switch (0.10.0)',
    'call.swap': 'swap main/PiP view (0.10.0)',
    'call.no_other_camera': 'rear-camera switch (0.10.0)',
    'sys.call_video': 'call duration log (0.10.0)',
    'sys.call_voice': 'call duration log (0.10.0)',
    'chat.cant_play': 'unplayable-format fallback (0.14.1)',
    'chat.close': 'lightbox close button (0.11.0)',
    'chat.sent': 'read receipts (0.11.0)',
    'chat.seen': 'read receipts (0.11.0)',
    'chat.seen_by': 'read receipts (0.11.0)',
    'chat.edit': 'message editing (0.11.0)',
    'chat.edit_cancel': 'message editing (0.11.0)',
    'chat.edit_save': 'message editing (0.11.0)',
    'chat.caption_placeholder': 'file captions (0.12.0)',
    'chat.caption_send': 'file captions (0.12.0)',
    'chat.caption_title': 'file captions (0.12.0)',
    'chat.drop_here': 'drag and drop (0.12.0)',
    'chat.no_folders': 'drag and drop (0.12.0)',
    'chat.filter_image': 'attachment filter (0.13.0)',
    'chat.filter_video': 'attachment filter (0.13.0)',
    'chat.filter_audio': 'attachment filter (0.13.0)',
    'chat.filter_voice': 'attachment filter (0.13.0)',
    'chat.filter_videomsg': 'attachment filter (0.13.0)',
    'chat.filter_docs': 'attachment filter (0.13.0)',
    'chat.filter_from': 'attachment filter (0.13.0)',
    'chat.filter_to': 'attachment filter (0.13.0)',
    'chat.filter_clear': 'attachment filter (0.13.0)',
    'chat.filter_empty': 'attachment filter (0.13.0)',
    'ui.chat.filter': 'attachment filter (0.13.0)',
    'chat.del_confirm_ask': 'deletion consent (0.14.0)',
    'chat.del_asked': 'deletion consent (0.14.0)',
    'chat.del_pending': 'deletion consent (0.14.0)',
    'chat.del_asks': 'deletion consent (0.14.0)',
    'chat.del_allow': 'deletion consent (0.14.0)',
    'chat.del_keep': 'deletion consent (0.14.0)',
    'chat.del_denied': 'deletion consent (0.14.0)',
    'chat.too_many_files': 'drag and drop (0.12.0)',
};

const en = fs.readFileSync('public/js/i18n/en.js', 'utf8');
const dict = {};
for (const m of en.matchAll(/^\s{4}"((?:[^"\\]|\\.)*)":\s*"((?:[^"\\]|\\.)*)",$/gm)) {
    dict[JSON.parse('"' + m[1] + '"')] = JSON.parse('"' + m[2] + '"');
}

const JS = ['app', 'core', 'chat', 'calls', 'avatar', 'notify', 'install'].map((f) => 'public/js/' + f + '.js');
let fail = 0;
const ok = (l) => console.log('  PASS ' + l);
const bad = (l, d) => { fail++; console.log('  FAIL ' + l + (d ? '\n        ' + d : '')); };

console.log('dictionary: ' + Object.keys(dict).length + ' keys\n');

/* 1 — referenced keys resolve. Keys reach t() through ternaries and lookup
   tables as well as literals, so collect every dotted-string literal. */
const used = new Set();
const KEYLIKE = /['"]([a-z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+)['"]/g;
for (const file of [...JS, ...SERVER_FILES]) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(KEYLIKE)) {
        if (m[1] in dict || (m[1] + '_one') in dict) used.add(m[1]);
    }
}
for (const m of fs.readFileSync('public/index.html', 'utf8')
    .matchAll(/data-i18n(?:-title|-placeholder|-aria-label)?="([^"]+)"/g)) used.add(m[1]);

const unresolved = [...used].filter((k) => !(k in dict) && !((k + '_one') in dict));
if (unresolved.length) bad('all referenced keys resolve', unresolved.join(', '));
else ok('all ' + used.size + ' referenced keys resolve in en.js');

const unused = Object.keys(dict).filter((k) => {
    const base = k.replace(/_(one|other)$/, '');
    return !used.has(k) && !used.has(base);
});
if (unused.length) bad(unused.length + ' key(s) defined but never referenced', unused.join(', '));
else ok('no unused keys');

/* 2 — trace values to the original English, ignoring whitespace so a sentence
   split across concatenated source lines still matches.

   This one needs git history, which not every checkout has: a source tarball has
   no .git at all, and CI often clones with --depth 1. Those cases SKIP the check
   rather than failing it — an unreadable baseline is not evidence of a bad
   translation, and failing there would teach people to ignore the suite. */
let original = '';
if (BASELINE_REF) {
    for (const f of [...JS, ...SERVER_FILES, 'public/index.html']) {
        // A file added since the baseline simply has no original to trace to.
        try { original += cp.execSync('git show ' + BASELINE_REF + ':' + f, { encoding: 'utf8', maxBuffer: 1 << 24, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { }
    }
}
const squash = (s) => s.replace(/\s+/g, '');
const originalSquashed = squash(original);
const canTrace = originalSquashed.length > 0;

const untraced = [];
let recombinedCount = 0;
let newCount = 0;
if (!canTrace) {
    console.log('  SKIP tracing values to the original English — no git history here'
        + (BASELINE_REF ? '' : ' (baseline commit not found)'));
} else {
    for (const [key, val] of Object.entries(dict)) {
        if (key in RECOMBINED) { recombinedCount++; continue; }
        if (key in NEW_SINCE_BASELINE) { newCount++; continue; }
        const parts = val.split(/\{\w+\}/).map((s) => s.trim()).filter((s) => s.length >= 4);
        if (!parts.length) continue;
        if (!parts.every((p) => originalSquashed.includes(squash(p)))) {
            untraced.push(key + ' = ' + JSON.stringify(val));
        }
    }
    if (untraced.length) bad('every value traces to the original English', untraced.join('\n        '));
    else ok('every checkable value traces to the English at ' + BASELINE_REF.slice(0, 7)
        + ' (' + recombinedCount + ' recombinations, ' + newCount + ' new keys, both documented)');
}

/* 2b — every translated dictionary must match English key-for-key and
   slot-for-slot. A dropped slot renders a hole where a name should be. */
const parseDict = (file) => {
    const src = fs.readFileSync(file, 'utf8');
    const d = {};
    for (const m of src.matchAll(/^\s{4}"((?:[^"\\]|\\.)*)":\s*"((?:[^"\\]|\\.)*)",$/gm)) {
        d[JSON.parse('"' + m[1] + '"')] = JSON.parse('"' + m[2] + '"');
    }
    return d;
};
const slotsOf = (v) => [...v.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

for (const lang of ['fa']) {
    const other = parseDict('public/js/i18n/' + lang + '.js');
    if (!Object.keys(other).length) { console.log('  NOTE ' + lang + '.js is empty — English fallback applies'); continue; }

    const missing = Object.keys(dict).filter((k) => !(k in other));
    const extra = Object.keys(other).filter((k) => !(k in dict));
    const slotBad = Object.keys(dict).filter((k) => k in other && slotsOf(dict[k]) !== slotsOf(other[k]))
        .map((k) => k + ' en{' + slotsOf(dict[k]) + '} ' + lang + '{' + slotsOf(other[k]) + '}');
    // Farsi uses ک U+06A9 and ی U+06CC; the Arabic ك U+0643 / ي U+064A look
    // almost identical but break search, sorting and some fonts.
    const arabicForms = Object.entries(other).filter(([, v]) => /[كية]/.test(v)).map(([k]) => k);

    if (missing.length) bad(lang + '.js covers every English key', missing.length + ' missing: ' + missing.join(', '));
    else ok(lang + '.js covers all ' + Object.keys(dict).length + ' English keys');
    if (extra.length) bad(lang + '.js has no keys English lacks', extra.join(', '));
    if (slotBad.length) bad(lang + '.js preserves every slot', slotBad.join('\n        '));
    else ok(lang + '.js preserves every {slot}');
    if (arabicForms.length) bad(lang + '.js uses Farsi letter forms', 'Arabic ك/ي/ة in: ' + arabicForms.join(', '));
    else ok(lang + '.js uses Farsi ک/ی throughout');
}

/* 2c — direction. A notification, and a box with dir="auto", run the way of the
   first letter in them. A text that begins with somebody's name would turn
   around whenever that name is in the other script, and a Farsi text that begins
   with a Latin word always would. Such a text starts with its own language's
   mark. Letters between isolates do not count, and a text without a letter of
   its own has no direction to keep, except the "name: " in front of a message. */
const OWN = { en: { mark: '\u200e', letter: /[A-Za-z]/ }, fa: { mark: '\u200f', letter: /[\u0600-\u06ff]/ } };
const unmarked = (lang, texts) => Object.entries(texts).filter(([key, val]) => {
    const text = val.replace(/[\u2066-\u2068][^\u2069]*\u2069/g, '');
    const [first] = text.replace(/\{(?!(?:name|names|actor)\})\w+\}/g, '').match(/\{\w+\}|\p{L}/u) || [''];
    const turns = first.startsWith('{') || (lang === 'fa' && /[A-Za-z]/.test(first));
    const own = OWN[lang].letter.test(text.replace(/\{\w+\}/g, '')) || key === 'app.preview.prefixName';
    return turns && own && !val.startsWith(OWN[lang].mark);
}).map(([key]) => key);

// 2d — the middle dot looks like the Farsi zero, so it keeps away from numbers.
{
    const theirs = '(?:name|names|title|username|brand|label|caption)';
    const beside = new RegExp(`\\{(?!${theirs}\\})\\w+\\}\\s*·|·\\s*\\{(?!${theirs}\\})\\w+\\}|[0-9۰-۹]\\s*·|·\\s*[0-9۰-۹]`);
    const dots = Object.entries(parseDict('public/js/i18n/fa.js')).filter(([, v]) => beside.test(v)).map(([k]) => k);
    if (dots.length) bad('fa.js has no middle dot beside a number', dots.join(', '));
    else ok('fa.js has no middle dot beside a number');
}

for (const [file, lang, texts] of [
    ['en.js', 'en', dict],
    ['fa.js', 'fa', parseDict('public/js/i18n/fa.js')],
    ['the Windows app\'s Farsi', 'fa', require(process.cwd() + '/apps/desktop/strings.js').STRINGS.fa],
]) {
    const missing = unmarked(lang, texts);
    if (missing.length) bad(file + ' keeps its direction around a name', 'no mark in front of: ' + missing.join(', '));
    else ok(file + ' keeps its direction around a name');
}

/* 3 — no t() at module scope */
const modScope = [];
for (const f of JS) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        if (/^(const|let|var|export)\b.*\bt\(/.test(line)) modScope.push(f + ':' + (i + 1) + '  ' + line.trim().slice(0, 70));
    });
}
modScope.length ? bad('no t() at module scope', modScope.join('\n        ')) : ok('no t() called at module scope');

/* 4 — nothing shadows t */
const shadows = [];
for (const f of JS) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        if (/\b(?:const|let|var)\s+t\s*[=;]|\bfor\s*\(\s*(?:const|let)\s+t\b|\(\s*t\s*[,)]\s*=>/.test(line)) {
            shadows.push(f + ':' + (i + 1) + '  ' + line.trim().slice(0, 70));
        }
    });
}
shadows.length ? bad('nothing shadows the imported t()', shadows.join('\n        ')) : ok('nothing shadows the imported t()');

console.log('\n' + (fail === 0 ? 'ALL CHECKS PASS' : fail + ' CHECK(S) FAILED'));
process.exit(fail === 0 ? 0 : 1);
