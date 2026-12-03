import { describe, it, expect } from "vitest";
import { clampPan, MAX_ZOOM, NO_ZOOM, panBy, toggleZoom, wheelFactor, zoomAt } from "./zoom";

const W = 1000;
const H = 600;

describe("zooming a photo or video like Google Photos", () => {
    it("keeps the spot under the pointer still", () => {
        // Zoom 2× at 200 px right of centre: that spot stays at 200 px
        const z = zoomAt(NO_ZOOM, 2, 200, 0, W, H);
        expect(z.scale).toBe(2);
        expect(z.x).toBe(-200);
        expect(z.x + 200 * z.scale).toBe(200);
    });
    it("never zooms out past the whole picture or in past the limit", () => {
        expect(zoomAt(NO_ZOOM, 0.5, 0, 0, W, H)).toEqual(NO_ZOOM);
        expect(zoomAt(NO_ZOOM, 100, 0, 0, W, H).scale).toBe(MAX_ZOOM);
    });
    it("can't be dragged past the picture's edges", () => {
        const z = { scale: 2, x: 0, y: 0 };
        expect(panBy(z, 5000, -5000, W, H)).toEqual({ scale: 2, x: 500, y: -300 });
        expect(clampPan({ scale: 1, x: 40, y: 40 }, W, H)).toEqual({ scale: 1, x: 0, y: 0 });
    });
    it("doesn't pan when not zoomed (the swipe moves to the next photo)", () => {
        expect(panBy(NO_ZOOM, 100, 0, W, H)).toBe(NO_ZOOM);
    });
    it("double-click zooms in on the spot, and out again", () => {
        const z = toggleZoom(NO_ZOOM, -100, 50, W, H);
        expect(z.scale).toBe(2.5);
        expect(toggleZoom(z, 0, 0, W, H)).toEqual(NO_ZOOM);
    });
    it("a wheel up zooms in, down zooms out, trackpads in small steps", () => {
        expect(wheelFactor(-100)).toBeGreaterThan(1);
        expect(wheelFactor(100)).toBeLessThan(1);
        expect(Math.abs(wheelFactor(-4) - 1)).toBeLessThan(0.05);
    });
});
