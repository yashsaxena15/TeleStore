// Reading and sending the person's own files straight from this browser to Telegram.
// The server only says where a file is (/direct/locate) and saves the record of a new one
// (/direct/prepare, /direct/complete): no file data passes through it.
import { InputMedia } from "@mtcute/web";
import { request } from "@/lib/api";
import { errorCode, friendly, isReady, noteFailure, requireTelegram } from "./telegramClient";
import { mediaType } from "./mediaTypes";
import { BLOCK } from "./telegramRanges";
import { forgetBlocks } from "./blockReader";
import { requestGate } from "./requestGate";
import { noteWait } from "./readStatus";
import { serveSource } from "./telegramStream";

let files = new Map(); // file id → { name, size, mime, parts }
let filesOf = null; // the connection they were found with
const gate = requestGate(6);
const LONGEST_WAIT = 180; // seconds; longer isn't the usual slowing down

const notDirect = (message) => Object.assign(new Error(message), { notDirect: true });

async function readMedia(tg, part) {
    const [message] = await tg.getMessages(part.chat_id, [part.message_id]);
    const media = message?.media;
    if (!media?.location) throw new Error("This file's message is missing from your Telegram channel.");
    const location = typeof media.location === "function" ? media.location() : media.location;
    if (ArrayBuffer.isView(location)) throw new Error("This file can't be read from Telegram.");
    // A photo sent as a photo (not as a file) is Telegram's own smaller copy
    return { location, dcId: media.dcId, mime: media.type === "photo" ? "image/jpeg" : media.mimeType, size: media.type === "photo" ? media.fileSize : undefined };
}

/** Lets this page's players and downloads read from Telegram. */
export const serveTelegram = () => serveSource("", { has: isReady, open: openFile, reason: friendly });

/** Where a file is in Telegram (kept while the page is open). An error with `notDirect` means this
 *  file only opens through the server (the vault, someone else's, or kept outside the channel). */
export async function openFile(fileId) {
    const { tg, channel } = await requireTelegram();
    if (filesOf !== tg) {
        files = new Map(); // another sign-in: nothing found before counts
        forgetBlocks();
        filesOf = tg;
    }
    if (files.has(fileId)) return files.get(fileId);
    const found = await request(`/direct/locate/${encodeURIComponent(fileId)}`, { fallback: "Couldn't find that file" }).catch((error) => {
        throw [403, 404].includes(error?.status) ? notDirect(error.message) : error;
    });
    if (found.parts.some((part) => part.chat_id !== channel)) throw notDirect("This file isn't kept in your storage channel.");
    const media = await readMedia(tg, found.parts[0]);
    const size = (found.parts.length === 1 && media.size) || found.size;
    const parts = size === found.size ? found.parts : [{ ...found.parts[0], size }];
    const file = { id: fileId, name: found.name, size, mime: mediaType(found.name, media.mime), parts, media: [Promise.resolve(media)] };
    file.fetchBlock = (block, options) => fetchBlock(file, block, options);
    files.set(fileId, file);
    return file;
}

/** Signed in, and the storage channel known: files can be sent. */
export const reachChannel = async () => { await requireTelegram(); };

/** Seconds Telegram asks this account to wait, or 0 when `error` is something else. */
const waitAsked = (error) => (/^FLOOD_(PREMIUM_)?WAIT/.test(errorCode(error)) ? Math.max(1, Number(error.seconds) || 0) : 0);

