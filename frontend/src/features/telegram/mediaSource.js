// Where a video or a song plays from: straight from Telegram, or through the server.
// The rule: never the server without the person knowing. When Telegram can't be used they are asked;
// kinds that can't come straight from Telegram yet use the server, and the player says so.
import { hasSavedLogins } from "./telegramLogins";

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

/** Can [media] ({ url, fileName, fileItem }) come straight from Telegram at all? */
export function canBeDirect(media) {
    const item = media?.fileItem;
    if (!item?.id || item.is_cloud || item.is_vault || !media.url || media.url.startsWith("blob:")) return false;
    if (NOT_THERE.test(item.file_path || "")) return false;
    return PLAYABLE.has((media.fileName || media.name || item.name || "").split(".").pop().toLowerCase());
}

const failures = new Map(); // file id → why the last read of it from Telegram failed
/** Every read from Telegram reports here: its error, or nothing when it worked. */
export function noteRead(fileId, error) {
    if (error) failures.set(fileId, error);
    else failures.delete(fileId);
}
export const readFailure = (fileId) => failures.get(fileId);

const within = (ms, work, message) => {
    let timer;
    return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
};

/** The service worker hands the bytes to the player. False where the site runs without one. */
async function workerReady() {
    const workers = navigator.serviceWorker;
    if (!workers || !(await workers.getRegistration())) return false;
    if (workers.controller) return true;
    await within(3000, new Promise((resolve) => { workers.addEventListener("controllerchange", resolve, { once: true }); }),
        "Reload this page once, then it can play straight from Telegram.");
    return true;
}

const SERVER = { status: "play", direct: false };

/** → { status: "play", direct, url? } or { status: "ask", signIn, error } */
export async function resolveSource(media, { patience = 15_000 } = {}) {
    if (serverForNow || playsFromServer()) return SERVER;
    try {
        if (!(await workerReady())) return SERVER;
        if (!hasSavedLogins()) return { status: "ask", signIn: true };
        const [{ openFile }, { serveStreams, streamUrl }, { getState, friendly }] = await Promise.all([import("./telegramFiles"), import("./telegramStream"), import("./telegramClient")]);
        try {
            await within(patience, openFile(media.fileItem.id), "Telegram didn't answer. It may be blocked on this network.");
        }
        catch (error) {
            if (error.notDirect || getState().status === "unlinked") return SERVER;
            const signIn = getState().status === "signedOut";
            return { status: "ask", signIn, error: signIn ? getState().error : friendly(error) };
        }
        serveStreams();
        return { status: "play", direct: true, url: streamUrl(media.fileItem.id) };
    }
    catch (error) {
        return { status: "ask", signIn: false, error: error.message };
    }
}
