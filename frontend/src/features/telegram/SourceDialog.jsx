import { lazy, Suspense, useCallback, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const TelegramSignInStep = lazy(() => import("./TelegramSignInStep").then((m) => ({ default: m.TelegramSignInStep })));

const VERBS = { play: "Play", open: "Open", download: "Download", upload: "Upload" };

/** Asks how to play (or open, download, upload) when Telegram can't be used: sign in (or try again), or use the server. */
export const SourceDialog = ({ source, name, onClose, action = "play" }) => {
    const [signingIn, setSigningIn] = useState(false);
    const [remember, setRemember] = useState(false);
    const retry = useRef(source.retry);
    retry.current = source.retry;
    const way = action === "upload" ? "straight to Telegram" : "straight from Telegram";
    const onReady = useCallback(() => retry.current(), []);

    return (<Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto" onKeyDown={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle>{source.signIn ? `${VERBS[action]} ${way}?` : `Couldn't ${action} ${way}`}</DialogTitle>
          <DialogDescription className="break-words">{source.signIn
            ? `Sign in to Telegram on this browser, or ${action} “${name}” through the TeleStore server.`
            : `You can still ${action} “${name}” through the TeleStore server.`}</DialogDescription>
        </DialogHeader>
        {source.error && <p role="alert" className="text-sm text-destructive break-words">{source.error}</p>}
        {signingIn
            ? <Suspense fallback={<Loader2 className="w-4 h-4 animate-spin" aria-label="Loading"/>}><TelegramSignInStep onReady={onReady}/></Suspense>
            : (<label className="flex items-start gap-3 text-sm cursor-pointer">
                <Checkbox className="mt-0.5" checked={remember} onCheckedChange={(v) => setRemember(v === true)}/>
                <span>Always use the server on this browser
                  <span className="block text-xs text-muted-foreground">For playing, opening, downloading and uploading. You can change this in Settings &gt; Telegram.</span></span>
              </label>)}
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={() => source.useServer(remember && !signingIn)}>Use server</Button>
          {!signingIn && (source.signIn
            ? <Button disabled={remember} onClick={() => setSigningIn(true)}>Sign in to Telegram</Button>
            : <Button disabled={remember} onClick={source.retry}>Try again</Button>)}
        </DialogFooter>
      </DialogContent>
    </Dialog>);
};
