// The Places map's arithmetic: which photos are in view, the sheet's lines ("921 photos",
// "July – December, 2026"), and the busiest spot (where the map opens, the Collections card's photo).
import { apiFileToFileItem } from "@/features/explorer/fileTypes";
import { timelineDate } from "../timeline";

/** GET /photos/places answers → Photos items with their position (lat, lon). */
export function toPlaceItems(places = []) {
    return places
        .filter((p) => Number.isFinite(p.latitude) && Number.isFinite(p.longitude))
        .map((p) => ({ ...apiFileToFileItem(p), lat: p.latitude, lon: p.longitude }));
}

/** The items inside [bounds] ({ west, south, east, north }), across the date line too; order kept. */
export function inView(items, bounds) {
    if (!bounds) return items;
    const { west, south, east, north } = bounds;
    if (east - west >= 360) return items.filter((i) => i.lat >= south && i.lat <= north);
    const w = ((west + 540) % 360) - 180;
    const e = ((east + 540) % 360) - 180;
    const lonIn = w <= e ? (lon) => lon >= w && lon <= e : (lon) => lon >= w || lon <= e;
    return items.filter((i) => i.lat >= south && i.lat <= north && lonIn(i.lon));
}

/** "921 photos", "1 photo" (videos count as photos here, as in Google Photos' map). */
export const countLabel = (n) => `${n.toLocaleString()} photo${n === 1 ? "" : "s"}`;

const LONG = new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric", year: "numeric" });
const MONTH = new Intl.DateTimeFormat(undefined, { month: "long" });
const MONTH_YEAR = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });

/** "November 22, 2026". */
export const longDate = (date) => (date && !Number.isNaN(date.getTime()) ? LONG.format(date) : "");

/** The dates the items span: "November 22, 2026", "November 2026", "July – December, 2026" or "December 2021 – November 2026". */
export function rangeLabel(items) {
    let first = null;
    let last = null;
    for (const item of items) {
        const d = timelineDate(item);
        if (!d || Number.isNaN(d.getTime())) continue;
        if (!first || d < first) first = d;
        if (!last || d > last) last = d;
    }
    if (!first) return "";
    if (first.toDateString() === last.toDateString()) return LONG.format(first);
    if (first.getFullYear() === last.getFullYear()) {
        if (first.getMonth() === last.getMonth()) return MONTH_YEAR.format(first);
        return `${MONTH.format(first)} – ${MONTH.format(last)}, ${first.getFullYear()}`;
    }
    return `${MONTH_YEAR.format(first)} – ${MONTH_YEAR.format(last)}`;
}

/** The busiest spot (cells of [cell] degrees): { lat, lon, count, item } with its newest item, or null. */
export function busiest(items, cell = 0.05) {
    const cells = new Map();
    for (const item of items) {
        const key = `${Math.floor(item.lat / cell)}:${Math.floor(item.lon / cell)}`;
        const c = cells.get(key) || { count: 0, lat: 0, lon: 0, item: null };
        c.count += 1;
        c.lat += item.lat;
        c.lon += item.lon;
        c.item = c.item || item; // items come newest first
        cells.set(key, c);
    }
    let best = null;
    for (const c of cells.values()) if (!best || c.count > best.count) best = c;
    return best && { lat: best.lat / best.count, lon: best.lon / best.count, count: best.count, item: best.item };
}

/** A GeoJSON FeatureCollection of points, for the map's heatmap and dots. */
export function asFeatures(items) {
    return {
        type: "FeatureCollection",
        features: items.map((i) => ({ type: "Feature", properties: { id: i.id }, geometry: { type: "Point", coordinates: [i.lon, i.lat] } })),
    };
}
