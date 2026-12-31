import { afterEach, describe, expect, it, vi } from "vitest";
import { limitedLately, noteRead, noteWait, readFailure, stillArriving } from "./readStatus";
import { stuckReason } from "./useMediaSource";

describe("why something stands still", () => {
    afterEach(() => vi.useRealTimers());

    it("only blames Telegram's limit when Telegram really asked to wait", () => {
        vi.useFakeTimers({ now: 1_000_000 });
        expect(stuckReason()).not.toMatch(/limiting/);
        noteWait(12_000);
        expect(limitedLately()).toBe(true);
        expect(stuckReason()).toMatch(/limiting your account/);
        vi.advanceTimersByTime(40_000);
        expect(stuckReason()).not.toMatch(/limiting/);
    });
    it("knows whether something still arrives, and the last failure", () => {
        vi.useFakeTimers({ now: 2_000_000 });
        expect(stillArriving("a", 15_000)).toBe(false);
        noteRead("a", "gone");
        expect(readFailure("a")).toBe("gone");
        noteRead("a");
        expect(readFailure("a")).toBeUndefined();
        expect(stillArriving("a", 15_000)).toBe(true);
        vi.advanceTimersByTime(16_000);
        expect(stillArriving("a", 15_000)).toBe(false);
    });
});
