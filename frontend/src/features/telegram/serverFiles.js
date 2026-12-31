// The person's own files read through the TeleStore server, block by block. Only used for videos
// stored in an order browsers can't play smoothly (see mp4Order.js); others play from their address.
import { playable } from "./blockReader";
import { requestGate } from "./requestGate";
import { serveSource, streamUrl } from "./telegramStream";
import { BLOCK } from "./telegramRanges";

const gate = requestGate(6);
const files = new Map(); // key → file
const KEY = "server.";
const WORTH_IT = 20 * 1024 * 1024; // smaller files are remembered whole by the browser

const open = (key) => {
    if (!files.has(key)) throw new Error("This video isn't open any more. Open it again.");
    return files.get(key);
};
const source = { has: (key) => files.has(key), open, reason: (error) => error.message };

/** The address that plays [media] in playing order through the server, or null when its own address
 *  is fine (or it can't be told within `patience`). */
export async function orderedThroughServer(media, { patience = 6000 } = {}) {
    const { id, size } = media.fileItem;
    if (!(size >= WORTH_IT) || !/\.(mp4|m4v|mov|m4a)$/i.test(media.fileName || media.name || "")) return null;
    const key = `${KEY}${id}`;
    const file = files.get(key) ?? {
        id: key, name: media.fileName || media.name, size, mime: /\.m4a$/i.test(media.fileName || media.name) ? "audio/mp4" : "video/mp4",
        parts: [{ start: 0, size }],
        fetchBlock: (block, { signal, rank }) => gate.run(async () => {
            const end = Math.min(block.offset + BLOCK, size) - 1;
            const response = await fetch(media.url, { headers: { Range: `bytes=${block.offset}-${end}` }, credentials: "include", signal });
            if (response.status !== 206) throw new Error(`The server answered ${response.status}.`);
            return new Uint8Array(await response.arrayBuffer());
        }, { rank, signal }),
    };
    let timer;
    try {
        const view = await Promise.race([playable(file), new Promise((resolve) => { timer = setTimeout(resolve, patience); })]);
        if (!view?.ordered) return null;
    }
    catch {
        return null; // the video's own address says what's wrong
    }
    finally {
        clearTimeout(timer);
    }
    files.set(key, file);
    serveSource(KEY, source);
    return streamUrl(key);
}
