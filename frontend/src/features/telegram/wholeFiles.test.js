import { beforeEach, describe, expect, it, vi } from "vitest";

const from = vi.hoisted(() => ({ open: null, range: null }));
vi.mock("./telegramFiles", () => ({ openFile: (id) => from.open(id) }));
vi.mock("./blockReader", () => ({ readRange: (...a) => from.range(...a) }));
import { readWhole, safeType, wholeUrl } from "./wholeFiles";

describe("safeType", () => {
    it("never lets a file run as a page of this site", () => {
        for (const name of ["a.html", "a.HTM", "a.js", "a.xml", "a.css"]) expect(safeType(name)).toMatch(/^text\/plain/);
        for (const name of ["a.svg", "a.xhtml", "a.exe", "noname", ""]) expect(safeType(name)).toBe("application/octet-stream");
        expect(safeType("a.pdf")).toBe("application/pdf");
        expect(safeType("a.JPG")).toBe("image/jpeg");
    });
});

describe("readWhole", () => {
    let kept;
    let made;
    let revoked;
    beforeEach(() => {
        kept = new Map([["auth_token", `t${Math.random()}`]]); // another sign-in: nothing is kept from before
        globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null };
        made = 0;
        revoked = [];
        URL.createObjectURL = () => `blob:${++made}`;
        URL.revokeObjectURL = (url) => revoked.push(url);
        from.open = vi.fn(async (id) => ({ name: `${id}.txt`, size: 6 }));
        from.range = async function* () { yield new Uint8Array(4); yield new Uint8Array(2); };
    });
    it("reads a file once and says how far it is", async () => {
        const steps = [];
        const url = await readWhole({ id: "a", name: "a.txt" }, { onProgress: (done, total) => steps.push([done, total]) });
        expect(steps).toEqual([[4, 6], [6, 6]]);
        expect(await readWhole({ id: "a", name: "a.txt" })).toBe(url);
        expect(from.open).toHaveBeenCalledTimes(1);
    });
    it("forgets everything when someone else signs in", async () => {
        const url = await readWhole({ id: "b", name: "b.txt" });
        kept.set("auth_token", "other");
        expect(wholeUrl("b")).toBeUndefined();
        expect(revoked).toContain(url);
    });
    it("stops with a reason when nothing arrives", async () => {
        vi.useFakeTimers();
        from.range = async function* (file, start, end, { signal }) {
            await new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); });
            yield new Uint8Array(1);
        };
        const reading = expect(readWhole({ id: "c", name: "c.txt" })).rejects.toThrow(/stood still/);
        await vi.advanceTimersByTimeAsync(26_000);
        await reading;
        vi.useRealTimers();
    });
});
