// The arithmetic of reading a file out of Telegram: which blocks of which messages hold a range.
// Telegram hands out blocks of at most 512 KB here, starting at a multiple of that size.
export const BLOCK = 512 * 1024;

/** The blocks holding bytes start..end (both included) of a file: [{ part, offset, skip, take }]. */
export function* blocksFor(parts, start, end) {
    for (const [index, part] of parts.entries()) {
        const from = Math.max(start, part.start) - part.start;
        const to = Math.min(end, part.start + part.size - 1) - part.start;
        for (let offset = Math.floor(from / BLOCK) * BLOCK; from <= to && offset <= to; offset += BLOCK) {
            const skip = Math.max(0, from - offset);
            yield { part: index, offset, skip, take: Math.min(to + 1, offset + BLOCK) - offset - skip };
        }
    }
}

/** Runs `fetchOne` on each item, `ahead` at a time, and yields the results in order. */
export async function* inOrder(items, fetchOne, ahead) {
    const source = items[Symbol.iterator]();
    const running = [];
    const fill = () => {
        while (running.length < ahead) {
            const next = source.next();
            if (next.done) return;
            const job = fetchOne(next.value);
            job.catch(() => { }); // reported when its turn comes
            running.push(job);
        }
    };
    fill();
    while (running.length) {
        const result = await running.shift();
        fill();
        yield result;
    }
}