async function fetchBlock(file, block, { signal, rank }) {
    const part = file.parts[block.part];
    const turn = gate.takeTurn();
    for (let renewed = 0; ;) {
        const { tg } = await requireTelegram();
        file.media[block.part] ??= readMedia(tg, part);
        const used = file.media[block.part];
        try {
            const { location, dcId } = await used;
            const got = await gate.run(() => tg.call(
                { _: "upload.getFile", location, offset: block.offset, limit: BLOCK },
                { dcId, kind: "download", maxRetryCount: 10, floodSleepThreshold: 0, abortSignal: signal },
            ), { rank, turn, signal });
            if (got._ !== "upload.file") throw new Error("Telegram sent this file in a form the browser can't read.");
            return got.bytes;
        }
        catch (error) {
            const seconds = waitAsked(error);
            if (seconds && seconds <= LONGEST_WAIT && !signal?.aborted) {
                // The limit is the account's: every block waits, not only this one
                gate.quiet(seconds * 1000);
                noteWait(seconds * 1000);
                continue;
            }
            if (file.media[block.part] === used) file.media[block.part] = undefined;
            // Telegram's pass to a file runs out after a while: read the message again for a new one
            if (renewed < 2 && !signal?.aborted && /^(FILE_REFERENCE_|FILEREF_)/.test(errorCode(error))) {
                renewed++;
                continue;
            }
            await noteFailure(error);
            throw error;
        }
    }
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The parts are in Telegram: keep asking the server to save them through a dropped connection.
// `again`: an earlier call may have got through with only its answer lost.
async function save(body, again = false) {
    for (let attempt = 0; ; attempt++) {
        try {
            return (await request("/direct/complete", { method: "POST", body, timeout: 60_000, fallback: "Couldn't save the file" })).file;
        }
        catch (error) {
            const refused = error?.status >= 400 && error.status < 500 && error.status !== 429;
            if (error?.status === 409 && (again || attempt > 0)) return { file_name: body.filename, file_path: body.path };
            if (refused || attempt >= 4) throw Object.assign(error, { refused });
            await wait(2000 * (attempt + 1));
        }
    }
}

/** `file`'s bytes as they're asked for; none while `gate()` is a promise (paused). */
function pausable(file, gate) {
    const reader = file.stream().getReader();
    return new ReadableStream({
        async pull(controller) {
            await gate?.();
            const { value, done } = await reader.read().catch(() => {
                throw new Error("This file can't be read any more. It may have been moved or changed.");
            });
            if (done) controller.close();
            else controller.enqueue(value);
        },
        cancel: (reason) => reader.cancel(reason),
    }, { highWaterMark: 0 });
}

/**
 * Sends a File straight to the storage channel and saves it in TeleStore at `path`.
 * `gate()` gives a promise while it's paused; `preview` is a small JPEG for it; `onSaving()` is called
 * once all of it is in Telegram and it can't be stopped any more.
 * An error with `serverSaid` came from TeleStore, not Telegram (sending it another way won't help);
 * with `finish` everything is in Telegram and only saving is left: call that instead of sending again.
 */
export async function uploadFile(file, path, { signal, onProgress, onSaving, gate, preview } = {}) {
    const { tg } = await requireTelegram();
    const plan = await request("/direct/prepare", { method: "POST", body: { path, filename: file.name, filesize: file.size }, fallback: "Couldn't start the upload" })
        .catch((error) => { throw Object.assign(error, { serverSaid: error?.status >= 400 && error.status < 500 }); });
    const sent = [];
    const takeBack = () => (sent.length ? tg.deleteMessagesById(plan.chat_id, sent.map((p) => p.message_id)).catch(() => { }) : null);
    try {
        for (const part of plan.parts) {
            signal?.throwIfAborted();
            const uploaded = await tg.uploadFile({
                file: pausable(file.slice(part.start, part.start + part.length), gate),
                fileSize: part.length,
                fileName: part.file_name,
                fileMime: file.type || "application/octet-stream",
                abortSignal: signal,
                progressCallback: (done) => onProgress?.(part.start + done, file.size),
            });
            await gate?.();
            signal?.throwIfAborted();
            const thumb = plan.parts.length === 1 && preview ? preview : undefined;
            const message = await tg.sendMedia(plan.chat_id, InputMedia.document(uploaded, { fileName: part.file_name, thumb }), { caption: part.caption });
            sent.push({ part_index: part.part_index, message_id: message.id });
        }
        signal?.throwIfAborted();
        onSaving?.();
    }
    catch (error) {
        await takeBack(); // half a file is no use in the channel
        await noteFailure(error);
        throw /^FILE_PARTS?_/.test(errorCode(error)) ? new Error("Telegram no longer has the beginning of this upload (it was paused for too long). Send it again.") : error;
    }
    const body = { path: plan.path, filename: plan.file_name, filesize: file.size, parts: sent };
    const finish = async (again) => {
        try {
            return await save(body, again);
        }
        catch (error) {
            // Only when the server clearly said no: otherwise it may have saved the file already
            if (error.refused) await takeBack();
            else error.finish = () => finish(true);
            throw Object.assign(error, { serverSaid: true });
        }
    };
    return finish(false);
}
