import { beforeEach, describe, expect, it, vi } from "vitest";

const from = vi.hoisted(() => ({ found: [], save: null, server: null, saved: [] }));
vi.mock("@/features/telegram/mediaSource", () => ({
    isInChannel: (item) => Boolean(item?.id && !item.is_cloud), resolveDownload: async () => (from.found.length > 1 ? from.found.shift() : from.found[0]),
    setPlaysFromServer: () => { }, serverUntilReload: () => { },
}));
vi.mock("@/features/telegram/telegramStream", () => ({ saveToDisk: (id, options) => { from.saved.push(id); return from.save(id, options); } }));
vi.mock("@/lib/utils", () => ({ downloadFile: (...args) => from.server(...args) }));
vi.mock("@/lib/logger", () => ({ default: { info() { }, error() { }, warn() { } } }));

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const item = { id: "f1", name: "a.mkv", file_path: "/Home" };

describe("downloads", () => {
    let manager;
    let ask;
    beforeEach(async () => {
        const kept = new Map();
        vi.stubGlobal("localStorage", { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) });
        vi.resetModules();
        ({ downloadManager: manager } = await import("./downloadManager"));
        ask = await import("@/features/telegram/downloadSource");
        from.found = [{ from: "telegram" }];
        from.save = async () => { };
        from.server = vi.fn(async () => "blob:x");
        from.saved = [];
    });
    const add = async (it = item, url = "/dl/a.mkv") => { const id = manager.addDownload(url, "a.mkv", it); await settle(); return manager.getDownloadById(id); };

    it("come straight from Telegram, without the server", async () => {
        const d = await add();
        expect(d).toMatchObject({ status: "completed", direct: true, progress: 100 });
        expect(from.saved).toEqual(["f1"]);
        expect(from.server).not.toHaveBeenCalled();
    });
    it("use the server for the rest: ZIPs, Google Drive, and files only the server has", async () => {
        for (const other of [null, { ...item, is_cloud: true }]) {
            const d = await add(other);
            expect(d.status).toBe("completed");
            expect(d.direct).toBeUndefined(); // the row just says "Download"
        }
        from.found = [{ from: "server" }];
        expect(await add()).toMatchObject({ status: "completed", direct: false });
        expect(from.saved).toEqual([]);
        expect(from.server).toHaveBeenCalledTimes(3);
    });
    it("ask before using the server, once for everything waiting", async () => {
        from.found = [{ ask: true, signIn: false, error: "broken" }];
        const list = [];
        for (let i = 0; i < 5; i++) list.push(await add());
        expect(list[0]).toMatchObject({ status: "downloading", asking: true });
        expect(ask.currentQuestion()).toMatchObject({ error: "broken" });
        expect(from.server).not.toHaveBeenCalled();
        ask.currentQuestion().give("server");
        await settle();
        expect(list.every((d) => d.status === "completed" && d.direct === false)).toBe(true);
        expect(ask.currentQuestion()).toBe(null);
    });
    it("wait, without the server, when the question is closed; resuming asks again", async () => {
        from.found = [{ ask: true, signIn: true }, { from: "telegram" }];
        const d = await add();
        ask.currentQuestion().give(null);
        await settle();
        expect(d.status).toBe("paused");
        manager.resumeDownload(d.id);
        await settle();
        expect(d).toMatchObject({ status: "completed", direct: true });
        expect(from.server).not.toHaveBeenCalled();
    });
    it("ask when Telegram fails halfway, and can try again", async () => {
        let tries = 0;
        from.save = async () => { if (!tries++) throw new Error("gone"); };
        const d = await add();
        expect(ask.currentQuestion()).toMatchObject({ error: "gone", signIn: false });
        ask.currentQuestion().give("retry");
        await settle();
        expect(d).toMatchObject({ status: "completed", direct: true });
        expect(from.server).not.toHaveBeenCalled();
    });
    it("can be paused and resumed while the file is still being looked up", async () => {
        let runs = 0;
        from.save = async (_, { signal }) => {
            runs++;
            await new Promise((resolve) => { setTimeout(resolve, 15); });
            signal.throwIfAborted();
        };
        const d = await add();
        manager.pauseDownload(d.id);
        manager.resumeDownload(d.id);
        await new Promise((resolve) => { setTimeout(resolve, 60); });
        expect(runs).toBe(2);
        expect(d.status).toBe("completed");
    });
    it("pause and go on at the same place, or are cancelled", async () => {
        const did = [];
        from.save = (_, { signal, onControls }) => new Promise((resolve, reject) => {
            onControls({ pause: () => did.push("pause"), resume: () => { did.push("resume"); resolve(); } });
            signal.addEventListener("abort", () => reject(signal.reason));
        });
        const d = await add();
        manager.pauseDownload(d.id);
        expect(d.status).toBe("paused");
        manager.resumeDownload(d.id);
        await settle();
        expect(did).toEqual(["pause", "resume"]);
        expect(from.saved).toEqual(["f1"]);
        expect(d.status).toBe("completed");
        const other = await add();
        manager.pauseDownload(other.id);
        manager.cancelDownload(other.id);
        await settle();
        expect(other.status).toBe("cancelled");
    });
});
