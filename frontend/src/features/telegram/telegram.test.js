import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { beforeEach, describe, expect, it } from "vitest";
import { BLOCK, blocksFor, inOrder } from "./telegramRanges";
import { forgetLogin, hasSavedLogins, rememberLogin, savedLogin } from "./telegramLogins";

describe("blocksFor", () => {
    const parts = [{ start: 0, size: BLOCK * 2 + 10 }, { start: BLOCK * 2 + 10, size: 100 }];
    const total = BLOCK * 2 + 110;
    const covered = (start, end) => [...blocksFor(parts, start, end)].map((b) => [parts[b.part].start + b.offset + b.skip, b.take]);

    it("covers exactly the bytes asked for, in order, across parts", () => {
        for (const [start, end] of [[0, total - 1], [5, 5], [BLOCK - 1, BLOCK], [BLOCK * 2 + 9, BLOCK * 2 + 10], [BLOCK * 2 + 50, total - 1], [100, BLOCK * 2 + 20]]) {
            let at = start;
            for (const [from, take] of covered(start, end)) {
                expect(from).toBe(at);
                expect(take).toBeGreaterThan(0);
                at += take;
            }
            expect(at).toBe(end + 1);
        }
    });
    it("only asks Telegram for offsets it accepts", () => {
        for (const block of blocksFor(parts, 12345, total - 1)) expect(block.offset % BLOCK).toBe(0);
    });
});

describe("inOrder", () => {
    it("keeps the order when later ones finish first, and never runs more than allowed", async () => {
        let running = 0;
        let most = 0;
        const got = [];
        const work = async (n) => {
            most = Math.max(most, ++running);
            await new Promise((resolve) => { setTimeout(resolve, 12 - n * 2); });
            running--;
            return n;
        };
        for await (const n of inOrder([1, 2, 3, 4, 5], work, 3)) got.push(n);
        expect(got).toEqual([1, 2, 3, 4, 5]);
        expect(most).toBe(3);
    });
    it("reports a failure at its place", async () => {
        const got = [];
        await expect((async () => {
            for await (const n of inOrder([1, 2, 3], async (n) => { if (n === 2) throw new Error("no"); return n; }, 3)) got.push(n);
        })()).rejects.toThrow("no");
        expect(got).toEqual([1]);
    });
});

describe("saved logins", () => {
    beforeEach(() => {
        const kept = new Map();
        globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k) };
    });
    it("belong to one TeleStore account each", () => {
        rememberLogin("111", "A");
        expect(savedLogin("111")).toEqual({ name: "A" });
        expect(savedLogin(111)).toEqual({ name: "A" });
        expect(savedLogin("222")).toBe(null);
        expect(savedLogin(undefined)).toBe(null);
        rememberLogin("222", "B");
        forgetLogin("111");
        expect(savedLogin("111")).toBe(null);
        expect(savedLogin("222")).toEqual({ name: "B" });
        forgetLogin("222");
        expect(hasSavedLogins()).toBe(false);
    });
    it("survive a damaged marker", () => {
        localStorage.setItem("telestore_telegram_logins", "{oops");
        expect(savedLogin("111")).toBe(null);
    });
});

describe("service worker /tg/", () => {
    // public/sw.js run on its own, with an open page that serves `content`
    const run = (content, file, headers = {}, query = "") => {
        const handlers = {};
        const asked = [];
        const page = {
            id: "p1",
            postMessage: (message, [port]) => {
                asked.push(message);
                let at = 0;
                let end = 0;
                port.onmessage = ({ data }) => {
                    if (data.type === "read") { at = data.start; end = data.end; }
                    if (data.type === "next") {
                        if (at > end) return port.postMessage({ done: true });
                        const to = Math.min(end + 1, at + 4);
                        const bytes = content.slice(at, to).buffer;
                        at = to;
                        port.postMessage({ bytes }, [bytes]);
                    }
                };
                port.postMessage(file ? { file } : {});
            },
        };
        const self = { addEventListener: (type, fn) => { handlers[type] = fn; }, location: { origin: "https://site" }, clients: { matchAll: async () => [page] } };
        vm.runInNewContext(fs.readFileSync(path.resolve("public/sw.js"), "utf8"), { self, URL, Response, ReadableStream, MessageChannel, Uint8Array, Error, setTimeout, clearTimeout, caches: {}, fetch });
        let answer;
        handlers.fetch({ clientId: "p1", request: { method: "GET", url: `https://site/tg/abc${query}`, headers: new Headers(headers), mode: "no-cors" }, respondWith: (r) => { answer = r; } });
        return { answer, asked };
    };
    const content = Uint8Array.from({ length: 10 }, (_, i) => i);
    const file = { name: "a'b (1).mp4", size: 10, mime: "video/mp4" };
    const bytes = async (response) => [...new Uint8Array(await response.arrayBuffer())];

    it("sends a whole file, sandboxed", async () => {
        const { answer, asked } = run(content, file);
        const response = await answer;
        expect(asked[0]).toEqual({ type: "tg-open", fileId: "abc" });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-security-policy")).toContain("sandbox");
        expect(response.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''a%27b%20%281%29.mp4");
        expect(await bytes(response)).toEqual([...content]);
    });
    it("answers ranges, as video seeking needs", async () => {
        const middle = await run(content, file, { range: "bytes=3-8" }).answer;
        expect(middle.status).toBe(206);
        expect(middle.headers.get("content-range")).toBe("bytes 3-8/10");
        expect(await bytes(middle)).toEqual([3, 4, 5, 6, 7, 8]);
        expect(await bytes(await run(content, file, { range: "bytes=7-" }).answer)).toEqual([7, 8, 9]);
        expect(await bytes(await run(content, file, { range: "bytes=-2" }).answer)).toEqual([8, 9]);
        expect((await run(content, file, { range: "bytes=10-" }).answer).status).toBe(416);
    });
    it("never shows a file that could run as a page of the site", async () => {
        for (const mime of ["text/html", "image/svg+xml", "application/xhtml+xml", "text/javascript"])
            expect((await run(content, { ...file, mime }).answer).headers.get("content-disposition")).toMatch(/^attachment/);
        expect((await run(content, file, {}, "?download=1").answer).headers.get("content-disposition")).toMatch(/^attachment/);
    });
    it("says so when no open page is signed in to Telegram", async () => {
        expect((await run(content, null).answer).status).toBe(503);
    });
});
