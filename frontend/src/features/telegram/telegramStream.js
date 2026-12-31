// The page's half of /tg/<file>: the service worker (public/sw.js) asks an open page for the bytes,
// because the page holds the Telegram connection.
import { playable, readRange } from "./blockReader";
import { noteRead } from "./readStatus";
import { pause } from "./steadyTimer";

const KEEP_AWAKE_MS = 10_000; // browsers stop a quiet service worker after about 30 seconds
const START_MS = 60_000; // for a download to begin once the browser was told about it

export const streamUrl = (fileId) => `/tg/${encodeURIComponent(fileId)}`;
export const canStream = () => Boolean(navigator.serviceWorker?.controller);

// Where files are read from, by what their ids start with ("" is Telegram):
// { has(id), open(id), reason(error) }
const sources = new Map();
const sourceOf = (id) => {
    for (const [prefix, source] of sources) if (prefix && id.startsWith(prefix)) return source;
    return sources.get("");
};
const saving = new Map(); // this page's downloads by their id

async function answer({ fileId, download, v }, port) {
    const source = sourceOf(fileId);
    const job = download && saving.get(download);
    // Finding a video's playing order can take longer than a page that isn't there is waited for
    if (v >= 2) port.postMessage({ wait: true });
    const fail = (error) => {
        const reason = source.reason(error);
        if (job) job.failed(new Error(reason));
        else noteRead(fileId, reason);
        port.postMessage({ error: reason });
    };
    const abort = new AbortController();
    let file;
    let view;
    try {
        file = await source.open(fileId);
        // A download gets the file exactly as it's stored
        view = job ? { size: file.size, read: (start, end, { signal }) => readRange(file, start, end, { signal, background: true }) } : await playable(file);
    }
    catch (error) {
        fail(error);
        return;
    }
    let pieces = null;
    let open = true;
    const finish = () => {
        if (!open) return;
        open = false;
        abort.abort();
        job?.signal.removeEventListener("abort", onCancel);
        port.close();
    };
    const onCancel = () => {
        port.postMessage({ error: "Cancelled" });
        finish();
    };
    if (job?.signal.aborted) return void onCancel();
    job?.signal.addEventListener("abort", onCancel);
    const keepAwake = async () => {
        while (open) {
            await pause(KEEP_AWAKE_MS);
            if (open) navigator.serviceWorker.controller?.postMessage({ type: "awake" });
        }
    };
    let sent = 0;
    port.onmessage = async ({ data }) => {
        if (data.type === "read") {
            pieces = view.read(data.start, data.end, { signal: abort.signal });
            job?.started(data.start);
            keepAwake();
        }
        else if (data.type === "next") {
            try {
                await job?.gate();
                const { value, done } = await pieces.next();
                if (!open) return;
                if (done) {
                    port.postMessage({ done: true });
                    finish();
                    job?.finished();
                    return;
                }
                if (!job) noteRead(fileId);
                sent += value.length;
                const bytes = value.slice().buffer; // its own copy, so it can be handed over whole
                port.postMessage({ bytes }, [bytes]);
                job?.progress(sent);
            }
            catch (error) {
                if (open) fail(error);
                finish();
            }
        }
        else if (data.type === "stop") {
            finish();
            job?.failed(Object.assign(new Error("Stopped in the browser's downloads."), { name: "AbortError" }));
        }
    };
    port.postMessage({ file: { name: file.name, size: view.size, mime: file.mime } });
}

let listening = false;
/** Starts answering the service worker for a kind of file. */
export function serveSource(prefix, source) {
    sources.set(prefix, source);
    if (listening || !navigator.serviceWorker) return;
    listening = true;
    navigator.serviceWorker.addEventListener("message", (event) => {
        const port = event.ports[0];
        const data = event.data;
        if (data?.type !== "tg-open" || !port) return;
        // A page that can't (or didn't start this download) passes, so another open tab can answer
        const mine = !data.download || saving.has(data.download);
        if (mine && sourceOf(data.fileId)?.has(data.fileId)) answer(data, port);
        else port.postMessage({});
    });
    navigator.serviceWorker.startMessages?.();
}

/**
 * Saves a file with the browser's own downloader, straight to disk. Resolves when all of it was
 * handed over; rejects when it failed, with an AbortError when it was cancelled.
 * `onProgress(done, total)`; `onControls({ pause, resume })` once it runs.
 */
export async function saveToDisk(fileId, { signal, onProgress, onControls }) {
    const file = await sourceOf(fileId).open(fileId); // says what's wrong here; the hidden frame couldn't
    signal.throwIfAborted();
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    // A hidden frame, because browsers don't show <a download> to the service worker
    const frame = document.createElement("iframe");
    frame.hidden = true;
    let held = null; // a promise while paused
    let release = null;
    let startTimer;
    const resume = () => { release?.(); held = null; release = null; };
    try {
        await new Promise((resolve, reject) => {
            startTimer = setTimeout(() => reject(new Error("The browser didn't start this download. Reload the page and try again.")), START_MS);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            let start = 0;
            saving.set(id, {
                signal,
                gate: () => held,
                started: (from) => { start = from; clearTimeout(startTimer); },
                progress: (sent) => onProgress?.(start + sent, file.size),
                finished: resolve,
                failed: reject,
            });
            onControls?.({ pause: () => { held ??= new Promise((done) => { release = done; }); }, resume });
            frame.src = `${streamUrl(fileId)}?download=${id}`;
            document.body.append(frame);
        });
    }
    finally {
        clearTimeout(startTimer);
        resume();
        saving.delete(id);
        setTimeout(() => frame.remove(), 60_000);
    }
}
