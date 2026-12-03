import { describe, it, expect } from "vitest";
import { hiddenCrumbs } from "./breadcrumbs";

// Home › My Drive › Games › Grand Theft Auto 6 › Grand Theft Auto VI [FitGirl Repack]
const GTA = [70, 80, 70, 160, 220];

describe("a long path collapses like Google Drive's", () => {
    it("shows everything when it fits", () => {
        expect(hiddenCrumbs(GTA, 2000)).toEqual([]);
    });
    it("hides the middle folders, keeping the first and as many of the last as fit", () => {
        // 70 + 18 + 34 (…) + 18 + 220 + 18 + 160 = 538: My Drive and Games go in the menu
        expect(hiddenCrumbs(GTA, 560)).toEqual([1, 2]);
        // Room for one more: only My Drive is hidden
        expect(hiddenCrumbs(GTA, 640)).toEqual([1]);
    });
    it("always keeps the current folder, even when nothing else fits", () => {
        expect(hiddenCrumbs(GTA, 100)).toEqual([1, 2, 3]);
    });
    it("never collapses one or two folders", () => {
        expect(hiddenCrumbs([300, 400], 50)).toEqual([]);
        expect(hiddenCrumbs([300], 50)).toEqual([]);
    });
});
