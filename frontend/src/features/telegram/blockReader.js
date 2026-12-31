// Reads files block by block, whoever sends the blocks (Telegram or the TeleStore server).
//
// A file here is { id, size, parts, fetchBlock(block, { signal, rank }) }; see telegramFiles.js and
// serverFiles.js.
import { BLOCK, blocksFor, inOrder, recentBlocks } from "./telegramRanges";
import { findOrder, piecesOf } from "./mp4Order";

const ROOM = 40; // blocks remembered (20 MB)
const MOST_ROOM = 192; // for files read from two far places at once (96 MB)
const FIRST = 4; // blocks asked for at the start of a read…
const MOST = 24; // …growing to this many: Telegram often makes an account wait for 10 seconds or more
const GROUP = 256 * 1024;
const recent = recentBlocks(ROOM);
let reads = 0;

export const forgetBlocks = () => recent.clear();

const keyOf = (file, block) => `${file.id} ${block.part} ${block.offset}`;
const growing = (done) => Math.min(MOST, FIRST + done * 2);

async function readBlock(file, block, { signal, rank, keep = true }) {
    const whole = keep
        ? await recent.read(keyOf(file, block), (stop) => file.fetchBlock(block, { signal: stop, rank }), signal)
        : await file.fetchBlock(block, { signal, rank });
    const bytes = whole.subarray(block.skip, block.skip + block.take);
    if (bytes.length !== block.take) throw new Error("Less of the file arrived than expected.");
    return bytes;
}

function join(list) {
    if (list.length === 1) return list[0];
    const all = new Uint8Array(list.reduce((sum, bytes) => sum + bytes.length, 0));
    let at = 0;
    for (const bytes of list) {
        all.set(bytes, at);
        at += bytes.length;
    }
    return all;
}

/** Stops the blocks still on their way when the reader leaves or `signal` stops. */
async function* whileWanted(signal, read) {
    const stop = new AbortController();
    const onAbort = () => stop.abort(signal.reason);
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort);
    try {
        yield* read(stop.signal);
    }
    finally {
        signal?.removeEventListener("abort", onAbort);
        stop.abort();
    }
}

/**
 * Bytes start..end (both included) of a file as it's stored, in order. `background` is for
 * downloads: they let what's being watched go first and aren't remembered (`keep`).
 */
export function readRange(file, start, end, { signal, background = false, keep = !background, ahead = background ? 6 : growing } = {}) {
    const rank = background ? 0 : ++reads; // the newest place in a video first
    return whileWanted(signal, (stop) => inOrder(blocksFor(file.parts, start, end), (block) => readBlock(file, block, { signal: stop, rank, keep }), ahead));
}

async function readAll(file, start, end, signal) {
    const got = [];
    for await (const bytes of readRange(file, start, end, { signal })) got.push(bytes);
    return join(got);
}

// Where in the reordered file each block is needed for the last time
function lastUses(file, order) {
    const last = new Map();
    for (const piece of piecesOf(order, order.head.length, order.size - 1)) {
        for (const block of blocksFor(file.parts, piece.from, piece.from + piece.length - 1)) last.set(keyOf(file, block), piece.at + piece.length);
    }
    return last;
}

function* groupsOf(file, order, start, end) {
    let group = [];
    let size = 0;
    for (const piece of piecesOf(order, start, end)) {
        const items = piece.bytes ? [{ bytes: piece.bytes, take: piece.bytes.length }] : blocksFor(file.parts, piece.from, piece.from + piece.length - 1);
        for (const item of items) {
            group.push(item);
            size += item.take;
            if (size < GROUP) continue;
            yield { items: group, size };
            group = [];
            size = 0;
        }
    }
    if (size) yield { items: group, size };
}

async function* readOrdered(file, order, start, end, signal) {
    const rank = ++reads;
    order.last ??= lastUses(file, order);
    let at = start;
    const groups = groupsOf(file, order, start, end);
    const fetchGroup = async ({ items, size }) => ({
        items, size,
        bytes: join(await Promise.all(items.map((item) => item.bytes ?? readBlock(file, item, { signal, rank })))),
    });
    for await (const { items, size, bytes } of inOrder(groups, fetchGroup, (done) => growing(done / 2) * 2)) {
        at += size;
        yield bytes;
        // What won't be needed again makes room first, so what's needed later stays
        for (const item of items) {
            if (!item.bytes && order.last.get(keyOf(file, item)) <= at) recent.done(keyOf(file, item));
        }
    }
}

const REORDERS = /\.(mp4|m4v|m4a|mov)$/i;

/** The file as a player should get it: { size, read(start, end, options) }, in playing order when it's
 *  stored in one that browsers can't play smoothly (looked up once). */
export async function playable(file) {
    file.order ??= (REORDERS.test(file.name) ? findOrder((start, end) => readAll(file, start, end), file.size) : Promise.resolve(null))
        .catch((error) => {
            if (error instanceof RangeError) return null; // a damaged index: the browser decides what it can play
            file.order = undefined;
            throw error;
        });
    const order = await file.order;
    const room = order ? Math.min(MOST_ROOM, Math.ceil(order.gap / BLOCK) + MOST + 8) : ROOM;
    recent.room(Math.max(ROOM, room));
    return order
        ? { ordered: true, size: order.size, read: (start, end, { signal } = {}) => whileWanted(signal, (stop) => readOrdered(file, order, start, end, stop)) }
        : { ordered: false, size: file.size, read: (start, end, options) => readRange(file, start, end, options) };
}
