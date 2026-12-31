// Timers that keep their time while the tab is in the background, where browsers let a page's own
// timers fire only once a minute: long downloads need them.
let worker;
let last = 0;
const waiting = new Map();

function start() {
    if (worker !== undefined) return worker;
    try {
        worker = new Worker(new URL("./steadyTimer.worker.js", import.meta.url), { type: "module" });
        worker.onmessage = ({ data }) => {
            const done = waiting.get(data);
            waiting.delete(data);
            done?.();
        };
        // Couldn't start: the page's own timers do, only less exactly in the background
        worker.onerror = () => {
            worker = null;
            waiting.forEach((done) => done());
            waiting.clear();
        };
    }
    catch {
        worker = null;
    }
    return worker;
}

/** Waits [ms]; rejects as soon as `signal` stops it. */
export function pause(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return void reject(signal.reason);
        const id = ++last;
        const onAbort = () => {
            waiting.delete(id);
            reject(signal.reason);
        };
        const done = () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const timer = start();
        if (timer) {
            waiting.set(id, done);
            timer.postMessage({ id, ms });
        }
        else setTimeout(done, ms);
    });
}
