import { beforeEach, describe, expect, it, vi } from "vitest";

const to = vi.hoisted(() => ({ target: null, answer: null, send: null }));
vi.mock("@/lib/api", () => ({ getApiBaseUrl: () => "" }));
vi.mock("@/features/auth/authService", () => ({ default: { getAuthHeaders: () => ({}) } }));
vi.mock("@/lib/logger", () => ({ default: { info() { }, warn() { }, error() { } } }));
vi.mock("@/features/telegram/downloadSource", () => ({ chooseUploadTarget: (...a) => to.target(...a), askDownloadSource: (...a) => to.answer(...a) }));
vi.mock("@/features/telegram/telegramFiles", () => ({ uploadFile: (...a) => to.send(...a) }));
vi.mock("@/features/telegram/uploadPreview", () => ({ makePreview: async () => null }));
vi.mock("@/features/telegram/telegramClient", () => ({ friendly: (e) => e.message }));
import { UploadManager } from "./uploadManager";

const file = { name: "a.jpg", size: 100, lastModified: 1 };
const until = (test) => vi.waitFor(() => { if (!test()) throw new Error("not yet"); });

describe("uploads straight to Telegram", () => {
    let manager;
    let server;
    beforeEach(() => {
        manager = new UploadManager();
        server = [];
        globalThis.localStorage = { getItem: () => null, setItem() { } };
        globalThis.window = { dispatchEvent: vi.fn() };
        globalThis.CustomEvent = class { constructor(type, init) { Object.assign(this, { type }, init); } };
        globalThis.fetch = vi.fn(async (url) => {
            server.push(url);
            return { ok: true, status: 200, json: async () => (url.endsWith("/init") ? { upload_id: "s", chunk_size: 100 } : { status: "completed", file: { id: "s" } }) };
        });
        file.slice = () => "bytes";
        to.target = vi.fn(async () => ({ from: "telegram" }));
        to.answer = vi.fn();
        to.send = vi.fn(async () => ({ id: "n" }));
    });
    const add = () => manager.getUpload(manager.addUpload(file, "/Home"));

    it("never touches the server's upload", async () => {
        const up = add();
        await until(() => up.status === "completed");
        expect(up).toMatchObject({ direct: true, progress: 100, resultFile: { id: "n" } });
        expect(server).toEqual([]);
        expect(window.dispatchEvent.mock.calls[0][0].type).toBe("uploadCompleted");
        expect(manager.hasActiveUploads()).toBe(false);
    });
    it("uses the server for all that wait once it was chosen", async () => {
        to.target = vi.fn(async () => ({ from: "server", chosen: true }));
        const all = [add(), add(), add(), add()];
        await until(() => all.every((up) => up.status === "completed"));
        expect(all.map((up) => up.direct)).toEqual([false, false, false, false]);
        expect(to.target.mock.calls.length).toBeLessThanOrEqual(2); // the two that were already running
        expect(to.send).not.toHaveBeenCalled();
    });
    it("pauses in place, and goes on", async () => {
        let go;
        let gate;
        to.send = vi.fn(async (f, path, options) => { gate = options.gate; await new Promise((r) => { go = r; }); await gate(); return { id: "n" }; });
        const up = add();
        await until(() => gate);
        manager.pauseUpload(up.id);
        go();
        await new Promise((r) => { setTimeout(r, 20); });
        expect(up.status).toBe("paused");
        manager.resumeUpload(up.id);
        await until(() => up.status === "completed");
        expect(to.send).toHaveBeenCalledTimes(1);
    });
    it("asks when Telegram fails, and tries again", async () => {
        to.send = vi.fn().mockRejectedValueOnce(new Error("broken")).mockResolvedValueOnce({ id: "n" });
        to.answer = vi.fn(async () => "retry");
        const up = add();
        await until(() => up.status === "completed");
        expect(to.answer).toHaveBeenCalledWith({ action: "upload", name: "a.jpg", error: "broken" });
        expect(server).toEqual([]);
    });
    it("doesn't offer the server for what TeleStore refused, and only saves again when only that was left", async () => {
        const finish = vi.fn(async () => ({ id: "n" }));
        to.send = vi.fn().mockRejectedValueOnce(Object.assign(new Error("no answer"), { serverSaid: true, finish }));
        const up = add();
        await until(() => up.status === "failed");
        expect(to.answer).not.toHaveBeenCalled();
        manager.retryUpload(up.id);
        await until(() => up.status === "completed");
        expect(finish).toHaveBeenCalledTimes(1);
        expect(to.send).toHaveBeenCalledTimes(1);
    });
    it("can't be cancelled any more once it's being saved", async () => {
        let go;
        to.send = vi.fn(async (f, path, { onSaving }) => { onSaving(); await new Promise((r) => { go = r; }); return { id: "n" }; });
        const up = add();
        await until(() => go);
        manager.cancelUpload(up.id);
        go();
        await until(() => up.status === "completed");
    });
});
