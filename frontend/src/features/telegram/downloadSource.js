// Settles where a download comes from, asking the person when Telegram can't be used.
import { resolveDownload, serverUntilReload, setPlaysFromServer } from "./mediaSource";

let question = null; // { name, signIn, error, answered, give }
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

/** → "server", "retry" or null (closed). Several downloads that ask at once share one question. */
export function askDownloadSource({ name, signIn = false, error }) {
    if (!question) {
        let give;
        const answered = new Promise((resolve) => { give = resolve; });
        show({
            name, signIn, error, answered,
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

/** → { from: "telegram" | "server", chosen } (`chosen`: the person picked the server), or null when
 *  they closed the question. */
export async function chooseDownloadSource(item, { onAsk } = {}) {
    for (;;) {
        const found = await resolveDownload(item);
        if (!found.ask) return found;
        onAsk?.(true);
        const answer = await askDownloadSource({ name: item.name, signIn: found.signIn, error: found.error });
        onAsk?.(false);
        if (answer === "server") return { from: "server", chosen: true };
        if (!answer) return null;
    }
}
