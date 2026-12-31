import { describe, expect, it } from "vitest";
import { requestGate } from "./requestGate";

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

describe("requestGate", () => {
    it("runs a few at a time, what's being watched before downloads", async () => {
        const gate = requestGate(2);
        const order = [];
        let running = 0;
        let most = 0;
        const job = (name, rank) => gate.run(async () => { order.push(name); most = Math.max(most, ++running); await wait(3); running--; }, { rank });
        await Promise.all([job("d1", 0), job("d2", 0), job("d3", 0), job("v1", 1), job("v2", 2)]);
        expect(order).toEqual(["d1", "d2", "v2", "v1", "d3"]);
        expect(most).toBe(2);
    });
    it("holds every request back while told to wait, then goes on", async () => {
        const gate = requestGate(3);
        gate.quiet(40);
        const began = Date.now();
        await Promise.all([gate.run(async () => { }), gate.run(async () => { })]);
        expect(Date.now() - began).toBeGreaterThanOrEqual(38);
    });
    it("lets one that has to ask again keep its place", async () => {
        const gate = requestGate(2);
        const order = [];
        const block = async (name) => {
            const turn = gate.takeTurn();
            for (let refused = name === 1; ; refused = false) {
                const got = await gate.run(async () => { if (refused) { gate.quiet(10); return null; } order.push(name); return name; }, { turn });
                if (got) return;
            }
        };
        await Promise.all([1, 2, 3, 4, 5].map(block));
        expect(order.indexOf(1)).toBeLessThan(2); // only the one already running got ahead
    });
    it("takes a stopped request out of the queue and keeps going after a failure", async () => {
        const gate = requestGate(1);
        const first = gate.run(async () => { await wait(5); throw new Error("no"); });
        const abort = new AbortController();
        let ran = false;
        const stopped = gate.run(async () => { ran = true; }, { signal: abort.signal });
        abort.abort();
        await expect(stopped).rejects.toThrow();
        await expect(first).rejects.toThrow("no");
        expect(await gate.run(async () => 7)).toBe(7);
        expect(ran).toBe(false);
    });
});
