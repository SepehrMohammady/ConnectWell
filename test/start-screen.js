// The first second of the app is one picture handed from Android to the page: the
// same symbol, at the same size, on the same background, which the Windows app's
// window has too. The sides live in different files and languages, and nothing else
// would notice if they drifted apart. The page's own promises for that second are
// checked here as well.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const RES = ['apps', 'android', 'app', 'src', 'main', 'res'];

let fail = 0;
const check = (label, problems) => {
    if (problems.length) { fail++; console.log('  FAIL ' + label + '\n        ' + problems.join('\n        ')); }
    else console.log('  PASS ' + label);
};
const one = (text, re, what) => {
    const m = re.exec(text);
    if (!m) throw new Error('not found: ' + what);
    return m[1];
};

const css = read('public', 'app.css');
const icons = read('apps', 'icons.mjs');
const html = read('public', 'index.html');
const shell = read('apps', 'desktop', 'pages', 'shell.css');

/* 1: colours */
const palette = (name) => one(css, new RegExp(`:root\\[data-theme='${name}'\\] \\{([^}]*)\\}`), name + ' palette');
const theme = Object.fromEntries(['light', 'dark'].map((name) => [name, {
    bg: one(palette(name), /--bg: (#\w{6});/, '--bg').toLowerCase(),
    text: one(palette(name), /--text: (#\w{6});/, '--text').toLowerCase(),
}]));
// The one behind the start picture has to be written out: the manifest names it, and
// Android follows a pointer (@color/...) once, in light mode, so dark would get light.
const colors = read(...RES, 'values', 'colors.xml'), night = read(...RES, 'values-night', 'colors.xml');
const color = (xml, name) => one(xml, new RegExp(`name="${name}">([^<]+)<`), name);
const wrong = [];
for (const name of ['light', 'dark']) {
    const want = theme[name];
    const same = (where, got, expected) => { if (got.toLowerCase() !== expected) wrong.push(`${name}: ${where} is ${got}, app.css has ${expected}`); };
    same('background_' + name, color(colors, 'background_' + name), want.bg);
    same('splash_background', color(name === 'dark' ? night : colors, 'splash_background'), want.bg);
    same('theme.js', one(read('public', 'js', 'theme.js'), new RegExp(`${name}: '(#\\w{6})'`), 'BG'), want.bg);
    same('BACKGROUND in the Windows app', one(read('apps', 'desktop', 'main.js'), new RegExp(`BACKGROUND = \\{[^}]*${name}: '(#\\w{6})'`), 'BACKGROUND'), want.bg);
    same('shell.css', one(shell, name === 'dark' ? /scheme: dark\) \{\s*:root \{\s*--bg: (#\w{6});/ : /^:root \{[^}]*?--bg: (#\w{6});/m, '--bg in shell.css'), want.bg);
    same('TEXT in icons.mjs', one(icons, new RegExp(`TEXT = \\{[^}]*${name}: '(#\\w{6})'`), 'TEXT'), want.text);
}
check('one background and one ink in the page and both apps', wrong);

/* 2: the symbol */
// As written by apps/icons.mjs: 8-bit RGBA, every row unfiltered.
function png(...p) {
    const buf = fs.readFileSync(path.join(ROOT, ...p));
    const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
    const parts = [];
    for (let at = 8; at < buf.length;) {
        const len = buf.readUInt32BE(at);
        if (buf.toString('ascii', at + 4, at + 8) === 'IDAT') parts.push(buf.subarray(at + 8, at + 8 + len));
        at += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(parts));
    const inks = new Set();
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const at = y * (width * 4 + 1) + 1 + x * 4;
        if (raw[at + 3]) inks.add('#' + raw.toString('hex', at, at + 3));
    }
    return { width, height, inks: [...inks] };
}
const [w, h] = /\.logo-symbol \{ width: ([\d.]+)px; height: ([\d.]+)px; \}/.exec(css).slice(1).map(Number);
const start = /START = \{ width: ([\d.]+), height: ([\d.]+) \}/.exec(icons).slice(1).map(Number);
const odd = w === start[0] && h === start[1] ? [] : [`app.css has ${w} x ${h}, icons.mjs has ${start.join(' x ')}`];
for (const [density, scale] of Object.entries({ mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 })) {
    for (const [name, folder] of [['light', 'drawable-'], ['dark', 'drawable-night-']]) {
        const p = png(...RES, folder + density, 'splash.png');
        if (Math.abs(p.width - w * scale) > 1 || Math.abs(p.height - h * scale) > 1) odd.push(`${folder}${density} is ${p.width}x${p.height}`);
        if (p.inks.join() !== theme[name].text) odd.push(`${folder}${density} is drawn in ${p.inks.slice(0, 4).join(', ')}`);
    }
}
check('the symbol has one size and one colour in both', odd);

/* 3: every module is asked for at once */
const wanted = new Set();
(function follow(file) {
    for (const m of read('public', 'js', file).matchAll(/^(?:import|\}) ?(?:[^'";]* from )?'(\.[^']+)';/gm)) {
        const next = path.posix.join(path.posix.dirname(file), m[1]);
        if (!wanted.has(next)) { wanted.add(next); follow(next); }
    }
})('app.js');
const asked = new Set([...html.matchAll(/<link rel="modulepreload" href="js\/([^"]+)">/g)].map((m) => m[1]));
check(`index.html asks for all ${wanted.size} modules behind app.js at once`, [
    ...[...wanted].filter((f) => !asked.has(f)).map((f) => 'missing: ' + f),
    ...[...asked].filter((f) => !wanted.has(f)).map((f) => 'nothing imports: ' + f),
    ...(wanted.size < 5 ? ['found hardly any imports, so this check is broken'] : []),
]);

/* 4: the words that are there before the dictionaries */
const en = [...html.matchAll(/class="in-en">([^<]+)</g)], fa = [...html.matchAll(/class="in-fa">([^<]+)</g)];
check('the loading screen speaks both languages', [
    ...(en.length && en.length === fa.length ? [] : [`${en.length} in English, ${fa.length} in Farsi`]),
    ...fa.filter((m) => /[كي]/.test(m[1])).map((m) => 'Arabic letter forms in: ' + m[1]),
]);

/* 5: Android's start picture */
const APP = ['apps', 'android', 'app'];
const java = (name) => read(...APP, 'src', 'main', 'java', 'app', 'connectwell', 'twa', name + '.java');
// The class is only a name in an XML file. Android looks for it at the start, and
// without it the app does not open at all.
const named = one(read(...RES, 'drawable', 'start_picture.xml'), /^<app\.connectwell\.twa\.(\w+)/m, 'the class in start_picture.xml');
check('Android finds the start picture and its class', [
    ...(/SPLASH_IMAGE_DRAWABLE"\s+android:resource="@drawable\/start_picture"/.test(read(...APP, 'src', 'main', 'AndroidManifest.xml')) ? [] : ['the manifest names another picture']),
    ...(fs.existsSync(path.join(ROOT, ...APP, 'src', 'main', 'java', 'app', 'connectwell', 'twa', named + '.java')) ? [] : [`there is no ${named}.java`]),
    ...(new RegExp(`@Keep\\s+public final class ${named} `).test(java('StartSymbol')) ? [] : [`${named} has to be public and kept by the build`]),
]);
// StartPicture.java adds what the library leaves out, by knowing how the library
// works. A new version may do them itself, or differently, without any error.
const used = one(read(...APP, 'build.gradle'), /androidbrowserhelper:([\d.]+)'/, 'the library in build.gradle');
const known = one(java('StartPicture'), /androidbrowserhelper ([\d.]+\d)/, 'the library in StartPicture.java');
check('StartPicture.java was written for the library in use', used === known ? []
    : [`it knows ${known}, build.gradle has ${used}: try a start in light and in dark on a phone, then change the number`]);

console.log('\n' + (fail === 0 ? 'ALL CHECKS PASS' : fail + ' CHECK(S) FAILED'));
process.exit(fail === 0 ? 0 : 1);
