// This browser's own Telegram sign-in (file data goes straight between Telegram
// and the browser, not through the server).
//
// The login is kept only in this browser (IndexedDB), never sent to the TeleStore server. It stays
// when the TeleStore session ends; "Log out" asks whether to end it too. Loaded on demand: the
// Telegram library is big and most pages don't need it.
import { TelegramClient } from "@mtcute/web";
import { request } from "@/lib/api";
import authService from "@/features/auth/authService";
import { setPlaysFromServer } from "./mediaSource";
import { forgetLogin, rememberLogin, savedLogin, sessionName } from "./telegramLogins";

let state = { status: "off" }; // off | connecting | unlinked | signedOut | qr | password | checking | ready | error
const listeners = new Set();
const setState = (next) => {
    state = next;
    listeners.forEach((fn) => fn());
};
export const getState = () => state;
export const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
};

let client = null;
let account = null;
let channel = null; // the storage channel's id, once this login is known to reach it
let qrAbort = null;
let answerPassword = null;
let connecting = null;
let session = null; // the TeleStore sign-in this connection was made under

const siteSession = () => localStorage.getItem("auth_token");

const GONE = ["AUTH_KEY_UNREGISTERED", "AUTH_KEY_INVALID", "AUTH_KEY_DUPLICATED", "SESSION_REVOKED", "SESSION_EXPIRED", "USER_DEACTIVATED", "USER_DEACTIVATED_BAN"];
export const errorCode = (error) => error?.text || error?.message || String(error);
const loginGone = (error) => GONE.includes(error?.text);

export function friendly(error) {
    const text = errorCode(error);
    if (/^FLOOD_(PREMIUM_)?WAIT/.test(text)) return "Telegram asks to wait before trying again.";
    if (loginGone(error)) return "Telegram ended this browser's sign-in. Sign in to Telegram again.";
    return text;
}

const browserName = () => {
    const ua = navigator.userAgent;
    const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "browser";
    const system = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : "Linux";
    return { browser, system };
};

async function makeClient(accountId) {
    const config = await request("/direct/config", { fallback: "Couldn't start Telegram" });
    const { browser, system } = browserName();
    return new TelegramClient({
        apiId: config.api_id,
        apiHash: config.api_hash,
        storage: sessionName(accountId),
        updates: false, // only files are used; new messages aren't followed
        logLevel: 1,
        initConnectionOptions: { deviceModel: `TeleStore website (${browser})`, systemVersion: system, appVersion: "1.0" },
    });
}

const deleteSession = (accountId) => new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(sessionName(accountId));
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    // Another tab still has it open: the browser deletes it when that tab closes
    req.onblocked = () => resolve();
});

async function closeClient() {
    const old = client;
    client = null;
    channel = null;
    await old?.destroy().catch(() => { });
}

/** Removes the login from this browser (Telegram already ended it, or was asked to). */
async function dropLogin(accountId) {
    await closeClient();
    await deleteSession(accountId);
    forgetLogin(accountId);
}

const storageChannel = async () => (await request("/direct/prepare", {
    method: "POST", body: { path: "/Home", filename: "check", filesize: 1 }, fallback: "Couldn't find your storage channel",
})).chat_id;

/** Makes sure this Telegram account is in the storage channel. A fresh sign-in knows no chats, so
 *  the chat list is gone through until the channel shows up (the library then remembers it). */
async function findChannel(tg) {
    const id = await storageChannel();
    try {
        await tg.resolvePeer(id);
        return id;
    }
    catch {
        for await (const dialog of tg.iterDialogs({ archived: "keep" })) {
            if (dialog.peer.id === id) return id;
        }
    }
    return null;
}

/** Ends the login on Telegram's side; false if Telegram couldn't be reached. */
async function endLogin(tg) {
    try {
        await Promise.race([
            tg.logOut(),
            new Promise((_, reject) => { setTimeout(() => reject(new Error("Telegram didn't answer")), 10_000); }),
        ]);
        return true;
    }
    catch (error) {
        return loginGone(error);
    }
}

/** Signs a Telegram account that can't be used here out again, and says why. */
async function refuse(tg, accountId, reason) {
    const ended = await endLogin(tg);
    await dropLogin(accountId);
    setState({ status: "signedOut", error: ended ? reason : `${reason} Also remove this browser in Telegram: Settings > Devices.` });
}

/** Every sign-in and reconnect ends here: only the Telegram account linked to this TeleStore account
 *  is accepted, and only if it's in the storage channel. */
