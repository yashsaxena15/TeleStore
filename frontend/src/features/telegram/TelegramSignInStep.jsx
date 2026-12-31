import { useEffect } from "react";
import { TelegramPanel, useTelegram } from "./TelegramPanel";

/** The Telegram sign-in inside another dialog; `onReady` once it's done. */
export const TelegramSignInStep = ({ onReady }) => {
    const { status } = useTelegram();
    useEffect(() => {
        if (status === "ready") onReady();
    }, [status, onReady]);
    return <TelegramPanel />;
};
