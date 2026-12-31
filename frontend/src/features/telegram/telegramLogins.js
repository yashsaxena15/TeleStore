// Which TeleStore accounts have a Telegram login saved in this browser. Only a marker (the
// Telegram login itself is in this browser's IndexedDB): it lets the app know whether to connect,
// or to ask about Telegram on "Log out", without loading the Telegram library.
// Logins are kept per TeleStore account, so one person's Telegram is never used for another.
const KEY = "telestore_telegram_logins";

const read = () => {
    try {
        const saved = JSON.parse(localStorage.getItem(KEY) || "{}");
        return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    }
    catch {
        return {};
    }
};

export const sessionName = (accountId) => `telestore-telegram-${accountId}`;
export const savedLogin = (accountId) => (accountId && Object.hasOwn(read(), String(accountId)) ? read()[String(accountId)] : null);
export const hasSavedLogins = () => Object.keys(read()).length > 0;

export function rememberLogin(accountId, name) {
    localStorage.setItem(KEY, JSON.stringify({ ...read(), [accountId]: { name } }));
}

export function forgetLogin(accountId) {
    const { [String(accountId)]: _gone, ...rest } = read();
    localStorage.setItem(KEY, JSON.stringify(rest));
}
