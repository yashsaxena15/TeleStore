import { useEffect, useRef, useState } from "react";
import { canBeDirect, resolveSource, serverSource, setPlaysFromServer, serverUntilReload } from "./mediaSource";
import { clearFailure, limitedLately, readFailure, stillArriving } from "./readStatus";

const NONE = { key: null };

/**
 * Where [media] plays from: { status: "preparing" | "play" | "ask", url, direct, position, … }.
 * `failed(position)` is called when playing straight from Telegram stopped working: the person is
 * asked, and playing goes on from that position.
 */
export function useMediaSource(media) {
    const key = media && canBeDirect(media) ? `${media.fileItem.id} ${media.url}` : null;
    const [found, setFound] = useState(NONE);
    const [attempt, setAttempt] = useState({ n: 0, server: false });

    useEffect(() => {
        if (!key) return undefined;
        let current = true;
        (attempt.server === key ? serverSource(media) : resolveSource(media)).then((source) => {
            if (current) setFound((was) => ({ ...source, key, position: was.key === key ? was.position : 0 }));
        });
        return () => { current = false; };
        // `media` is a new object on every render; `key` says when it's another file
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key, attempt]);

    if (!key) return { status: "play", direct: false, url: media?.url, position: 0 };
    const source = found.key === key ? found : { status: "preparing", position: 0 };
    return {
        ...source,
        url: source.status === "play" ? source.url || media.url : undefined,
        useServer(remember) {
            if (remember) setPlaysFromServer(true);
            else if (source.signIn) serverUntilReload();
            setFound({ key, status: "preparing", position: source.position });
            setAttempt((was) => ({ n: was.n + 1, server: key }));
        },
        retry() {
            setFound({ key, status: "preparing", position: source.position });
            setAttempt((was) => ({ n: was.n + 1, server: false }));
        },
        failed(position, reason) {
            const error = readFailure(media.fileItem.id) || reason || "This browser couldn't play it straight from Telegram.";
            clearFailure(media.fileItem.id);
            setFound((was) => (was.key === key && was.direct ? { key, status: "ask", signIn: false, error, position: position || 0 } : was));
        },
    };
}

const FAILED_MS = 5_000; // a read failed and playing stands still
const SILENT_MS = 25_000; // nothing failed, but nothing comes either
const SLOW_MS = 60_000; // something comes, but not enough to play

export const stuckReason = () => (limitedLately()
    ? "Telegram is limiting your account's download speed right now. Accounts without Telegram Premium have to wait between bursts."
    : "This stood still for too long. The connection to Telegram may be slow right now.");

/**
 * Calls `onStuck(reason)` when something straight from Telegram stands still for too long. Browsers
 * retry a broken stream by themselves for a long time without saying so.
 */
export function useStuckWatch(waiting, fileId, onStuck) {
    const stuck = useRef(onStuck);
    stuck.current = onStuck;
    useEffect(() => {
        if (!waiting) return undefined;
        const since = Date.now();
        const timer = setInterval(() => {
            const waited = Date.now() - since;
            if (waited < (readFailure(fileId) ? FAILED_MS : stillArriving(fileId, 15_000) ? SLOW_MS : SILENT_MS)) return;
            clearInterval(timer);
            stuck.current(stuckReason());
        }, 1000);
        return () => clearInterval(timer);
    }, [waiting, fileId]);
}

/** Browsers go on loading a video or song after it's taken off the page: stop it once it's gone. */
export function stopWhenGone(element) {
    setTimeout(() => {
        if (!element || element.isConnected) return; // only moved
        element.removeAttribute("src");
        element.load();
    }, 0);
}
