// Photos and documents read whole from Telegram into this page, shown from a blob: address.
import { mediaType } from "./mediaTypes";
import { stuckReason } from "./readStatus";

const ROOM = 150 * 1024 * 1024; // of files kept for opening them again
const ALWAYS = 6; // the newest stay whatever their size: they may be on the screen
const SILENT_MS = 25_000; // nothing arrives for this long: ask instead of waiting on

const kept = new Map(); // file id → { url, size }, the last used at the end
let keptFor = null; // the TeleStore sign-in they were read under

function forget(id) {
    URL.revokeObjectURL(kept.get(id).url);
    kept.delete(id);
}

function forgetOthers() {
    const session = localStorage.getItem("auth_token");
    if (session === keptFor) return;
    keptFor = session;
    [...kept.keys()].forEach(forget);
}

/** The address of a file read before, or undefined. */
export function wholeUrl(id) {
    forgetOthers();
    const file = kept.get(id);
    if (!file) return undefined;
    kept.delete(id);
    kept.set(id, file);
    return file.url;
}

function keep(id, blob) {
    forgetOthers();
    if (kept.has(id)) return wholeUrl(id);
    kept.set(id, { url: URL.createObjectURL(blob), size: blob.size });
    let total = [...kept.values()].reduce((sum, file) => sum + file.size, 0);
    for (const [old, { size }] of [...kept]) {
        if (total <= ROOM || kept.size <= ALWAYS) break;
        forget(old);
        total -= size;
    }
    return kept.get(id).url;
}

const TEXT = /^(txt|log|json|py|jsx?|tsx?|html?|css|sh|bash|ya?ml|xml|sql|env|ini|conf|md|markdown|csv|tsv)$/;
const SHOWN = {
    pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
    webp: "image/webp", bmp: "image/bmp", avif: "image/avif", ico: "image/x-icon",
};
/** The type a file is opened as. A blob: address belongs to this site, so nothing may run as a page
 *  of it: HTML and other code are plain text, and anything unknown is only data. */
export function safeType(name) {
    const ext = (name || "").split(".").pop().toLowerCase();
    if (TEXT.test(ext)) return "text/plain;charset=utf-8";
    const type = SHOWN[ext] || mediaType(name);
    return /^(image|video|audio)\/|^application\/pdf$/.test(type) ? type : "application/octet-stream";
}

/** Reads one of the person's own files from Telegram → its blob: address. `onProgress(done, total)`. */
export async function readWhole(item, { signal, onProgress } = {}) {
    const before = wholeUrl(item.id);
    if (before) return before;
    const session = localStorage.getItem("auth_token");
    const [{ openFile }, { readRange }] = await Promise.all([import("./telegramFiles"), import("./blockReader")]);
    const stop = new AbortController();
    const onAbort = () => stop.abort(signal.reason);
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort);
    let timer;
    const expectMore = () => {
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(new Error(stuckReason())), SILENT_MS);
    };
    try {
        expectMore();
        const file = await openFile(item.id);
        const pieces = [];
        let done = 0;
        if (file.size > 0) {
            for await (const bytes of readRange(file, 0, file.size - 1, { signal: stop.signal, keep: false })) {
                expectMore();
                pieces.push(bytes);
                done += bytes.length;
                onProgress?.(done, file.size);
            }
        }
        stop.signal.throwIfAborted();
        if (session !== localStorage.getItem("auth_token")) throw new DOMException("Signed out", "AbortError");
        return keep(item.id, new Blob(pieces, { type: safeType(item.name || file.name) }));
    }
    catch (error) {
        throw stop.signal.aborted ? stop.signal.reason : error;
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
    }
}
