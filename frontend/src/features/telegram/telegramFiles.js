// Reading and sending the person's own files straight from this browser to Telegram.
// The server only says where a file is (/direct/locate) and saves the record of a new one
// (/direct/prepare, /direct/complete): no file data passes through it.
import { InputMedia } from "@mtcute/web";
import { request } from "@/lib/api";
import { errorCode, noteFailure, requireTelegram } from "./telegramClient";
import { mediaType } from "./mediaTypes";
import { BLOCK, blocksFor, inOrder, recentBlocks } from "./telegramRanges";

let files = new Map(); // file id → { name, size, mime, parts }
let filesOf = null; // the connection they were found with
const recent = recentBlocks(40); // 20 MB

const notDirect = (message) => Object.assign(new Error(message), { notDirect: true });

async function readMedia(tg, part) {
    const [message] = await tg.getMessages(part.chat_id, [part.message_id]);
    const media = message?.media;
    if (!media?.location) throw new Error("This file's message is missing from your Telegram channel.");
    const location = typeof media.location === "function" ? media.location() : media.location;
    if (ArrayBuffer.isView(location)) throw new Error("This file can't be read from Telegram.");
    return { location, dcId: media.dcId, mime: media.mimeType };
}

/** Where a file is in Telegram (kept while the page is open). An error with `notDirect` means this
 *  file only opens through the server (the vault, someone else's, or kept outside the channel). */
export async function openFile(fileId) {
    const { tg, channel } = await requireTelegram();
    if (filesOf !== tg) {
        files = new Map(); // another sign-in: nothing found before counts
        recent.clear();
        filesOf = tg;
    }
    if (files.has(fileId)) return files.get(fileId);
    const found = await request(`/direct/locate/${encodeURIComponent(fileId)}`, { fallback: "Couldn't find that file" }).catch((error) => {
        throw [403, 404].includes(error?.status) ? notDirect(error.message) : error;
    });
    if (found.parts.some((part) => part.chat_id !== channel)) throw notDirect("This file isn't kept in your storage channel.");
    const media = await readMedia(tg, found.parts[0]);
    const file = { id: fileId, name: found.name, size: found.size, mime: mediaType(found.name, media.mime), parts: found.parts, media: [Promise.resolve(media)] };
    files.set(fileId, file);
    return file;
}

async function fetchBlock(tg, file, block, signal) {
    const part = file.parts[block.part];
    for (let attempt = 0; ; attempt++) {
        file.media[block.part] ??= readMedia(tg, part);
        const used = file.media[block.part];
        try {
            const { location, dcId } = await used;
            signal?.throwIfAborted();
            const got = await tg.call(
                { _: "upload.getFile", location, offset: block.offset, limit: BLOCK },
                { dcId, kind: "download", maxRetryCount: 10, floodSleepThreshold: Infinity, abortSignal: signal },
            );
            if (got._ !== "upload.file") throw new Error("Telegram sent this file in a form the browser can't read.");
            return got.bytes;
        }
        catch (error) {
            // Telegram's pass to a file runs out after a while: read the message again for a new one
            const again = attempt < 2 && !signal?.aborted && /^(FILE_REFERENCE_|FILEREF_)/.test(errorCode(error));
            if (file.media[block.part] === used) file.media[block.part] = undefined;
            if (!again) {
                await noteFailure(error);
                throw error;
            }
        }
    }
}

async function readBlock(tg, file, block, signal) {
    const whole = await recent.read(`${file.id} ${block.part} ${block.offset}`, (stop) => fetchBlock(tg, file, block, stop), signal);
    const bytes = whole.subarray(block.skip, block.skip + block.take);
    if (bytes.length !== block.take) throw new Error("Telegram sent less of the file than expected.");
    return bytes;
}

/** Bytes start..end (both included) of a file, in order, fetched `ahead` blocks at a time. */
export async function* readRange(file, start, end, { signal, ahead = 4 } = {}) {
    const { tg } = await requireTelegram();
    const stop = new AbortController();
    const onAbort = () => stop.abort(signal.reason);
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort);
    try {
        yield* inOrder(blocksFor(file.parts, start, end), (block) => readBlock(tg, file, block, stop.signal), ahead);
    }
    finally {
        signal?.removeEventListener("abort", onAbort);
        stop.abort(); // blocks still on their way aren't needed any more
    }
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The parts are in Telegram: keep asking the server to save them through a dropped connection
async function save(body) {
    for (let attempt = 0; ; attempt++) {
        try {
            return (await request("/direct/complete", { method: "POST", body, timeout: 60_000, fallback: "Couldn't save the file" })).file;
        }
        catch (error) {
            const refused = error?.status >= 400 && error.status < 500 && error.status !== 429;
            // An earlier try got through and only its answer was lost
            if (error?.status === 409 && attempt > 0) return { file_name: body.filename, file_path: body.path };
            if (refused || attempt >= 4) throw Object.assign(error, { refused });
            await wait(2000 * (attempt + 1));
        }
    }
}

/** Sends a File straight to the storage channel and saves it in TeleStore at `path`. */
export async function uploadFile(file, path, { signal, onProgress } = {}) {
    const { tg } = await requireTelegram();
    const plan = await request("/direct/prepare", { method: "POST", body: { path, filename: file.name, filesize: file.size }, fallback: "Couldn't start the upload" });
    const sent = [];
    const takeBack = () => (sent.length ? tg.deleteMessagesById(plan.chat_id, sent.map((p) => p.message_id)).catch(() => { }) : null);
    try {
        for (const part of plan.parts) {
            signal?.throwIfAborted();
            const uploaded = await tg.uploadFile({
                file: file.slice(part.start, part.start + part.length),
                fileName: part.file_name,
                fileMime: file.type || "application/octet-stream",
                abortSignal: signal,
                progressCallback: (done) => onProgress?.(part.start + done, file.size),
            });
            signal?.throwIfAborted();
            const message = await tg.sendMedia(plan.chat_id, InputMedia.document(uploaded, { fileName: part.file_name }), { caption: part.caption });
            sent.push({ part_index: part.part_index, message_id: message.id });
        }
    }
    catch (error) {
        await takeBack(); // half a file is no use in the channel
        await noteFailure(error);
        throw error;
    }
    try {
        return await save({ path: plan.path, filename: plan.file_name, filesize: file.size, parts: sent });
    }
    catch (error) {
        // Only when the server clearly said no: otherwise it may have saved the file already
        if (error.refused) await takeBack();
        throw error;
    }
}
