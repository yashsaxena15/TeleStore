// Some MP4s keep the sound far from the picture it belongs to (tens of MB apart). A browser then
// jumps back and forth, throwing away most of what it asked for, and the video stands still.
// Here such a file is presented in playing order: the same samples, only with their places in the
// file's index rewritten. Nothing is converted and the stored file doesn't change.

const FAR = 4 * 1024 * 1024; // browsers cope with less than this by themselves
const MAX_INDEX = 64 * 1024 * 1024;
const MAX_CHUNKS = 2_000_000;
const INSIDE = new Set(["trak", "mdia", "minf", "dinf", "stbl"]);

const nameAt = (view, at) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
const big = (view, at) => view.getUint32(at) * 2 ** 32 + view.getUint32(at + 4);

/** The box starting at `at`: { type, start, body, end }, or null when it makes no sense. */
function boxAt(view, at, end) {
    if (at + 8 > end) return null;
    let size = view.getUint32(at);
    let body = at + 8;
    if (size === 1) {
        if (at + 16 > end) return null;
        size = big(view, at + 8);
        body = at + 16;
    }
    else if (size === 0) size = end - at;
    if (at + size > end || at + size < body) return null;
    return { type: nameAt(view, at + 4), start: at, body, end: at + size };
}

function boxesIn(view, from, to) {
    const found = [];
    for (let at = from; at < to;) {
        const box = boxAt(view, at, to);
        if (!box) break;
        found.push(box);
        at = box.end;
    }
    return found;
}

/** Every box of one track by its name; null when it holds something this can't move safely. */
function trackBoxes(view, trak) {
    const boxes = {};
    const walk = (from, to) => boxesIn(view, from, to).every((box) => {
        if (box.type === "saio") return false; // places inside the file, for encrypted samples
        boxes[box.type] ??= box;
        return !INSIDE.has(box.type) || walk(box.body, box.end);
    });
    return walk(trak.body, trak.end) ? boxes : null;
}

/** One track's chunks: [{ at (seconds), from, size, entry }], `entry` being where the index keeps `from`. */
function chunksOf(view, boxes) {
    const { mdhd, dref, stts, stsc, stsz } = boxes;
    const places = boxes.stco || boxes.co64;
    if (!mdhd || !dref || !stts || !stsc || !stsz || !places) return null;
    for (const source of boxesIn(view, dref.body + 8, dref.end)) {
        if (!(view.getUint32(source.body) & 1)) return null; // the samples are in another file
    }
    const scale = view.getUint32(mdhd.body + (view.getUint8(mdhd.body) === 1 ? 20 : 12));
    const wide = places === boxes.co64;
    const count = view.getUint32(places.body + 4);
    const one = view.getUint32(stsz.body + 4);
    const samples = view.getUint32(stsz.body + 8);
    const runs = view.getUint32(stsc.body + 4);
    const times = view.getUint32(stts.body + 4);
    if (!scale || count > MAX_CHUNKS) return null;
    // Tables longer than their box: a damaged index
    if (places.body + 8 + count * (wide ? 8 : 4) > places.end || stsc.body + 8 + runs * 12 > stsc.end
        || stts.body + 8 + times * 8 > stts.end || (!one && stsz.body + 12 + samples * 4 > stsz.end)) return null;

    const chunks = [];
    let sample = 0;
    let time = 0;
    let timeRun = 0;
    let runLeft = times ? view.getUint32(stts.body + 8) : 0;
    for (let run = 0; run < runs; run++) {
        const first = view.getUint32(stsc.body + 8 + run * 12);
        const perChunk = view.getUint32(stsc.body + 12 + run * 12);
        const after = run + 1 < runs ? view.getUint32(stsc.body + 8 + (run + 1) * 12) : count + 1;
        if (first !== chunks.length + 1 || after <= first || after > count + 1) return null;
        for (let chunk = first; chunk < after; chunk++) {
            const entry = places.body + 8 + (chunk - 1) * (wide ? 8 : 4);
            const start = time;
            let size = 0;
            const until = sample + perChunk;
            if (until > samples) return null;
            if (one) size = one * perChunk;
            else for (let s = sample; s < until; s++) size += view.getUint32(stsz.body + 12 + s * 4);
            sample = until;
            for (let left = perChunk; left > 0;) {
                while (!runLeft) {
                    if (++timeRun >= times) return null;
                    runLeft = view.getUint32(stts.body + 8 + timeRun * 8);
                }
                const step = Math.min(left, runLeft);
                time += step * view.getUint32(stts.body + 12 + timeRun * 8);
                left -= step;
                runLeft -= step;
            }
            chunks.push({ at: start / scale, from: wide ? big(view, entry) : view.getUint32(entry), size, entry, wide });
        }
    }
    return chunks.length === count && sample === samples ? chunks : null;
}

