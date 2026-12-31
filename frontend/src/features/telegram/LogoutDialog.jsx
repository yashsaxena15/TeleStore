import { useState } from "react";
import { toast } from "sonner";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Checkbox } from "@/components/ui/checkbox";

/** "Log out" when this browser also has a Telegram sign-in: keep it (no new QR scan next time) or end it. */
export const LogoutDialog = ({ open, onClose, onLogout }) => {
    const [both, setBoth] = useState(false);
    const [busy, setBusy] = useState(false);

    const confirm = async () => {
        setBusy(true);
        try {
            if (both) {
                const { signOut } = await import("./telegramClient");
                if (!(await signOut())) toast.warning("Telegram couldn't be reached", { description: "Its sign-in was removed from this browser. Also remove it in Telegram: Settings > Devices.", duration: 15_000 });
            }
        }
        catch (error) {
            // Still signed in to both: leaving now would keep Telegram here against the person's choice
            toast.error("Couldn't sign out of Telegram", { description: error.message });
            setBusy(false);
            return;
        }
        await onLogout();
        setBusy(false);
        onClose();
    };

    return (<AlertDialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Log out of TeleStore?</AlertDialogTitle>
          <AlertDialogDescription>Your Telegram sign-in stays in this browser unless you tick the box, so you won't need to scan the QR code again.</AlertDialogDescription>
        </AlertDialogHeader>
        <label className="flex items-start gap-3 text-sm cursor-pointer">
          <Checkbox className="mt-0.5" checked={both} disabled={busy} onCheckedChange={(v) => setBoth(v === true)}/>
          <span>Also sign out of Telegram on this browser
            <span className="block text-xs text-muted-foreground">Tick this on a shared or borrowed computer.</span></span>
        </label>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={busy} onClick={(e) => { e.preventDefault(); confirm(); }}>{busy ? "Logging out…" : "Log out"}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>);
};
