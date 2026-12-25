// Pictures for notifications, drawn on the device: a person as a round face (their
// photo, or their initials on their colour, as in the app), and a photo someone
// sent, made small enough to hand to the system. Both come back as data: URLs,
// or null when they cannot be drawn, and the caller then shows less.
//
// A classic script on purpose: the service worker loads it with importScripts and
// the page with import, and all it does is set globalThis.cwNoticeArt. No exports,
// no imports, nothing that runs before it is called.
(() => {
    const FACE_PX = 192;
    const PICTURE_PX = 1024;              // longest side
    const MAX_FILE = 10 * 1024 * 1024;    // the server only names smaller files
    const MAX_PIXELS = 4096 * 4096;       // decoded, that is 64 MB at most
    const HEAD_BYTES = 256 * 1024;        // enough to find a JPEG's size past its metadata

    // The app's own rules (public/js/core.js), so a face in a notification is the
    // face in the conversation list.
    function initials(name) {
        const clean = String(name || '').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
        const parts = clean.split(/\s+/).filter(Boolean);
        if (!parts.length) return '?';
        const first = Array.from(parts[0])[0] || '';
        const second = parts[1] ? (Array.from(parts[1])[0] || '') : '';
        return (first + second).toLocaleUpperCase();
    }

    function hueFor(str) {
        let x = 0;
        for (const c of String(str)) x = (x * 31 + c.codePointAt(0)) % 360;
        return x;
    }

    function canvas(w, h) {
        if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
        if (typeof document === 'object' && document.createElement) {
            const c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            return c;
        }
        return null;
    }

    function encode(c, type, quality) {
        if (c.convertToBlob) return c.convertToBlob({ type, quality });
        return new Promise((resolve) => c.toBlob(resolve, type, quality));
    }

    async function dataUrl(blob) {
        if (!blob) return null;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return 'data:' + blob.type + ';base64,' + btoa(s);
    }

    // Members-only files: the request carries the session cookie.
    async function download(url, waitMs) {
        const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(waitMs) : undefined;
        const res = await fetch(url, { credentials: 'same-origin', signal });
        if (!res.ok) return null;
        const blob = await res.blob();
        return blob.size > 0 && blob.size <= MAX_FILE ? blob : null;
    }

    // The pixel size from the file's header (PNG, JPEG or WebP), read before
    // anything is decoded, so a picture too large to decode safely never is. The
    // same reading as the server's sniffImage (lib/util.js).
    function size(b) {
        const u16be = (o) => (b[o] << 8) | b[o + 1];
        const u32be = (o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
        if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
            return { w: u32be(16), h: u32be(20) };
        }
        if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
            let o = 2;
            while (o + 9 < b.length) {
                if (b[o] !== 0xff) { o += 1; continue; }
                const marker = b[o + 1];
                if (marker === 0xff) { o += 1; continue; }
                if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
                if (marker === 0xda || marker === 0xd9) return null;
                const len = u16be(o + 2);
                if (len < 2) return null;
                if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) return { w: u16be(o + 7), h: u16be(o + 5) };
                o += 2 + len;
            }
            return null;
        }
        const ascii = (from, to) => String.fromCharCode(...b.subarray(from, to));
        if (b.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
            const chunk = ascii(12, 16);
            if (chunk === 'VP8 ') return { w: (b[26] | (b[27] << 8)) & 0x3fff, h: (b[28] | (b[29] << 8)) & 0x3fff };
            if (chunk === 'VP8L') {
                const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
                return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
            }
            if (chunk === 'VP8X') {
                return { w: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1, h: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1 };
            }
        }
        return null;
    }

    async function decode(blob) {
        const head = new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer());
        const s = size(head);
        if (!s || !s.w || !s.h || s.w * s.h > MAX_PIXELS) return null;
        try {
            // Phones store a photo's rotation beside the pixels.
            return await createImageBitmap(blob, { imageOrientation: 'from-image' });
        } catch {
            return await createImageBitmap(blob);
        }
    }

    // The largest centred square of the bitmap, drawn into a square on the canvas.
    function cover(ctx, bmp, x, y, side) {
        const s = Math.min(bmp.width, bmp.height);
        ctx.drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, x, y, side, side);
    }

    async function photoBitmap(url, waitMs) {
        if (!url || typeof createImageBitmap !== 'function') return null;
        try {
            const blob = await download(url, waitMs);
            return blob ? await decode(blob) : null;
        } catch {
            return null;
        }
    }

    // A round face for `who` ({ name, photo }): the photo, or else the initials on
    // the person's colour. `badge`, a group's photo, sits small in the corner.
    // Photos still loading after `waitMs` are left out.
    async function face(who, { badge = null, waitMs = 4000 } = {}) {
        const c = canvas(FACE_PX, FACE_PX);
        const ctx = c && c.getContext('2d');
        if (!ctx) return null;
        const [photo, group] = await Promise.all([photoBitmap(who && who.photo, waitMs), photoBitmap(badge, waitMs)]);
        const r = FACE_PX / 2;
        ctx.save();
        ctx.beginPath();
        ctx.arc(r, r, r, 0, Math.PI * 2);
        ctx.clip();
        if (photo) {
            ctx.imageSmoothingQuality = 'high';
            cover(ctx, photo, 0, 0, FACE_PX);
        } else {
            const name = (who && who.name) || '';
            ctx.fillStyle = `hsl(${hueFor(name)}, 45%, 38%)`;
            ctx.fillRect(0, 0, FACE_PX, FACE_PX);
            const text = initials(name);
            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            ctx.font = `700 ${Math.round(FACE_PX * 0.38)}px system-ui, "Segoe UI", Roboto, Tahoma, sans-serif`;
            const m = ctx.measureText(text);
            const up = m.actualBoundingBoxAscent || FACE_PX * 0.27;
            const down = m.actualBoundingBoxDescent || 0;
            ctx.fillText(text, r, r + (up - down) / 2);
        }
        ctx.restore();
        if (group) {
            const br = FACE_PX * 0.21;
            const cx = FACE_PX - br;
            const cy = FACE_PX - br;
            // A clear ring keeps the two pictures apart on any background.
            ctx.globalCompositeOperation = 'destination-out';
            ctx.beginPath();
            ctx.arc(cx, cy, br + FACE_PX * 0.035, 0, Math.PI * 2);
            ctx.fill();
            ctx.globalCompositeOperation = 'source-over';
            ctx.save();
            ctx.beginPath();
            ctx.arc(cx, cy, br, 0, Math.PI * 2);
            ctx.clip();
            cover(ctx, group, cx - br, cy - br, br * 2);
            ctx.restore();
        }
        if (photo && photo.close) photo.close();
        if (group && group.close) group.close();
        return dataUrl(await encode(c, 'image/png'));
    }

    // A photo someone sent, no larger than PICTURE_PX on its longest side.
    async function picture(url, { waitMs = 8000 } = {}) {
        const bmp = await photoBitmap(url, waitMs);
        if (!bmp) return null;
        try {
            const scale = Math.min(1, PICTURE_PX / Math.max(bmp.width, bmp.height));
            const w = Math.max(1, Math.round(bmp.width * scale));
            const h = Math.max(1, Math.round(bmp.height * scale));
            const c = canvas(w, h);
            const ctx = c && c.getContext('2d');
            if (!ctx) return null;
            // JPEG has no transparency: without this a transparent PNG turns black.
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(bmp, 0, 0, w, h);
            return dataUrl(await encode(c, 'image/jpeg', 0.82));
        } finally {
            if (bmp.close) bmp.close();
        }
    }

    globalThis.cwNoticeArt = { face, picture, initials, hueFor, size };
})();
