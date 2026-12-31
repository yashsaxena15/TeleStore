// The page's half of /tg/<file id>: the service worker (public/sw.js) asks an open page for the
// bytes, because the page holds the Telegram connection.
import { openFile, readRange } from "./telegramFiles";
import { noteRead } from "./mediaSource";
import { friendly, isReady } from "./telegramClient";

const KEEP_AWAKE_MS = 10_000; // browsers stop a quiet service worker after about 30 seconds

export const streamUrl = (fileId, { download = false } = {}) => `/tg/${encodeURIComponent(fileId)}${download ? "?download=1" : ""}`;
export const canStream = () => Boolean(navigator.serviceWorker?.controller);

async function answer({ fileId }, port) {
    let file;
    try {
        file = await openFile(fileId);
    }
    catch (error) {
        noteRead(fileId, friendly(error));
        port.postMessage({ error: friendly(error) });
        return;
    }
    let pieces = null;
    let awake = null;
    const abort = new AbortController();
    const finish = () => {
        clearInterval(awake);
        abort.abort();
        port.close();
    };
    port.onmessage = async ({ data }) => {
        if (data.type === "read") {
            pieces = readRange(file, data.start, data.end, { signal: abort.signal });
            awake = setInterval(() => navigator.serviceWorker.controller?.postMessage({ type: "awake" }), KEEP_AWAKE_MS);
        }
        else if (data.type === "next") {
            try {
                const { value, done } = await pieces.next();
                if (done) {
                    port.postMessage({ done: true });
                    finish();
                    return;
                }
                noteRead(fileId);
                const bytes = value.slice().buffer; // its own copy, so it can be handed over whole
                port.postMessage({ bytes }, [bytes]);
            }
            catch (error) {
                if (!abort.signal.aborted) {
                    noteRead(fileId, friendly(error));
                    port.postMessage({ error: friendly(error) });
                }
                finish();
            }
        }
        else if (data.type === "stop") finish();
    };
    port.postMessage({ file: { name: file.name, size: file.size, mime: file.mime } });
}

let started = false;
/** Starts answering the service worker (once per page). */
export function serveStreams() {
    if (started || !navigator.serviceWorker) return;
    started = true;
    navigator.serviceWorker.addEventListener("message", (event) => {
        const port = event.ports[0];
        if (event.data?.type !== "tg-open" || !port) return;
        // A page without Telegram passes, so another open tab can answer
        if (isReady()) answer(event.data, port);
        else port.postMessage({});
    });
    navigator.serviceWorker.startMessages?.();
}

/** Saves a file with the browser's own downloader (straight to disk). A hidden frame, because
 *  browsers don't show <a download> to the service worker. */
export async function download(fileId) {
    await openFile(fileId); // says what's wrong here; the hidden frame couldn't
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.src = streamUrl(fileId, { download: true });
    document.body.append(frame);
    setTimeout(() => frame.remove(), 10 * 60_000);
}
