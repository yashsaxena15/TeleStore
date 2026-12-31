// How many blocks are asked for at once, whose turn is next, and waiting when told to slow down.
import { pause } from "./steadyTimer";

/**
 * At most `most` requests run at a time. The highest `rank` goes first (what's being watched before
 * downloads), then the lowest `turn`: one that has to ask again keeps its place, or what's needed next
 * would come after everything behind it. `quiet(ms)` holds every new request back: the limit is the
 * account's, so asking for other blocks meanwhile only makes it longer.
 */
export function requestGate(most) {
    let running = 0;
    let quietUntil = 0;
    let sleeping = false;
    let turns = 0;
    const queue = [];
    const before = (a, b) => a.rank > b.rank || (a.rank === b.rank && a.turn < b.turn);

    const next = () => {
        const left = quietUntil - Date.now();
        if (left > 0) {
            if (!sleeping && queue.length) {
                sleeping = true;
                pause(left).then(() => { sleeping = false; next(); });
            }
            return;
        }
        while (running < most && queue.length) {
            let best = 0;
            for (let i = 1; i < queue.length; i++) if (before(queue[i], queue[best])) best = i;
            const [first] = queue.splice(best, 1);
            running++;
            first.go();
        }
    };
    const enter = (rank, turn, signal) => new Promise((resolve, reject) => {
        if (signal?.aborted) return void reject(signal.reason);
        const onAbort = () => {
            queue.splice(queue.indexOf(request), 1);
            reject(signal.reason);
        };
        const request = { rank, turn, go: () => { signal?.removeEventListener("abort", onAbort); resolve(); } };
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(request);
        next();
    });
    return {
        /** A place in the queue, kept for asking again. */
        takeTurn: () => ++turns,
        /** Runs `work` when it's its turn. */
        async run(work, { rank = 0, turn = ++turns, signal } = {}) {
            await enter(rank, turn, signal);
            try {
                return await work();
            }
            finally {
                running--;
                next();
            }
        },
        quiet(ms) { quietUntil = Math.max(quietUntil, Date.now() + ms); },
    };
}
