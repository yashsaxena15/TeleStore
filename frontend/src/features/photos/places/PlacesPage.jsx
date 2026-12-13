// Collections › Places, as Google Photos' map: the whole screen is a satellite map with a heatmap
// of where photos were taken; a sheet at the bottom lists the photos in view ("921 photos",
// "July – December, 2026"), by day. Pull the sheet up and the map shows the top day's photos as
// dots, with the top photo in a bubble that slides to the next one as the list scrolls. Tapping
// the map picks the nearest photo. Back, ⋮ (Satellite / Map) and "my location" float on the map.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, Crosshair, Loader2, MoreVertical, PlayCircle } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Thumbnail } from "@/features/explorer/Thumbnail";
import { cn } from "@/lib/utils";
import { groupByDay, timelineDate, videoLength } from "../timeline";
import { asFeatures, busiest, countLabel, inView, longDate, rangeLabel } from "./placesMath";
import { HEAT_COLORS, MAP_TYPES, styleFor } from "./mapStyles";
import { useMapLibre, usePlaces } from "./mapKit";
import { PhotoBubble } from "./PhotoBubble";

const PEEK = 104; // px of the sheet showing at the bottom: handle, count and dates
const PAGE = 60; // photos added to the sheet's grid at a time, as it scrolls
const TAP_PX = 28; // how near a tap must be to a photo to pick it
const SLIDE_MS = 380;
const SNAP = "cubic-bezier(.2,.9,.3,1.08)"; // a slight overshoot, like a spring
const MAP_TYPE_KEY = "telestore.places.mapType";
const START = { center: [78.9, 22.5], zoom: 3.6 }; // with no photos yet

const ICON_BUTTON = "w-12 h-12 grid place-items-center rounded-full bg-black text-[#e6e3c8] shadow-lg hover:bg-neutral-900";

/** The sheet's grid: day headings and square tiles, a page at a time. */
const DayGrid = ({ days, limit, onOpen, dayRef }) => {
    let shown = 0;
    return days.map((day) => {
        if (shown >= limit) return null;
        const items = day.items.slice(0, limit - shown);
        shown += items.length;
        return (<section key={day.key} ref={(el) => dayRef(day.key, el)} data-day={day.key}>
          <h3 className="px-4 pt-5 pb-3 text-sm">{day.label}</h3>
          <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-6 gap-0.5">
            {items.map((item) => (<button key={item.id} type="button" onClick={() => onOpen(item)} className="relative aspect-square overflow-hidden bg-card" aria-label={item.name}>
                <Thumbnail item={item} size="fill"/>
                {item.fileType === "video" && (<span className="absolute top-1.5 right-1.5 flex items-center gap-1 text-white text-xs font-medium drop-shadow pointer-events-none">
                    {videoLength(item.duration)}<PlayCircle className="w-5 h-5" aria-label="Video"/>
                  </span>)}
              </button>))}
          </div>
        </section>);
    });
};

/** "No photos in this area": a small map pin over a ground shadow. */
const EmptyArea = () => (<div className="grid justify-items-center gap-3 py-6 text-center">
    <svg width="72" height="84" viewBox="0 0 72 84" aria-hidden="true">
      <ellipse cx="36" cy="76" rx="24" ry="5" fill="currentColor" className="text-muted"/>
      <path d="M36 6a20 20 0 0 1 20 20c0 15-20 40-20 40S16 41 16 26A20 20 0 0 1 36 6z" fill="currentColor" className="text-muted-foreground/50"/>
      <circle cx="36" cy="26" r="7" fill="currentColor" className="text-background"/>
      <path d="M50 12l8-5" stroke="#f4b400" strokeWidth="3" strokeLinecap="round"/>
    </svg>
    <p className="text-sm text-muted-foreground">Zoom out to see photos</p>
  </div>);

