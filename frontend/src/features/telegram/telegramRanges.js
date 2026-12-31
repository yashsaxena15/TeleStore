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

/** Runs `fetchOne` on each item, `ahead` at a time, and yields the results in order. `ahead` may be a
 *  function of how many were already yielded. */
export async function* inOrder(items, fetchOne, ahead) {
    let yielded = 0;
    const source = items[Symbol.iterator]();
    const running = [];
    const fill = () => {
        const limit = typeof ahead === "function" ? ahead(yielded) : ahead;
        while (running.length < limit) {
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
        yielded++;
        fill();
        yield result;
    }
}

/**
 * Remembers the last `max` blocks, so reading back and forth doesn't fetch them again: in many
 * videos the sound and the picture lie far apart, and the browser keeps jumping between the two.
 * A block nobody waits for any more is stopped after `graceMs` (the browser often comes right back).
 */
export function recentBlocks(max, graceMs = 2000) {
    const kept = new Map(); // key → { job, users, pending, abort }, the most recently used last
    const forget = (key, entry) => { if (kept.get(key) === entry) kept.delete(key); };

    const start = (key, fetchOne) => {
        const entry = { users: 0, pending: true, abort: new AbortController() };
        entry.job = fetchOne(entry.abort.signal).finally(() => { entry.pending = false; });
        entry.job.catch(() => forget(key, entry)); // a failed block is asked for again next time
        return entry;
    };
    const makeRoom = (key) => {
        for (const doneOnly of [true, false]) {
            if (kept.size <= max) return;
            for (const [old, { users, done }] of kept) {
                if (kept.size <= max) return;
                if (!users && old !== key && (done || !doneOnly)) kept.delete(old);
            }
        }
    };
    const read = async (key, fetchOne, signal) => {
        signal?.throwIfAborted();
        const entry = kept.get(key) ?? start(key, fetchOne);
        kept.delete(key);
        kept.set(key, entry);
        entry.done = false;
        makeRoom(key);
        entry.users++;
        let onAbort;
        try {
            return await (signal ? Promise.race([entry.job, new Promise((_, reject) => {
                onAbort = () => reject(signal.reason);
                signal.addEventListener("abort", onAbort);
            })]) : entry.job);
        }
        finally {
            signal?.removeEventListener("abort", onAbort);
            if (--entry.users === 0 && entry.pending) setTimeout(() => {
                if (entry.users || !entry.pending) return;
                forget(key, entry);
                entry.abort.abort();
            }, graceMs);
        }
    };
    return {
        read,
        clear: () => kept.clear(),
        /** This block won't be needed again soon: it's the first to go when room is needed. */
        done(key) {
            const entry = kept.get(key);
            if (entry) entry.done = true;
        },
        room(blocks) {
            max = blocks;
            makeRoom();
        },
    };
}
