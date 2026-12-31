import { useEffect, useState } from "react";
import { isInChannel, resolveWhole, serverUntilReload, setPlaysFromServer } from "./mediaSource";
import { askDownloadSource, chooseWholeSource } from "./downloadSource";
import { readWhole, wholeUrl } from "./wholeFiles";

// What browsers show themselves; HEIC, TIFF and SVG keep their own address
const PICTURES = /\.(jpe?g|png|gif|webp|bmp|avif|ico)$/i;
export const isPicture = (name) => PICTURES.test(name || "");

/** Can [item] be read whole from Telegram, instead of from its own address `url`? */
export const canReadWhole = (item, url) => isInChannel(item) && !url?.startsWith("blob:");

const NONE = { key: null };
const reasonOf = async (error) => (await import("./telegramClient")).friendly(error);

/**
 * Where a photo or a document opens from: { status: "preparing" | "play" | "ask", url, direct,
 * progress, … }, like useMediaSource. Once the server was chosen it's used for whatever this viewer
 * shows next too: being asked for every photo of a folder helps nobody. [item] is null for what only
 * has its own address `url`.
 */
export function useWholeFile(item, url) {
    const key = canReadWhole(item, url) ? `${item.id} ${url}` : null;
    const [found, setFound] = useState(NONE);
    const [progress, setProgress] = useState(NONE);
    const [attempt, setAttempt] = useState({ n: 0, server: false });

    useEffect(() => {
        if (!key || attempt.server) return undefined;
        const abort = new AbortController();
        const settle = (source) => { if (!abort.signal.aborted) setFound({ ...source, key }); };
        (async () => {
            const source = wholeUrl(item.id) ? { from: "telegram" } : await resolveWhole(item);
            if (abort.signal.aborted) return;
            if (source.ask) return void settle({ status: "ask", signIn: source.signIn, error: source.error });
            if (source.from === "server") return void settle({ status: "play", direct: false, fromServer: true, url });
            try {
                const direct = await readWhole(item, {
                    signal: abort.signal,
                    onProgress: (done, total) => setProgress({ key, percent: Math.floor((done / total) * 100) }),
                });
                settle({ status: "play", direct: true, url: direct });
            }
            catch (error) {
                if (!abort.signal.aborted) settle({ status: "ask", signIn: false, error: await reasonOf(error) });
            }
        })();
        return () => abort.abort();
        // `item` is a new object on every render; `key` says when it's another file
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key, attempt]);

    if (!key || attempt.server) return { status: "play", direct: false, fromServer: attempt.server, url };
    const source = found.key === key ? found : { status: "preparing", progress: progress.key === key ? progress.percent : undefined };
    return {
        ...source,
        useServer(remember) {
            if (remember) setPlaysFromServer(true);
            else if (source.signIn) serverUntilReload();
            setAttempt((was) => ({ n: was.n + 1, server: true }));
        },
        retry() {
            setFound(NONE);
            setAttempt((was) => ({ n: was.n + 1, server: false }));
        },
    };
}

/** The address to read [item] from right now (sharing, printing), asking when Telegram can't be used;
 *  null when the person closed the question. */
export async function wholeAddress(item, url) {
    if (!canReadWhole(item, url)) return url;
    for (;;) {
        const source = wholeUrl(item.id) ? { from: "telegram" } : await chooseWholeSource(item);
        if (!source) return null;
        if (source.from === "server") return url;
        try {
            return await readWhole(item);
        }
        catch (error) {
            const answer = await askDownloadSource({ action: "open", name: item.name, error: await reasonOf(error) });
            if (!answer) return null;
            if (answer === "server") return url;
        }
    }
}