/**
 * Looks at an MP4 of `size` bytes through `read(start, end)` (both included). Returns null when it's
 * fine as it is, or can't be reordered safely; otherwise its playing order for `piecesOf`:
 * { size, head, starts, froms, sizes, gap }.
 */
export async function findOrder(read, size) {
    const found = {};
    for (let at = 0, n = 0; at + 8 <= size && n < 64; n++) {
        const bytes = await read(at, Math.min(at + 15, size - 1));
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const type = nameAt(view, 4);
        let length = view.getUint32(0);
        if (length === 1) {
            if (bytes.length < 16) return null;
            length = big(view, 8);
        }
        else if (length === 0) length = size - at;
        if (length < 8 || at + length > size) return null;
        if (at === 0 && type !== "ftyp") return null;
        if (type === "moof") return null; // in pieces already, each with its own index
        found[type] ??= { at, length };
        if (found.moov && found.mdat) break;
        at += length;
    }
    const { ftyp, moov, mdat } = found;
    if (!ftyp || !moov || !mdat || moov.length > MAX_INDEX || ftyp.length > 4096) return null;

    // What the browser gets first: the file's type, its index and the header of the samples
    const head = new Uint8Array(ftyp.length + moov.length + 16);
    head.set(await read(ftyp.at, ftyp.at + ftyp.length - 1), 0);
    head.set(await read(moov.at, moov.at + moov.length - 1), ftyp.length);
    const view = new DataView(head.buffer);
    const index = boxAt(view, ftyp.length, ftyp.length + moov.length);
    if (!index) return null;
    const inside = boxesIn(view, index.body, index.end);
    if (inside.some((box) => box.type === "mvex" || box.type === "cmov")) return null;

    const all = [];
    for (const trak of inside.filter((box) => box.type === "trak")) {
        const boxes = trackBoxes(view, trak);
        const chunks = boxes && chunksOf(view, boxes);
        if (!chunks) return null;
        for (const chunk of chunks) all.push(chunk);
    }
    if (!all.length || all.length > MAX_CHUNKS || all.some((c) => c.from + c.size > size)) return null;
    all.sort((a, b) => a.at - b.at || a.from - b.from);

    let reached = 0;
    let gap = 0;
    for (const { from, size: length } of all) {
        gap = Math.max(gap, reached - from);
        reached = Math.max(reached, from + length);
    }
    if (gap <= FAR) return null;

    const starts = new Float64Array(all.length);
    const froms = new Float64Array(all.length);
    const sizes = new Float64Array(all.length);
    let at = head.length;
    for (const [i, chunk] of all.entries()) {
        if (!chunk.wide && at > 0xffffffff) return null;
        if (chunk.wide) {
            view.setUint32(chunk.entry, Math.floor(at / 2 ** 32));
            view.setUint32(chunk.entry + 4, at % 2 ** 32);
        }
        else view.setUint32(chunk.entry, at);
        starts[i] = at;
        froms[i] = chunk.from;
        sizes[i] = chunk.size;
        at += chunk.size;
    }
    const samples = head.length - 16;
    view.setUint32(samples, 1);
    [..."mdat"].forEach((letter, i) => view.setUint8(samples + 4 + i, letter.charCodeAt(0)));
    view.setUint32(samples + 8, Math.floor((at - samples) / 2 ** 32));
    view.setUint32(samples + 12, (at - samples) % 2 ** 32);
    return { size: at, head, starts, froms, sizes, gap };
}

/** Bytes start..end (both included) of the reordered file, in order: pieces of the stored file
 *  ({ from, length }), or ready ones ({ bytes }). `at` is a piece's place in the reordered file. */
export function* piecesOf(order, start, end) {
    const { head, starts, froms, sizes } = order;
    if (start < head.length) yield { at: start, bytes: head.subarray(start, Math.min(end + 1, head.length)) };
    let low = 0;
    let high = starts.length;
    while (low < high) { // the first chunk ending after `start`
        const middle = (low + high) >> 1;
        if (starts[middle] + sizes[middle] <= start) low = middle + 1;
        else high = middle;
    }
    for (let i = low; i < starts.length && starts[i] <= end; i++) {
        const skip = Math.max(0, start - starts[i]);
        const length = Math.min(sizes[i], end + 1 - starts[i]) - skip;
        if (length > 0) yield { at: starts[i] + skip, from: froms[i] + skip, length };
    }
}
