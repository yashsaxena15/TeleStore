// What reading files is doing right now, so a player that stands still can say why.
const failures = new Map(); // file id → why the last read of it failed
const lastBytes = new Map(); // file id → when something of it last arrived
let limitedUntil = 0; // Telegram asked this account to wait until then

/** Every read reports here: its error, or nothing when it worked. */
export function noteRead(fileId, error) {
    if (error) failures.set(fileId, error);
    else {
        failures.delete(fileId);
        lastBytes.set(fileId, Date.now());
    }
}
export const readFailure = (fileId) => failures.get(fileId);
export const clearFailure = (fileId) => { failures.delete(fileId); };
export const stillArriving = (fileId, withinMs) => Date.now() - (lastBytes.get(fileId) ?? 0) < withinMs;

export function noteWait(ms) {
    limitedUntil = Math.max(limitedUntil, Date.now() + ms);
}
/** Did Telegram make this account wait just now (or is it still)? */
export const limitedLately = (withinMs = 20_000) => Date.now() - limitedUntil < withinMs;

/** Why something from Telegram stands still. */
export const stuckReason = () => (limitedLately()
    ? "Telegram is limiting your account's download speed right now. Accounts without Telegram Premium have to wait between bursts."
    : "This stood still for too long. The connection to Telegram may be slow right now.");
