import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { encode } from "uqr";
import { Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, SettingsPanel, StatusPill } from "@/features/settings/SettingsUi";
import { cancelSignIn, connect, getState, sendPassword, signIn, signOut, subscribe } from "./telegramClient";

export const useTelegram = () => useSyncExternalStore(subscribe, getState);

const QrCode = ({ text }) => {
    const { path, size } = useMemo(() => {
        const qr = encode(text, { border: 3 });
        return { size: qr.size, path: qr.data.flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ""))).join("") };
    }, [text]);
    return (<svg role="img" aria-label="QR code to sign in to Telegram" viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className="w-56 h-56 rounded-lg bg-white">
      <path d={path} fill="#000"/>
    </svg>);
};

const PasswordForm = ({ error }) => {
    const [password, setPassword] = useState("");
    return (<form className="grid gap-3 max-w-sm" onSubmit={(e) => { e.preventDefault(); sendPassword(password); setPassword(""); }}>
      <Field label="Telegram two-step verification password" htmlFor="tg-password" hint="It goes to Telegram only and isn't saved.">
        <Input id="tg-password" type="password" autoComplete="off" autoFocus value={password} onChange={(e) => setPassword(e.target.value)}/>
      </Field>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!password}>Continue</Button>
        <Button type="button" size="sm" variant="ghost" onClick={cancelSignIn}>Cancel</Button>
      </div>
    </form>);
};

/** Signs this browser in to Telegram, so files go straight between Telegram and this computer. */
export const TelegramPanel = ({ onSignedIn }) => {
    const state = useTelegram();
    useEffect(() => { connect(); }, []);
    const start = () => signIn().then(() => { if (getState().status === "ready") onSignedIn?.(); });

    const end = async () => {
        try {
            if (await signOut()) toast.success("Signed out of Telegram on this browser");
            else toast.warning("Removed from this browser", { description: "Telegram couldn't be reached. Also remove it in Telegram: Settings > Devices." });
        }
        catch (error) {
            toast.error(error.message);
        }
    };
    const busy = { off: "Connecting to Telegram…", connecting: "Connecting to Telegram…", checking: "Checking your Telegram account…" }[state.status];

    return (<SettingsPanel icon={Send} title="Telegram on this browser" description="Optional. Lets this browser move your files straight to and from Telegram. The sign-in stays in this browser only."
        actions={state.status === "ready" && <Button variant="outline" size="sm" className="h-8" onClick={end}>Sign out of Telegram</Button>}>
      {busy && <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin"/>{busy}</p>}
      {state.status === "ready" && <p className="text-sm flex items-center gap-2">Signed in as {state.name} <StatusPill tone="success">Connected</StatusPill></p>}
      {state.status === "unlinked" && (<div className="grid gap-3 justify-items-start">
          <p className="text-sm">{state.error}</p>
          <Button asChild size="sm" variant="outline"><a href="/settings?tab=account">Open Account settings</a></Button>
        </div>)}
      {state.status === "signedOut" && (<div className="grid gap-3 justify-items-start">
          {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
          <ul className="text-sm text-muted-foreground list-disc pl-5 grid gap-1">
            <li>Use the Telegram account linked to your TeleStore account. Any other is signed out again.</li>
            <li>Only sign in on a computer you trust: this sign-in can open your whole Telegram account.</li>
            <li>Never scan a code someone else sends or shows you.</li>
          </ul>
          <Button size="sm" onClick={start}>Sign in with a QR code</Button>
        </div>)}
      {state.status === "qr" && (<div className="grid gap-3 justify-items-start">
          <QrCode text={state.url}/>
          <p className="text-sm">On your phone, open Telegram, then Settings &gt; Devices &gt; Link Desktop Device, and scan this code.</p>
          <Button size="sm" variant="ghost" onClick={cancelSignIn}>Cancel</Button>
        </div>)}
      {state.status === "password" && <PasswordForm error={state.error}/>}
      {state.status === "error" && (<div className="grid gap-3 justify-items-start">
          <p role="alert" className="text-sm text-destructive">{state.error}</p>
          <Button size="sm" variant="outline" onClick={connect}>Try again</Button>
        </div>)}
    </SettingsPanel>);
};
