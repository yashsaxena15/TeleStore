import { describe, expect, it } from "vitest";
import { asFeatures, busiest, countLabel, inView, rangeLabel, toPlaceItems } from "./placesMath";

const at = (id, lat, lon, takenAt) => ({ id, lat, lon, takenAt });

describe("Places map", () => {
    it("turns the server's places into items with positions, dropping ones without", () => {
        const items = toPlaceItems([
            { id: "a", file_name: "a.jpg", file_type: "photo", latitude: 23.02, longitude: 72.57, taken_at: "2026-11-22T10:00:00Z" },
            { id: "b", file_name: "b.jpg", file_type: "photo", latitude: null, longitude: 72.5 },
        ]);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ id: "a", lat: 23.02, lon: 72.57, fileType: "photo" });
    });

    it("keeps what's in view, across the date line too", () => {
        const items = [at("ahmedabad", 23.0, 72.5), at("fiji", -17.7, 178.0), at("samoa", -13.8, -172.1)];
        expect(inView(items, { west: 68, south: 8, east: 97, north: 37 }).map((i) => i.id)).toEqual(["ahmedabad"]);
        expect(inView(items, { west: 170, south: -30, east: 190, north: 0 }).map((i) => i.id)).toEqual(["fiji", "samoa"]);
        expect(inView(items, { west: -200, south: -90, east: 200, north: 90 })).toHaveLength(3);
        expect(inView(items, null)).toHaveLength(3);
    });

    it("counts like Google Photos", () => {
        expect(countLabel(921)).toBe("921 photos");
        expect(countLabel(1)).toBe("1 photo");
    });

    it("names the dates the photos span", () => {
        const day = (y, m, d) => new Date(y, m, d, 12).toISOString();
        expect(rangeLabel([at(1, 0, 0, day(2026, 10, 22)), at(2, 0, 0, day(2026, 10, 22))])).toBe("November 22, 2026");
        expect(rangeLabel([at(1, 0, 0, day(2026, 10, 29)), at(2, 0, 0, day(2026, 10, 1))])).toBe("November 2026");
        expect(rangeLabel([at(1, 0, 0, day(2026, 11, 5)), at(2, 0, 0, day(2026, 6, 10))])).toBe("July – December, 2026");
        expect(rangeLabel([at(1, 0, 0, day(2026, 10, 5)), at(2, 0, 0, day(2021, 11, 2))])).toBe("December 2021 – November 2026");
        expect(rangeLabel([])).toBe("");
    });

    it("finds the busiest spot and its newest photo", () => {
        const items = [at("new-home", 23.021, 72.571), at("trip", 26.91, 75.78), at("home", 23.022, 72.572), at("old-home", 23.023, 72.573)];
        const spot = busiest(items);
        expect(spot.count).toBe(3);
        expect(spot.item.id).toBe("new-home");
        expect(spot.lat).toBeCloseTo(23.022, 3);
        expect(busiest([])).toBeNull();
    });

    it("makes map points", () => {
        expect(asFeatures([at("a", 23, 72)]).features[0].geometry.coordinates).toEqual([72, 23]);
    });
});
