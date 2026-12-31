// Settles where a download comes from, an upload goes to, or an opened file is read from, asking the
// person when Telegram can't be used.
import { resolveDownload, resolveUpload, resolveWhole, serverUntilReload, setPlaysFromServer } from "./mediaSource";

let question = null; // { action, name, signIn, error, answered, give }
const listeners = new Set();
const show = (next) => {
    question = next;
    listeners.forEach((fn) => fn());
};
export const currentQuestion = () => question;
export const onQuestion = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
};

/** → "server", "retry" or null (closed). Several transfers that ask at once share one question. */
export function askDownloadSource({ action = "download", name, signIn = false, error }) {
    if (!question) {
        let give;
        const answered = new Promise((resolve) => { give = resolve; });
        show({
            action, name, signIn, error, answered,
            give(answer, remember) {
                if (answer === "server") {
                    if (remember) setPlaysFromServer(true);
                    else if (signIn) serverUntilReload();
                }
                show(null);
                give(answer);
            },
        });
    }
    return question.answered;
}

async function choose(find, about, onAsk) {
    for (;;) {
        const found = await find();
        if (!found.ask) return found;
        onAsk?.(true);
        const answer = await askDownloadSource({ ...about, signIn: found.signIn, error: found.error });
        onAsk?.(false);
        if (answer === "server") return { from: "server", chosen: true };
        if (!answer) return null;
    }
}

/** → { from: "telegram" | "server", chosen } (`chosen`: the person picked the server), or null when
 *  they closed the question. */
export const chooseDownloadSource = (item, { onAsk } = {}) => choose(() => resolveDownload(item), { name: item.name }, onAsk);
/** The same for sending a file called `name` to the folder `path`. */
export const chooseUploadTarget = (name, path, { onAsk } = {}) => choose(() => resolveUpload(path), { action: "upload", name }, onAsk);
/** The same for opening [item] whole. */
export const chooseWholeSource = (item) => choose(() => resolveWhole(item), { action: "open", name: item.name });
