// Photos' Locked folder, as in Google Photos (and the app): its own 4-digit PIN, separate from
// Files' Private Vault. The PIN lives on the server, so it is the same one as in the Android app.
// The keypad looks like the Private Vault's. Set up: the PIN twice; unlock: the PIN; "Forgot PIN?"
// (when the vault has a recovery email): an emailed code, then a new PIN twice.
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Delete, Loader2, Lock } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

export const LOCKED_STATUS_KEY = ["photos", "locked", "status"];

const HEADINGS = {
    setup: ["Set up your Locked folder", "Choose a 4-digit PIN. You'll use it here and in the TeleStore app."],
    confirm: ["Confirm your PIN", "Enter the same 4 digits again."],
    unlock: ["Locked folder", "Enter your 4-digit PIN"],
    code: ["Reset your PIN", ""],
    "new-pin": ["Choose a new PIN", "4 digits."],
    "new-confirm": ["Confirm your new PIN", "Enter the same 4 digits again."],
};

/**
 * Four dots and a 0–9 keypad (the digit keys and Backspace work too). It keeps the digits itself
 * and hands over each full PIN with [onComplete], then starts empty again.
 */
const Keypad = ({ onComplete, onInput, busy }) => {
    const [value, setValue] = useState("");
    // The latest value and handlers, so quick typing never works on a stale PIN
    const latest = useRef({});
    latest.current = { ...latest.current, onComplete, onInput, busy };
    if (latest.current.value === undefined) latest.current.value = "";
    const set = useCallback((v) => { latest.current.value = v; setValue(v); }, []);
    const press = useCallback((d) => {
        const { value: v, busy: b } = latest.current;
        if (b) return;
        latest.current.onInput?.();
        if (v.length + 1 < 4) return set(v + d);
        set("");
        latest.current.onComplete(v + d);
    }, [set]);
    const back = useCallback(() => set(latest.current.value.slice(0, -1)), [set]);
    useEffect(() => {
        const onKey = (e) => {
            if (e.target.closest?.("input, textarea")) return;
            if (/^[0-9]$/.test(e.key)) press(e.key);
            else if (e.key === "Backspace") back();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [press, back]);
    const key = "h-14 rounded-xl bg-muted/60 hover:bg-muted/80 active:scale-95 transition-all text-xl font-semibold flex items-center justify-center border border-border shadow-sm";
    return (<>
      <div className="flex justify-center items-center gap-4 py-2" role="status" aria-label={`${value.length} of 4 digits entered`}>
        {[0, 1, 2, 3].map((i) => (<span key={i} className={cn("w-4 h-4 rounded-full transition-all duration-200", value.length > i ? "bg-primary scale-110" : "border-2 border-border bg-muted")}/>))}
      </div>
      <div className="grid grid-cols-3 gap-3 max-w-[260px] mx-auto pt-2">
        {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => <button key={d} type="button" onClick={() => press(d)} disabled={busy} className={key}>{d}</button>)}
        <button type="button" onClick={() => set("")} disabled={busy || !value} className="h-14 rounded-xl hover:bg-muted/40 text-xs font-medium text-muted-foreground hover:text-foreground">Clear</button>
        <button type="button" onClick={() => press("0")} disabled={busy} className={key}>0</button>
        <button type="button" onClick={back} disabled={busy || !value} className="h-14 rounded-xl hover:bg-muted/60 text-muted-foreground hover:text-foreground grid place-items-center" aria-label="Delete digit"><Delete className="w-5 h-5"/></button>
      </div>
    </>);
};

/**
 * The PIN steps. [status]: the server's Locked folder status (decides set up or unlock).
 * [onUnlocked]: called once the PIN is set up, entered or reset (each also unlocks it).
 * [Title]: what renders the heading (a DialogTitle inside a dialog, else an h2).
 */
export const LockedPinPanel = ({ status, onUnlocked, Title = "h2", Description = "p" }) => {
    const [step, setStep] = useState(status?.is_setup ? "unlock" : "setup");
    // The step and first PIN as of the last digit (a quick typist can be ahead of a render)
    const now = useRef({});
    now.current = { ...now.current, step };
    const [code, setCode] = useState("");
    const [email, setEmail] = useState("");
    const [error, setError] = useState("");
    const [shake, setShake] = useState(false);
    const [busy, setBusy] = useState(false);
    useEffect(() => { setStep(status?.is_setup ? "unlock" : "setup"); }, [status?.is_setup]);

    const fail = (message) => {
        setError(message);
        setShake(true);
        setTimeout(() => setShake(false), 500);
    };
    const run = async (call) => {
        setBusy(true);
        try {
            await call();
            onUnlocked();
        } catch (e) {
            if (e?.status === 409) { setStep("unlock"); fail("The Locked folder already has a PIN. Enter it."); }
            else fail(e?.message || "That didn't work. Try again.");
        } finally {
            setBusy(false);
        }
    };
    const go = (next) => { now.current.step = next; setStep(next); };
    // Each step acts on a full PIN
    const enter = (value) => {
        const at = now.current.step;
        if (at === "unlock") run(() => api.lockedUnlock(value));
        else if (at === "setup" || at === "new-pin") { now.current.first = value; go(at === "setup" ? "confirm" : "new-confirm"); }
        else if (value !== now.current.first) { go(at === "confirm" ? "setup" : "new-pin"); fail("The PINs didn't match. Try again."); }
        else if (at === "confirm") run(() => api.lockedSetup(value));
        else run(() => api.lockedResetPin(code, value));
    };
    const forgot = async () => {
        setBusy(true);
        setError("");
        try {
            const res = await api.lockedForgotPin();
            setEmail(res?.masked_email || "");
            setCode("");
            setStep("code");
        } catch (e) { fail(e?.message || "Couldn't send the code."); }
        finally { setBusy(false); }
    };

    const [title, hint] = HEADINGS[step];
    return (<div className={cn("grid gap-5 text-center", shake && "animate-shake")}>
      <div className="flex flex-col items-center">
        <div className="w-14 h-14 rounded-2xl bg-primary/10 border border-primary/30 grid place-items-center mb-3"><Lock className="w-7 h-7 text-primary"/></div>
        <Title className="text-2xl font-semibold">{title}</Title>
        <Description className="text-sm text-muted-foreground mt-1">{step === "code" ? `We emailed a 6-digit code to ${email || "your recovery email"}.` : hint}</Description>
      </div>
      {step === "code" ? (<form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); if (code.length === 6) { setError(""); setStep("new-pin"); } }}>
          <Input autoFocus inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="123456" aria-label="Code from the email" className="text-center tracking-[8px] font-mono text-2xl"/>
          <Button type="submit" disabled={code.length !== 6}>Next</Button>
          <Button type="button" variant="ghost" onClick={() => setStep("unlock")}>Back</Button>
        </form>) : <Keypad onComplete={enter} onInput={() => setError("")} busy={busy}/>}
      {busy && <Loader2 className="w-5 h-5 mx-auto animate-spin text-muted-foreground"/>}
      {error && (<div role="alert" className="flex items-center justify-center gap-2 text-destructive text-xs font-medium bg-destructive/10 border border-destructive/20 py-2 px-3 rounded-lg">
          <AlertCircle className="w-4 h-4 shrink-0"/><span>{error}</span>
        </div>)}
      {step === "unlock" && status?.can_reset && <button type="button" onClick={forgot} disabled={busy} className="text-sm text-primary hover:underline">Forgot PIN?</button>}
    </div>);
};

