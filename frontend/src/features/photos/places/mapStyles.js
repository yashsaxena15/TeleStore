// The maps' looks, all free and without keys: satellite pictures (Esri World Imagery) with place
// names on top, and a dark street map (OpenFreeMap's "fiord", from OpenStreetMap data) for the
// small maps in Collections and a photo's details. Their credits show in a corner, as they ask.

export const SATELLITE = {
    version: 8,
    glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
    sources: {
        imagery: {
            type: "raster",
            tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"],
            tileSize: 256,
            maxzoom: 19,
            attribution: "Imagery © Esri, Maxar, Earthstar Geographics",
        },
        labels: {
            type: "raster",
            tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"],
            tileSize: 256,
            maxzoom: 19,
            attribution: "Places © Esri",
        },
    },
    layers: [
        { id: "background", type: "background", paint: { "background-color": "#0b0f14" } },
        { id: "imagery", type: "raster", source: "imagery" },
        { id: "labels", type: "raster", source: "labels" },
    ],
};

export const STREETS_DARK = "https://tiles.openfreemap.org/styles/fiord";

export const MAP_TYPES = [
    { key: "satellite", label: "Satellite", style: SATELLITE },
    { key: "map", label: "Map", style: STREETS_DARK },
];

export const styleFor = (key) => (MAP_TYPES.find((t) => t.key === key) || MAP_TYPES[0]).style;

// The heatmap's colours, outside in: purple, blue, yellow, pink (as Google Photos' map)
export const HEAT_COLORS = [
    "interpolate", ["linear"], ["heatmap-density"],
    0, "rgba(139, 92, 246, 0)",
    0.12, "rgba(139, 92, 246, 0.55)",
    0.3, "rgba(96, 165, 250, 0.75)",
    0.55, "rgba(250, 204, 21, 0.85)",
    0.8, "rgba(244, 114, 182, 0.95)",
    1, "rgba(236, 72, 153, 1)",
];
