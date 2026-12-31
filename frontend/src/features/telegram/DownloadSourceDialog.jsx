import { useSyncExternalStore } from "react";
import { currentQuestion, onQuestion } from "./downloadSource";
import { SourceDialog } from "./SourceDialog";

/** Shown over any page when a download, an upload or an opened file can't use Telegram. */
export const DownloadSourceDialog = () => {
    const question = useSyncExternalStore(onQuestion, currentQuestion);
    if (!question) return null;
    const source = {
        signIn: question.signIn,
        error: question.error,
        retry: () => question.give("retry"),
        useServer: (remember) => question.give("server", remember),
    };
    return <SourceDialog action={question.action} source={source} name={question.name} onClose={() => question.give(null)}/>;
};