/** The PIN steps in a dialog (setting up the Locked folder before the first move into it). */
export const LockedPinDialog = ({ open, status, onOpenChange, onUnlocked }) => (<Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="gphotos sm:max-w-md">
      {open && <LockedPinPanel status={status} onUnlocked={onUnlocked} Title={DialogTitle} Description={DialogDescription}/>}
    </DialogContent>
  </Dialog>);

/**
 * "Move to Locked folder" for the viewer and a selection: sets up the PIN first when there is
 * none yet, then moves. [move](ids, done): done runs after the move (the items leave the view).
 * Render [dialog] somewhere in the caller.
 */
export function useMoveToLocked() {
    const queryClient = useQueryClient();
    const [pending, setPending] = useState(null);
    const send = useCallback(async (ids, done) => {
        try {
            await api.lockedMove(ids, true);
            toast.success("Moved to Locked folder");
            queryClient.invalidateQueries({ queryKey: ["files"] });
            done?.();
        } catch (e) {
            // No PIN yet (set up elsewhere in between, or the status check failed): set it up first
            if (e?.status === 404) setPending({ ids, done, status: { is_setup: false } });
            else toast.error(e?.message || "Couldn't move them to the Locked folder.");
        }
    }, [queryClient]);
    const move = useCallback(async (ids, done) => {
        if (!ids.length) return;
        const status = await api.lockedStatus().catch(() => null);
        if (status && !status.is_setup) setPending({ ids, done, status });
        else send(ids, done);
    }, [send]);
    const dialog = (<LockedPinDialog open={Boolean(pending)} status={pending?.status} onOpenChange={(o) => !o && setPending(null)}
        onUnlocked={() => {
            const p = pending;
            setPending(null);
            queryClient.invalidateQueries({ queryKey: LOCKED_STATUS_KEY });
            if (p) send(p.ids, p.done);
        }}/>);
    return { move, dialog };
}
