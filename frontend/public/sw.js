// TeleStore's service worker: keeps the website itself (the page and its built /assets/ files)
// so it opens without internet, for files saved offline. It never touches API calls, downloads
// or streams: only same-origin page loads (network first, the kept page when offline) and the
// hashed /assets/ files (kept on first use; their names change with every build).
//
// It also answers /tg/<file id>: a file read straight from Telegram by an open TeleStore page
// (features/telegram/telegramStream.js), so <video>, <img> and downloads can use a plain address.
const CACHE = "telestore-shell-v1";
const PAGE = "/index.html";
// Server addresses that are never the website, even when the browser opens them as a page
const SERVER = /^\/(api|auth|user|files|folders|dl|stream|thumbnail|transfers|media|cloud|vault|webdav|archive|health|docs|openapi\.json)(\/|$)/;

self.addEventListener("install", (event) => {
    event.waitUntil(caches.open(CACHE).then((cache) => cache.add(new Request(PAGE, { cache: "reload" }))).catch(() => { }).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
    event.waitUntil(caches.keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith("telestore-shell-") && k !== CACHE).map((k) => caches.delete(k))))
        .then(() => self.clients.claim()));
});

// The page lists the /assets/ files it already loaded (before this worker took over) to keep them
self.addEventListener("message", (event) => {
    const data = event.data || {};
    if (data.type !== "keep-assets" || !Array.isArray(data.urls)) return;
    event.waitUntil(caches.open(CACHE).then(async (cache) => {
        for (const raw of data.urls) {
            try {
                const url = new URL(raw, self.location.origin);
                if (url.origin !== self.location.origin || !url.pathname.startsWith("/assets/")) continue;
                if (!(await cache.match(url.pathname))) await cache.add(url.pathname);
            }
            catch {
                // one missing file doesn't stop the rest
            }
        }
    }));
});

// ── /tg/<file id>: bytes come from an open page that is signed in to Telegram ──

// Types a browser would run as a page of this site: never shown, only downloaded
// (the same rules as the server's content_safety.py)
const ACTIVE = /^(text\/(html|xml|javascript|ecmascript|xsl)|image\/svg\+xml|multipart\/x-mixed-replace|application\/(.*\+xml|xml|(x-)?javascript|ecmascript))$/;
const SANDBOX = "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'";

/** "bytes=a-b" for a file of `size` → { start, end }, null without a range, false when it can't be met. */
function parseRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec((header || "").trim());
    if (!match || (!match[1] && !match[2])) return null;
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    return start < size && start <= end ? { start, end } : false;
}

function fileHeaders(file, download) {
    const mime = (file.mime || "").split(";")[0].trim().toLowerCase() || "application/octet-stream";
    const attach = download || ACTIVE.test(mime);
    const headers = {
        "Content-Type": mime, "Accept-Ranges": "bytes", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `${attach ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    };
    if (mime !== "application/pdf") headers["Content-Security-Policy"] = SANDBOX;
    return headers;
}

/** Asks one page something and waits for its one answer. */
const ask = (page, message, ms) => new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const giveUp = () => { port1.close(); resolve(null); };
    let timer = setTimeout(giveUp, ms);
    port1.onmessage = (event) => {
        clearTimeout(timer);
        // It's there and working on it (Telegram may make it wait first)
        if (event.data.wait) timer = setTimeout(giveUp, 180_000);
        else resolve({ answer: event.data, port: port1 });
    };
    page.postMessage(message, [port2]);
});

async function fromTelegram(event, url) {
    const fileId = decodeURIComponent(url.pathname.slice("/tg/".length));
    const pages = await self.clients.matchAll({ type: "window" });
    pages.sort((a, b) => (b.id === event.clientId) - (a.id === event.clientId)); // the page that asks, first
    let reply = null;
    for (const page of pages) {
        reply = await ask(page, { type: "tg-open", v: 2, fileId, download: url.searchParams.get("download") }, 30_000);
        if (reply?.answer.file || reply?.answer.error) break;
        reply?.port.close();
        reply = null;
    }
    if (!reply) return new Response("Open TeleStore and sign in to Telegram first.", { status: 503 });
    const { answer: { file, error }, port } = reply;
    if (error) {
        port.close();
        return new Response(error, { status: 502, headers: { "Content-Type": "text/plain" } });
    }
    const headers = fileHeaders(file, url.searchParams.has("download"));
    const range = parseRange(event.request.headers.get("range"), file.size);
    if (range === false) {
        port.close();
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.size}` } });
    }
    const { start, end } = range || { start: 0, end: file.size - 1 };
    headers["Content-Length"] = String(end - start + 1);
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${file.size}`;

    let waiting = null;
    let ended = null; // an error that came while nothing was asked for
    port.onmessage = ({ data }) => {
        if (waiting) waiting(data);
        else if (data.error) ended = data;
        waiting = null;
    };
    port.postMessage({ type: "read", start, end });
    const body = new ReadableStream({
        // One piece per ask: a paused video or a slow disk stops the reading
        async pull(controller) {
            const got = ended ?? await new Promise((resolve) => { waiting = resolve; port.postMessage({ type: "next" }); });
            if (got.bytes) return controller.enqueue(new Uint8Array(got.bytes));
            port.close();
            if (got.error) controller.error(new Error(got.error)); // the download fails instead of ending short
            else controller.close();
        },
        cancel() {
            port.postMessage({ type: "stop" });
            port.close();
        },
    }, { highWaterMark: 1 });
    return new Response(body, { status: range ? 206 : 200, headers });
}

const isHtml = (response) => (response.headers.get("content-type") || "").includes("text/html");

self.addEventListener("fetch", (event) => {
    const request = event.request;
    if (request.method !== "GET") return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;

    if (url.pathname.startsWith("/tg/")) {
        event.respondWith(fromTelegram(event, url));
        return;
    }

    // Hashed build files: from the cache when kept, else fetched and kept
    if (url.pathname.startsWith("/assets/")) {
        event.respondWith(caches.open(CACHE).then(async (cache) => {
            const kept = await cache.match(url.pathname);
            if (kept) return kept;
            const response = await fetch(request);
            if (response.ok) cache.put(url.pathname, response.clone());
            return response;
        }));
        return;
    }

    // Page loads: the network first (always the newest site), the kept page when offline
    if (request.mode === "navigate" && !SERVER.test(url.pathname)) {
        event.respondWith(fetch(request).then((response) => {
            if (response.ok && isHtml(response)) {
                const copy = response.clone();
                caches.open(CACHE).then((cache) => cache.put(PAGE, copy));
            }
            return response;
        }).catch(async () => (await caches.match(PAGE)) || Response.error()));
    }
    // Everything else (API calls, downloads, streams) goes straight to the network
});
