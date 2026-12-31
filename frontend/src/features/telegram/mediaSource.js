// Where files play, open, download from and upload to: straight from (or to) Telegram, or through
// the server.
// The rule: never the server without the person knowing. When Telegram can't be used they are asked;
// kinds that can't come straight from Telegram yet use the server, and the player or Transfers says so.
import { hasSavedLogins } from "./telegramLogins";
import { streamUrl } from "./telegramStream";

const KEY = "telestore_play_from"; // "server" once chosen for this browser; otherwise Telegram
let serverForNow = false; // "Use server" without "Remember": until the page is reloaded

export const playsFromServer = () => localStorage.getItem(KEY) === "server";
export function setPlaysFromServer(on) {
    serverForNow = false;
    if (on) localStorage.setItem(KEY, "server");
    else localStorage.removeItem(KEY);
}
export const serverUntilReload = () => { serverForNow = true; };

// What browsers play as it is; the rest (MKV, AVI, MOV…) needs the server's conversion
const PLAYABLE = new Set(["mp4", "m4v", "webm", "mp3", "ogg", "opus", "wav", "m4a", "aac", "flac"]);
const NOT_THERE = /^\/?(vault|telegram inbox|inbox)(\/|$)/i; // the vault's lock is the server's; the Inbox isn't in the channel

/** Is [item] one of the person's own files, kept in their storage channel (as far as this page knows)? */
export const isInChannel = (item) => Boolean(item?.id && item.type !== "folder" && !item.is_cloud && !item.is_vault && !NOT_THERE.test(item.file_path || ""));

/** Can [media] ({ url, fileName, fileItem }) come straight from Telegram at all? */
export function canBeDirect(media) {
    if (!isInChannel(media?.fileItem) || !media.url || media.url.startsWith("blob:")) return false;
    return PLAYABLE.has((media.fileName || media.name || media.fileItem.name || "").split(".").pop().toLowerCase());
}

const within = (ms, work, message) => {
    let timer;
    return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
};

/** The service worker hands the bytes to the player or the browser's downloads. False where the site runs without one. */
async function workerReady() {
    const workers = navigator.serviceWorker;
    if (!workers || !(await workers.getRegistration())) return false;
    if (workers.controller) return true;
    await within(3000, new Promise((resolve) => { workers.addEventListener("controllerchange", resolve, { once: true }); }),
        "Reload this page once, then it can come straight from Telegram.");
    return true;
}

// Only a site that's set up with its service worker offers Telegram (not a plain http:// address)
const isSetUp = async () => Boolean(await navigator.serviceWorker?.getRegistration());

/** Tries `reach(telegramFiles)`: { direct: true }, { direct: false } (only the server can, or the
 *  server was chosen), or { ask: true, signIn, error }. */
async function tryTelegram(reach, patience, ready = isSetUp) {
    if (serverForNow || playsFromServer()) return { direct: false };
    try {
        if (!(await ready())) return { direct: false };
        if (!hasSavedLogins()) return { ask: true, signIn: true };
        const [files, { getState, friendly }] = await Promise.all([import("./telegramFiles"), import("./telegramClient")]);
        try {
            await within(patience, reach(files), "Telegram didn't answer. It may be blocked on this network.");
        }
        catch (error) {
            if (error.notDirect || getState().status === "unlinked") return { direct: false };
            const signIn = getState().status === "signedOut";
            return { ask: true, signIn, error: signIn ? getState().error : friendly(error) };
        }
        files.serveTelegram();
        return { direct: true };
    }
    catch (error) {
        return { ask: true, signIn: false, error: error.message };
    }
}
/** For players and downloads, which get the bytes through the service worker. */
const lookInTelegram = (fileId, patience) => tryTelegram((files) => files.openFile(fileId), patience, workerReady);

/** Playing [media] through the server; `url` is set when it needs another address than its own. */
export async function serverSource(media) {
    const source = { status: "play", direct: false };
    try {
        if (!canStreamHere()) return source;
        const { orderedThroughServer } = await import("./serverFiles");
        const url = await orderedThroughServer(media);
        return url ? { ...source, url } : source;
    }
    catch {
        return source;
    }
}
const canStreamHere = () => Boolean(navigator.serviceWorker?.controller);

/** → { status: "play", direct, url? } or { status: "ask", signIn, error } */
export async function resolveSource(media, { patience = 15_000 } = {}) {
    const found = await lookInTelegram(media.fileItem.id, patience);
    if (found.ask) return { status: "ask", signIn: found.signIn, error: found.error };
    return found.direct ? { status: "play", direct: true, url: streamUrl(media.fileItem.id) } : serverSource(media);
}

/** Where to download [item] from → { from: "telegram" | "server" } or { ask: true, signIn, error } */
export async function resolveDownload(item, { patience = 15_000 } = {}) {
    if (!isInChannel(item) || window.__TAURI__) return { from: "server" };
    const found = await lookInTelegram(item.id, patience);
    return found.ask ? found : { from: found.direct ? "telegram" : "server" };
}

/** Where to open [item] (a photo or a document, read whole by this page) from; the same answers as resolveDownload. */
export async function resolveWhole(item, { patience = 15_000 } = {}) {
    if (!isInChannel(item) || window.__TAURI__) return { from: "server" };
    const found = await tryTelegram((files) => files.openFile(item.id), patience);
    return found.ask ? found : { from: found.direct ? "telegram" : "server" };
}

/** Where a new file for the folder `path` is sent; the same answers as resolveDownload. */
export async function resolveUpload(path, { patience = 20_000 } = {}) {
    if (NOT_THERE.test(path || "") || window.__TAURI__) return { from: "server" };
    const found = await tryTelegram((files) => files.reachChannel(), patience);
    return found.ask ? found : { from: found.direct ? "telegram" : "server" };
}