export const PlacesPage = ({ onBack, onOpenPhoto }) => {
    const maplibre = useMapLibre();
    const places = usePlaces();
    const all = useMemo(() => places.data?.items || [], [places.data]);
    const reading = places.data?.reading || 0;

    const box = useRef(null);
    const mapEl = useRef(null);
    const map = useRef(null);
    const following = useRef(false);
    const [ready, setReady] = useState(false);
    const [bounds, setBounds] = useState(null);
    const [, setTick] = useState(0); // the map moved: bubble and dots follow
    const [mapType, setMapType] = useState(() => localStorage.getItem(MAP_TYPE_KEY) || "satellite");
    const [me, setMe] = useState(null);

    // The sheet: its height (px) and whether it's being dragged
    const [height, setHeight] = useState(PEEK);
    const [dragging, setDragging] = useState(false);
    const drag = useRef(null);
    const list = useRef(null);
    const days = useRef(new Map());
    const [limit, setLimit] = useState(PAGE);
    const [focus, setFocus] = useState(null); // the photo in the bubble
    const [sliding, setSliding] = useState(false);

    const visible = useMemo(() => inView(all, bounds), [all, bounds]);
    const grouped = useMemo(() => groupByDay(visible), [visible]);
    const opened = height > PEEK + 40;
    const focusDay = focus ? grouped.find((d) => d.items.some((i) => i.id === focus.id)) : null;

    const sizes = useCallback(() => {
        const h = box.current?.clientHeight || window.innerHeight;
        return { peek: PEEK, half: Math.round(h * 0.5), full: Math.round(h - 76) };
    }, []);

    // The map, made once MapLibre has loaded
    useEffect(() => {
        if (!maplibre || maplibre.error || !mapEl.current || map.current) return;
        const m = new maplibre.Map({
            container: mapEl.current,
            style: styleFor(mapType),
            ...START,
            attributionControl: { compact: true },
            dragRotate: false,
            pitchWithRotate: false,
        });
        m.touchZoomRotate.disableRotation();
        const moved = () => setTick((t) => t + 1);
        const settled = () => {
            // Brought into view for the bubble: the sheet's list stays as it is
            if (following.current) { following.current = false; return; }
            const b = m.getBounds();
            setBounds({ west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() });
        };
        m.on("move", moved);
        m.on("moveend", settled);
        m.on("load", () => {
            settled();
            setReady(true);
            // The credits start folded into the small ⓘ (MapLibre opens them at first)
            mapEl.current?.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
        });
        map.current = m;
        return () => { m.remove(); map.current = null; };
    }, [maplibre]); // eslint-disable-line react-hooks/exhaustive-deps

    // Heatmap, the top day's dots and "my location": added again whenever the map type changes
    const addLayers = useCallback(() => {
        const m = map.current;
        if (!m || !m.isStyleLoaded() || m.getSource("photos")) return;
        m.addSource("photos", { type: "geojson", data: asFeatures(all) });
        m.addSource("day", { type: "geojson", data: asFeatures([]) });
        m.addSource("me", { type: "geojson", data: asFeatures([]) });
        m.addLayer({
            id: "heat", type: "heatmap", source: "photos",
            paint: {
                // Low intensity, so a city of photos shows as separate spots (hotter where there are more)
                "heatmap-weight": 1,
                "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 3, 0.04, 8, 0.1, 11, 0.18, 14, 0.35, 17, 0.6],
                "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 3, 7, 8, 11, 11, 15, 14, 20, 17, 28],
                "heatmap-color": HEAT_COLORS,
                "heatmap-opacity": 0.9,
            },
        });
        m.addLayer({
            id: "me", type: "circle", source: "me",
            paint: { "circle-radius": 8, "circle-color": "#9aa0a6", "circle-stroke-color": "#ffffff", "circle-stroke-width": 2, "circle-opacity": 0.9 },
        });
        m.addLayer({
            id: "day", type: "circle", source: "day",
            paint: { "circle-radius": 8, "circle-color": "#202124", "circle-stroke-color": "#ffffff", "circle-stroke-width": 3 },
        });
    }, [all]);

    useEffect(() => {
        const m = map.current;
        if (!m || !ready) return;
        m.on("style.load", addLayers);
        addLayers();
        return () => m.off("style.load", addLayers);
    }, [ready, addLayers]);

    // New places (more read in the background) go on the map as they come
    useEffect(() => { map.current?.getSource("photos")?.setData(asFeatures(all)); }, [all, ready]);

    // Open at the busiest spot, once there are places
    const placed = useRef(false);
    useEffect(() => {
        if (!ready || placed.current || !all.length) return;
        placed.current = true;
        const spot = busiest(all);
        map.current.jumpTo({ center: [spot.lon, spot.lat], zoom: 10 });
    }, [ready, all]);

    useEffect(() => {
        map.current?.getSource("day")?.setData(asFeatures(opened && focusDay ? focusDay.items : []));
    }, [opened, focusDay, ready]);
    useEffect(() => { map.current?.getSource("me")?.setData(asFeatures(me ? [me] : [])); }, [me, ready]);

    const changeType = (key) => {
        setMapType(key);
        localStorage.setItem(MAP_TYPE_KEY, key);
        map.current?.setStyle(styleFor(key));
    };

    const locate = () => {
        if (!navigator.geolocation) return;
        navigator.geolocation.getCurrentPosition((pos) => {
            const here = { id: "me", lat: pos.coords.latitude, lon: pos.coords.longitude };
            setMe(here);
            map.current?.flyTo({ center: [here.lon, here.lat], zoom: Math.max(map.current.getZoom(), 12), speed: 1.4 });
        }, () => {}, { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 });
    };

    // The bubble slides when it moves to another photo (not while the map is dragged)
    const focused = useRef(null);
    const slideTimer = useRef(null);
    const focusOn = useCallback((item) => {
        const prev = focused.current;
        if (prev?.id === item?.id) return;
        focused.current = item;
        if (prev && item) {
            setSliding(true);
            clearTimeout(slideTimer.current);
            slideTimer.current = setTimeout(() => setSliding(false), SLIDE_MS);
        }
        setFocus(item);
    }, []);
    useEffect(() => () => clearTimeout(slideTimer.current), []);

    // The sheet's top day picks the bubble's photo as the list scrolls
    const onScroll = () => {
        const el = list.current;
        if (!el) return;
        if (el.scrollTop + el.clientHeight > el.scrollHeight - 600 && limit < visible.length) setLimit((n) => n + PAGE);
        const top = el.getBoundingClientRect().top;
        for (const day of grouped) {
            const section = days.current.get(day.key);
            if (section && section.getBoundingClientRect().bottom > top + 8) { focusOn(day.items[0]); return; }
        }
    };

    // What's in view changed: the list starts again from the top
    useEffect(() => {
        setLimit(PAGE);
        if (list.current) list.current.scrollTop = 0;
        focusOn(opened ? grouped[0]?.items[0] || null : null);
    }, [grouped]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => { focusOn(opened ? grouped[0]?.items[0] || null : null); }, [opened]); // eslint-disable-line react-hooks/exhaustive-deps

    // A tap on the map picks the nearest photo in view: the sheet opens at its day
    useEffect(() => {
        const m = map.current;
        if (!m || !ready) return;
        const onClick = (e) => {
            let best = null;
            let bestPx = TAP_PX;
            for (const item of visible) {
                const p = m.project([item.lon, item.lat]);
                const d = Math.hypot(p.x - e.point.x, p.y - e.point.y);
                if (d < bestPx) { best = item; bestPx = d; }
            }
            if (!best) return;
            if (height < sizes().half) setHeight(sizes().half);
            const dayIndex = grouped.findIndex((d) => d.items.some((i) => i.id === best.id));
            const before = grouped.slice(0, dayIndex + 1).reduce((n, d) => n + d.items.length, 0);
            if (before > limit) setLimit(before + PAGE);
            requestAnimationFrame(() => {
                const section = days.current.get(grouped[dayIndex]?.key);
                if (section && list.current) list.current.scrollTop = section.offsetTop;
                focusOn(best);
            });
        };
        m.on("click", onClick);
        return () => m.off("click", onClick);
    }, [ready, visible, grouped, height, limit, sizes, focusOn]);

    // Dragging the sheet by its top; it settles at the nearest of peek, half and full
    const startDrag = (e) => {
        drag.current = { y: e.clientY, h: height, moved: false };
        setDragging(true);
        e.currentTarget.setPointerCapture?.(e.pointerId);
    };
    const moveDrag = (e) => {
        if (!drag.current) return;
        const dy = drag.current.y - e.clientY;
        if (Math.abs(dy) > 4) drag.current.moved = true;
        const { peek, full } = sizes();
        setHeight(Math.min(full, Math.max(peek, drag.current.h + dy)));
    };
    const endDrag = () => {
        if (!drag.current) return;
        const { peek, half, full } = sizes();
        const start = drag.current.h;
        const tapped = !drag.current.moved;
        drag.current = null;
        setDragging(false);
        setHeight((h) => {
            if (tapped) return start <= peek + 4 ? half : peek;
            return [peek, half, full].reduce((a, b) => (Math.abs(b - h) < Math.abs(a - h) ? b : a));
        });
    };

    // The bubble's photo stays in sight above the sheet: the map glides to it when it's out of view
    useEffect(() => {
        const m = map.current;
        if (!m || !ready || !opened || !focus || dragging) return;
        const p = m.project([focus.lon, focus.lat]);
        const w = m.getContainer().clientWidth;
        const above = (box.current?.clientHeight || 0) - height;
        if (p.x > 40 && p.x < w - 40 && p.y > 100 && p.y < above - 10) return;
        following.current = true;
        m.panBy([p.x - w / 2, p.y - (above / 2 + 40)], { duration: 550 });
    }, [focus, opened, ready, height, dragging]);

    const bubbleAt = focus && map.current && opened ? map.current.project([focus.lon, focus.lat]) : null;
    const listTitle = opened && focus ? longDate(timelineDate(focus)) : (visible.length ? countLabel(visible.length) : "No photos in this area");
    const listLine = opened && focus ? "" : (visible.length ? rangeLabel(visible) : "");

    return (<div ref={box} className="gphotos dark relative flex-1 min-h-0 overflow-hidden bg-black text-foreground">
      {/* MapLibre makes its container position: relative, so it sits inside a positioned box */}
      <div className="absolute inset-0" style={{ bottom: PEEK - 20 }}>
        <div ref={mapEl} className="w-full h-full" aria-label="Map of where your photos were taken"/>
      </div>
      {!maplibre && <div className="absolute inset-0 grid place-items-center"><Loader2 className="w-6 h-6 animate-spin text-muted-foreground"/></div>}
      {maplibre?.error && <p className="absolute inset-x-0 top-1/3 text-center text-sm text-muted-foreground">The map couldn't load. Check your connection and try again.</p>}

      {bubbleAt && (<PhotoBubble item={focus} size={68} pop className="z-[1]"
          style={{ transform: `translate(${bubbleAt.x}px, ${bubbleAt.y - 10}px)`, transition: sliding ? `transform ${SLIDE_MS}ms cubic-bezier(.2,.8,.2,1)` : "none" }}/>)}

      <div className="absolute top-3 left-3 right-3 flex justify-between z-[2] pointer-events-none">
        <button type="button" onClick={onBack} className={cn(ICON_BUTTON, "pointer-events-auto")} aria-label="Back to Collections"><ArrowLeft className="w-6 h-6"/></button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={cn(ICON_BUTTON, "pointer-events-auto")} aria-label="Map options"><MoreVertical className="w-6 h-6"/></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="gphotos dark">
            {MAP_TYPES.map((t) => (<DropdownMenuItem key={t.key} onSelect={() => changeType(t.key)}>
                <Check className={cn("w-4 h-4 mr-2", mapType !== t.key && "invisible")}/>{t.label}
              </DropdownMenuItem>))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <button type="button" onClick={locate} className={cn(ICON_BUTTON, "absolute right-4 z-[2]")}
          style={{ bottom: height + 16, transition: dragging ? "none" : `bottom 320ms ${SNAP}` }} aria-label="Show my location">
        <Crosshair className="w-6 h-6"/>
      </button>

      <section aria-label="Photos in this area" className="absolute inset-x-0 bottom-0 z-[3] flex flex-col rounded-t-3xl bg-background shadow-[0_-8px_24px_rgba(0,0,0,.35)]"
          style={{ height, transition: dragging ? "none" : `height 320ms ${SNAP}` }}>
        <div className="shrink-0 cursor-grab active:cursor-grabbing touch-none select-none" onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
          <div className="mx-auto mt-3 h-1 w-9 rounded-full bg-muted-foreground/50" aria-hidden="true"/>
          <div className="text-center px-4 pt-3 pb-3 border-b border-border/70">
            <p className="text-lg">{places.isLoading ? "Loading your places…" : listTitle}</p>
            {listLine && <p className="text-sm text-muted-foreground mt-0.5">{listLine}</p>}
          </div>
        </div>
        <div ref={list} onScroll={onScroll} className="flex-1 min-h-0 overflow-y-auto custom-scrollbar pb-6">
          {places.isError && <p className="p-4 text-sm text-muted-foreground">{places.error?.message || "Couldn't load your places."}</p>}
          {reading > 0 && <p className="px-4 pt-3 text-xs text-muted-foreground flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin"/>Finding where {reading.toLocaleString()} more photos were taken…</p>}
          {places.data && !visible.length ? <EmptyArea/> : opened && (<DayGrid days={grouped} limit={limit} dayRef={(key, el) => (el ? days.current.set(key, el) : days.current.delete(key))}
              onOpen={(item) => onOpenPhoto(visible, Math.max(0, visible.findIndex((i) => i.id === item.id)))}/>)}
        </div>
      </section>
    </div>);
};
