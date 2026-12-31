import { lazy, Suspense } from "react";
import { Loader2 } from "lucide-react";

// The Telegram library is big; only someone who opens this tab loads it
const TelegramPanel = lazy(() => import("@/features/telegram/TelegramPanel").then((m) => ({ default: m.TelegramPanel })));

/** This browser's own, optional Telegram sign-in. */
export const TelegramSection = () => (<div className="grid gap-4">
    <Suspense fallback={<Loader2 className="w-4 h-4 animate-spin text-muted-foreground" aria-label="Loading"/>}><TelegramPanel /></Suspense>
    <p className="text-xs text-muted-foreground">For now, normal uploads, downloads and playback still go through the TeleStore server, signed in here or not.</p>
  </div>);
