import { beforeEach, describe, expect, it, vi } from "vitest";

const tg = vi.hoisted(() => ({ id: 111, inChannel: true, logOutFails: false, logOuts: 0 }));
vi.mock("@mtcute/web", () => ({
    TelegramClient: class {
        async signInQr() { return this.getMe(); }
        async getMe() { return { id: tg.id, displayName: "Someone" }; }
        async resolvePeer() { if (!tg.inChannel) throw new Error("unknown"); }
        async *iterDialogs() { }
        async logOut() { tg.logOuts++; if (tg.logOutFails) throw new Error("offline"); }
        async destroy() { }
    },
}));
const user = vi.hoisted(() => ({ telegramUserId: 111 }));
vi.mock("@/features/auth/authService", () => ({ default: { getCurrentUser: async () => user } }));
vi.mock("@/lib/api", () => ({ request: async (url) => (url === "/direct/config" ? { api_id: 1, api_hash: "x" } : { chat_id: -100 }) }));

describe("signing this browser in to Telegram", () => {
    let telegram;
    let logins;
    beforeEach(async () => {
        const kept = new Map([["auth_token", "t"]]);
        vi.stubGlobal("localStorage", { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) });
        vi.stubGlobal("navigator", { userAgent: "Chrome/1 Linux" }); // Node 20 has none
        vi.stubGlobal("indexedDB", { deleteDatabase: () => { const req = {}; queueMicrotask(() => req.onsuccess()); return req; } });
        Object.assign(tg, { id: 111, inChannel: true, logOutFails: false, logOuts: 0 });
        user.telegramUserId = 111;
        vi.resetModules();
        telegram = await import("./telegramClient");
        logins = await import("./telegramLogins");
    });

    it("accepts the linked account", async () => {
        await telegram.connect();
        await telegram.signIn();
        expect(telegram.getState()).toEqual({ status: "ready", name: "Someone" });
        expect(logins.savedLogin(111)).toEqual({ name: "Someone" });
    });
    it("signs any other account out again, even one that is in the storage channel", async () => {
        tg.id = 999;
        await telegram.connect();
        await telegram.signIn();
        expect(telegram.getState().status).toBe("signedOut");
        expect(telegram.getState().error).toMatch(/isn't the Telegram account linked/);
        expect(tg.logOuts).toBe(1);
        expect(logins.hasSavedLogins()).toBe(false);
        await expect(telegram.requireTelegram()).rejects.toThrow();
    });
    it("checks a login saved earlier too", async () => {
        logins.rememberLogin(111, "Someone");
        tg.id = 999;
        await telegram.connect();
        expect(telegram.getState().status).toBe("signedOut");
        expect(logins.hasSavedLogins()).toBe(false);
    });
    it("says to remove the device when Telegram couldn't be told", async () => {
        Object.assign(tg, { id: 999, logOutFails: true });
        await telegram.connect();
        await telegram.signIn();
        expect(telegram.getState().error).toMatch(/Settings > Devices/);
        expect(logins.hasSavedLogins()).toBe(false);
    });
    it("refuses the linked account when it isn't in the storage channel", async () => {
        tg.inChannel = false;
        await telegram.connect();
        await telegram.signIn();
        expect(telegram.getState().error).toMatch(/storage channel/);
        expect(tg.logOuts).toBe(1);
    });
    it("asks to link Telegram first when the TeleStore account has none", async () => {
        user.telegramUserId = undefined;
        await telegram.connect();
        expect(telegram.getState().status).toBe("unlinked");
    });
});
