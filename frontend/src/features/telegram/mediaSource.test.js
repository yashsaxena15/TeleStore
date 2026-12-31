import { beforeEach, describe, expect, it, vi } from "vitest";

const telegram = vi.hoisted(() => ({ open: async () => ({}), state: { status: "ready" } }));
const server = vi.hoisted(() => ({ ordered: async () => null }));
vi.mock("./telegramFiles", () => ({ openFile: (id) => telegram.open(id), serveTelegram: () => { } }));
vi.mock("./serverFiles", () => ({ orderedThroughServer: (media) => server.ordered(media) }));
vi.mock("./telegramClient", () => ({ getState: () => telegram.state, friendly: (e) => e.message }));

const video = (over = {}, item = {}) => ({ url: "/dl/a.mp4", fileName: "a.mp4", fileItem: { id: "f1", file_path: "/Home", ...item }, ...over });

describe("where media plays from", () => {
    let source;
    let kept;
    const signedIn = () => kept.set("telestore_telegram_logins", '{"1":{"name":"A"}}');
    beforeEach(async () => {
        kept = new Map();
        vi.stubGlobal("localStorage", { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) });
        vi.stubGlobal("navigator", { serviceWorker: { controller: {}, getRegistration: async () => ({}) } });
        telegram.open = async () => ({});
        telegram.state = { status: "ready" };
        server.ordered = async () => null;
        vi.stubGlobal("window", {});
        vi.resetModules();
        source = await import("./mediaSource");
    });

    it("only offers Telegram for the person's own files that a browser plays as they are", () => {
        expect(source.canBeDirect(video())).toBe(true);
        expect(source.canBeDirect(video({ fileName: "Song.FLAC" }))).toBe(true);
        expect(source.canBeDirect(video({ fileName: "a.mkv" }))).toBe(false);
        expect(source.canBeDirect(video({ url: "blob:x" }))).toBe(false);
        expect(source.canBeDirect(video({}, { is_cloud: true }))).toBe(false);
        expect(source.canBeDirect(video({}, { file_path: "/Vault/x" }))).toBe(false);
        expect(source.canBeDirect(video({}, { file_path: "/Telegram Inbox" }))).toBe(false);
        expect(source.canBeDirect(video({}, { file_path: "/Home/Vault stories" }))).toBe(true);
        expect(source.canBeDirect(video({ fileItem: undefined }))).toBe(false);
        expect(source.canBeDirect(null)).toBe(false);
    });
    it("plays straight from Telegram when signed in", async () => {
        signedIn();
        expect(await source.resolveSource(video())).toEqual({ status: "play", direct: true, url: "/tg/f1" });
    });
    it("asks when there is no Telegram sign-in", async () => {
        expect(await source.resolveSource(video())).toEqual({ status: "ask", signIn: true });
        telegram.state = { status: "signedOut", error: "ended" };
        telegram.open = async () => { throw new Error("x"); };
        signedIn();
        expect(await source.resolveSource(video())).toEqual({ status: "ask", signIn: true, error: "ended" });
    });
    it("asks, never the server on its own, when Telegram fails or doesn't answer", async () => {
        signedIn();
        telegram.open = async () => { throw new Error("broken"); };
        expect(await source.resolveSource(video())).toEqual({ status: "ask", signIn: false, error: "broken" });
        telegram.open = () => new Promise(() => { });
        const slow = await source.resolveSource(video(), { patience: 5 });
        expect(slow.status).toBe("ask");
        expect(slow.error).toMatch(/didn't answer/);
    });
    it("uses the server for a file that only opens there", async () => {
        signedIn();
        telegram.open = async () => { throw Object.assign(new Error("vault"), { notDirect: true }); };
        expect(await source.resolveSource(video())).toEqual({ status: "play", direct: false });
    });
    it("keeps the choice of the server, for this browser or until a reload", async () => {
        signedIn();
        source.setPlaysFromServer(true);
        expect((await source.resolveSource(video())).direct).toBe(false);
        source.setPlaysFromServer(false);
        expect((await source.resolveSource(video())).direct).toBe(true);
        source.serverUntilReload();
        expect((await source.resolveSource(video())).direct).toBe(false);
        expect(source.playsFromServer()).toBe(false);
    });
    it("uses the server where the site has no service worker", async () => {
        signedIn();
        vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => undefined } });
        expect((await source.resolveSource(video())).direct).toBe(false);
        vi.stubGlobal("navigator", {});
        expect((await source.resolveSource(video())).direct).toBe(false);
    });
    it("plays in playing order through the server when the file needs it", async () => {
        source.setPlaysFromServer(true);
        server.ordered = async () => "/tg/server.f1";
        expect(await source.resolveSource(video())).toEqual({ status: "play", direct: false, url: "/tg/server.f1" });
        server.ordered = async () => { throw new Error("no"); };
        expect(await source.serverSource(video())).toEqual({ status: "play", direct: false });
    });
    it("downloads any of the person's own files from Telegram, whatever their kind", async () => {
        signedIn();
        const item = { id: "f1", name: "film.mkv", file_path: "/Home" };
        expect(await source.resolveDownload(item)).toEqual({ from: "telegram" });
        for (const other of [{ is_cloud: true }, { is_vault: true }, { file_path: "/Vault" }, { file_path: "/Telegram Inbox" }, { type: "folder" }, { id: undefined }])
            expect(await source.resolveDownload({ ...item, ...other })).toEqual({ from: "server" });
        source.setPlaysFromServer(true);
        expect(await source.resolveDownload(item)).toEqual({ from: "server" });
    });
    it("asks before a download uses the server", async () => {
        const item = { id: "f1", name: "a.zip", file_path: "/Home" };
        expect(await source.resolveDownload(item)).toEqual({ ask: true, signIn: true });
        signedIn();
        telegram.open = async () => { throw new Error("broken"); };
        expect(await source.resolveDownload(item)).toEqual({ ask: true, signIn: false, error: "broken" });
        telegram.open = async () => { throw Object.assign(new Error("shared"), { notDirect: true }); };
        expect(await source.resolveDownload(item)).toEqual({ from: "server" });
    });
});
