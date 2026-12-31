import { lazy, Suspense, useState } from "react";
import { Loader2, Play } from "lucide-react";
import { playsFromServer, setPlaysFromServer } from "@/features/telegram/mediaSource";
import { Segmented, SettingsPanel } from "../SettingsUi";

// The Telegram library is big; only someone who opens this tab loads it
const TelegramPanel = lazy(() => import("@/features/telegram/TelegramPanel").then((m) => ({ default: m.TelegramPanel })));

const PLACES = [{ value: "telegram", label: "Straight from Telegram" }, { value: "server", label: "Through the server" }];

/** This browser's own, optional Telegram sign-in, and what it's used for. */
export const TelegramSection = () => {
    const [from, setFrom] = useState(() => (playsFromServer() ? "server" : "telegram"));
    const choose = (value) => {
        setPlaysFromServer(value === "server");
        setFrom(value);
    };
    return (<div className="grid gap-4">
    <Suspense fallback={<Loader2 className="w-4 h-4 animate-spin text-muted-foreground" aria-label="Loading"/>}><TelegramPanel onSignedIn={() => setFrom("telegram")}/></Suspense>
    <SettingsPanel icon={Play} title="Playing and downloading" description="On this browser. If Telegram can't be used, you're asked before the server is.">
      <div><Segmented label="Play and download" value={from} options={PLACES} onChange={choose}/></div>
      <p className="text-xs text-muted-foreground">Your own files download straight from Telegram, and MP4 and WebM videos and music play from it. The server is still used for playing MKV and other videos the browser can't play itself, for the Private Vault, the Telegram Inbox, shared and Google Drive files, folders downloaded as ZIP, and uploads.</p>
    </SettingsPanel>
  </div>);
};
