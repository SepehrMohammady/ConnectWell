'use strict';
// ConnectWell — minimal private messenger. Author: Sepehr Mohammady.
// One Node process: static app + REST API + WebSocket hub, SQLite storage.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const config = require('./lib/config');
const api = require('./lib/api');
const files = require('./lib/files');
const { initWs } = require('./lib/ws');

// Last-resort guards: this is a single always-on process serving every user, so
// a stray async error (bad stream, driver fault) should be logged, not fatal.
process.on('uncaughtException', (err) => console.error('uncaughtException:', err));
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');

const B = config.BASE_PATH;
const wsOrigin = config.PUBLIC_ORIGIN.replace(/^http/, 'ws');

app.use(B, (req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.set('Content-Security-Policy', [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' blob: data:",
        "media-src 'self' blob:",
        `connect-src 'self' ${wsOrigin} ws://localhost:${config.PORT} ws://127.0.0.1:${config.PORT}`,
        "object-src 'none'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
    ].join('; '));
    next();
});

app.get(B, (req, res, next) => {
    // Express matches "/connectwell" AND "/connectwell/" here; only redirect
    // the slashless form, otherwise this would loop forever.
    const url = req.originalUrl;
    if (url === B || url.startsWith(B + '?')) return res.redirect(301, B + '/');
    next();
});
// The Android app's Digital Asset Links (config.js explains): published only
// when the app's identity is configured, and built once, since it only ever
// changes with the configuration.
if (config.ANDROID_APP_ID.length && config.ANDROID_CERT_SHA256.length) {
    const assetLinks = Buffer.from(JSON.stringify(config.ANDROID_APP_ID.map((pkg) => ({
        relation: ['delegate_permission/common.handle_all_urls'],
        target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: config.ANDROID_CERT_SHA256 },
    })), null, 2) + '\n');
    app.get(B + '/.well-known/assetlinks.json', (req, res) => {
        res.set('Content-Type', 'application/json');
        res.set('Cache-Control', 'public, max-age=3600');
        res.send(assetLinks);
    });
}
// With an Android app, the web app's manifest names it, which lets a page ask
// the browser whether it is installed (getInstalledRelatedApps) and stop
// offering it. prefer_related_applications stays false, so the browser still
// offers to install the web app itself to anyone who does not want the app.
if (config.ANDROID_APP_ID.length) {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'manifest.webmanifest'), 'utf8'));
    manifest.related_applications = config.ANDROID_APP_ID.map((id) => ({ platform: 'play', id }));
    manifest.prefer_related_applications = false;
    const body = Buffer.from(JSON.stringify(manifest, null, 4) + '\n');
    app.get(B + '/manifest.webmanifest', (req, res) => {
        res.set('Content-Type', 'application/manifest+json');
        res.set('Cache-Control', 'no-cache');
        res.send(body);
    });
}

// The app icon's old file names, answered with today's picture. A deploy adds
// and replaces files but never deletes any, so the old pictures are still on
// the server, and some devices keep asking for them for a while: a phone whose
// service worker has not updated since, or a browser holding the old manifest.
const RENAMED_ICONS = { 'icon-192.png': 'icon-wash-192.png', 'icon-512.png': 'icon-wash-512.png' };
for (const [old, now] of Object.entries(RENAMED_ICONS)) {
    app.get(B + '/' + old, (req, res) => {
        res.set('Cache-Control', 'public, max-age=86400');
        res.sendFile(path.join(__dirname, 'public', now));
    });
}

app.use(B + '/api', api);
app.use(B, express.static(path.join(__dirname, 'public'), {
    setHeaders(res, filePath) {
        // Filenames are not fingerprinted, so HTML, CSS and JS must revalidate on
        // every load. Caching them for a fixed window lets a fresh index.html pair
        // with a stale stylesheet, which renders a visibly broken UI. ETags keep
        // revalidation cheap (304, no body). Images change rarely, and when they
        // do they arrive under a new name, so they can sit in the cache.
        if (/\.(html|css|js|webmanifest)$/.test(filePath)) {
            res.set('Cache-Control', 'no-cache');
        } else {
            res.set('Cache-Control', 'public, max-age=86400');
        }
        // An SVG is a document with a policy of its own. favicon.svg needs its
        // inline style (the dark-mode colour) and its embedded picture, and
        // nothing else. Under the app's policy a browser that applies it to
        // the icon would drop the style.
        if (filePath.endsWith('.svg')) {
            res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
        }
    },
}));
app.use(B, (req, res) => res.status(404).type('text').send('Not found'));

app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error('server error:', err);
    res.status(status).json({ error: status < 500 && err.expose !== false ? err.message : 'Server error' });
});

const server = http.createServer(app);
initWs(server);
server.listen(config.PORT, config.HOST, () => {
    console.log(`ConnectWell v${require('./package.json').version} on http://${config.HOST}:${config.PORT}${B}/`);
});

// Pending deletion requests expire rather than lingering. Requests are also
// expired lazily wherever they are read, because a deploy restarts this timer.
{
    const deletions = require('./lib/deletions');
    const sweep = () => { try { deletions.expireDue(); } catch (err) { console.error('deletion sweep:', err); } };
    setTimeout(sweep, 20_000).unref();
    setInterval(sweep, 3600_000).unref();
}

// Shared-file retention. Runs on a timer, well after boot so a restart storm
// cannot stack sweeps. unref() so it never holds the process open, and every
// call is wrapped: housekeeping must not be able to take the server down.
if (config.STORAGE_SWEEP_MS > 0) {
    const storage = require('./lib/storage');
    const run = () => {
        Promise.resolve()
            .then(() => storage.sweep({ trigger: 'timer' }))
            .catch((err) => console.error('storage sweep failed:', err));
    };
    setTimeout(run, 30_000).unref();
    setInterval(run, config.STORAGE_SWEEP_MS).unref();
    console.log('storage: retention active — '
        + `${config.FILE_RETENTION_DAYS} day age limit, `
        + `backstop ${Math.round(config.STORAGE_HIGH_BYTES / 1024 ** 3)}→`
        + `${Math.round(config.STORAGE_LOW_BYTES / 1024 ** 3)} GB, `
        + (config.PURGE_ENABLED ? 'DELETION ENABLED' : 'dry run only'));
}