async function finish(tg, accountId) {
    setState({ status: "checking" });
    const me = await tg.getMe();
    if (String(me.id) !== accountId) {
        await refuse(tg, accountId, "This isn't the Telegram account linked to your TeleStore account. Sign in with the linked one (see Settings > Account).");
        return;
    }
    const found = await findChannel(tg);
    if (!found) {
        await refuse(tg, accountId, "Your Telegram account isn't in your TeleStore storage channel. Join the channel, then sign in again.");
        return;
    }
    channel = found;
    rememberLogin(accountId, me.displayName);
    setState({ status: "ready", name: me.displayName });
}

/** Connected, and for the person signed in to TeleStore now (they can change without a page reload). */
export const isReady = () => state.status === "ready" && session === siteSession();

/** Uses the Telegram login saved in this browser for the signed-in TeleStore account, if there is one. */
export function connect() {
    if (isReady()) return Promise.resolve();
    connecting ??= (async () => {
        setState({ status: "connecting" });
        try {
            qrAbort?.abort();
            await closeClient();
            account = null;
            session = siteSession();
            const user = await authService.getCurrentUser();
            if (!user.telegramUserId) {
                setState({ status: "unlinked", error: "Connect Telegram to your TeleStore account first (Settings > Account)." });
                return;
            }
            account = String(user.telegramUserId);
            if (!savedLogin(account)) {
                setState({ status: "signedOut" });
                return;
            }
            client = await makeClient(account);
            await finish(client, account);
        }
        catch (error) {
            if (loginGone(error)) {
                await dropLogin(account);
                setState({ status: "signedOut", error: friendly(error) });
            }
            else {
                // A dropped connection doesn't end the sign-in
                await closeClient();
                setState({ status: "error", error: friendly(error) });
            }
        }
    })().finally(() => { connecting = null; });
    return connecting;
}

/** Shows a QR code (state "qr") to scan with the phone; asks for the 2-step password if there is one. */
export async function signIn() {
    qrAbort?.abort();
    const abort = new AbortController();
    qrAbort = abort;
    setState({ status: "connecting" });
    try {
        await closeClient();
        await deleteSession(account); // a half-done sign-in is never reused
        const tg = await makeClient(account);
        if (abort.signal.aborted) return void tg.destroy();
        client = tg;
        let wrong = false;
        const me = await tg.signInQr({
            abortSignal: abort.signal,
            onUrlUpdated: (url) => { if (!abort.signal.aborted) setState({ status: "qr", url }); },
            onQrScanned: () => setState({ status: "checking" }),
            password: () => new Promise((resolve, reject) => {
                answerPassword = resolve;
                abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
                setState({ status: "password", error: wrong ? "That password isn't right. Try again." : null });
            }),
            invalidPasswordCallback: () => { wrong = true; },
        });
        rememberLogin(account, me.displayName); // from here on it can be reused after a dropped connection
        await finish(tg, account);
        if (isReady()) setPlaysFromServer(false); // signing in means wanting to use it
    }
    catch (error) {
        if (abort.signal.aborted) return;
        if (loginGone(error)) await dropLogin(account);
        await closeClient();
        setState({ status: savedLogin(account) ? "error" : "signedOut", error: friendly(error) });
    }
}

export function sendPassword(password) {
    setState({ status: "checking" });
    answerPassword?.(password);
    answerPassword = null;
}

export async function cancelSignIn() {
    qrAbort?.abort();
    await closeClient();
    setState({ status: "signedOut" });
}

/**
 * Ends the Telegram login of this browser, on Telegram's side too. If Telegram can't be reached the
 * login is still removed from this browser; returns false then (it stays in Telegram's Devices list).
 */
export async function signOut() {
    if (!isReady()) await connect();
    if (!account) throw new Error(state.error || "Couldn't check your Telegram sign-in.");
    const ended = client ? await endLogin(client) : false;
    await dropLogin(account);
    setState({ status: "signedOut" });
    return ended;
}

/** The connected client and storage channel, or an error saying to sign in. */
export async function requireTelegram() {
    if (!isReady()) await connect();
    if (!isReady()) throw new Error(state.error || "Sign in to Telegram in this browser first.");
    return { tg: client, channel };
}

/** A login Telegram ended while in use is removed, so the page asks to sign in again. */
export async function noteFailure(error) {
    if (!loginGone(error)) return;
    await dropLogin(account);
    setState({ status: "signedOut", error: friendly(error) });
}

