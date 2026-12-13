// A small dark street map with one photo in a bubble at its place: Collections' Places card and
// a photo's details. It doesn't move; the card or "Open in Maps" do something on a tap.
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useMapLibre } from "./mapKit";
import { STREETS_DARK } from "./mapStyles";
import { PhotoBubble } from "./PhotoBubble";

export const MiniMap = ({ lat, lon, item, zoom = 12, bubble = 64, className }) => {
    const maplibre = useMapLibre();
    const el = useRef(null);
    const map = useRef(null);
    const [ready, setReady] = useState(false);
    const [size, setSize] = useState(null);

    useEffect(() => {
        if (!maplibre || maplibre.error || !el.current || map.current) return;
        const m = new maplibre.Map({
            container: el.current, style: STREETS_DARK, center: [lon, lat], zoom,
            interactive: false, attributionControl: false,
        });
        m.jumpTo({ center: [lon, lat], zoom, padding: { top: bubble } });
        m.on("load", () => setReady(true));
        map.current = m;
        const observer = new ResizeObserver(() => { m.resize(); setSize({ w: el.current?.clientWidth, h: el.current?.clientHeight }); });
        observer.observe(el.current);
        return () => { observer.disconnect(); m.remove(); map.current = null; };
    }, [maplibre]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => { map.current?.jumpTo({ center: [lon, lat], zoom, padding: { top: bubble } }); }, [lat, lon, zoom, bubble]);

    // The top padding puts the place a bubble's height below the middle, so the bubble itself is centred
    const w = size?.w ?? el.current?.clientWidth ?? 0;
    const h = size?.h ?? el.current?.clientHeight ?? 0;
    return (<div className={cn("relative overflow-hidden bg-[#2b3447]", className)}>
      <div className="absolute inset-0"><div ref={el} className="w-full h-full"/></div>
      {/* The map's credits as plain text (the map sits inside a link or button, so no control of its own) */}
      <span className="absolute right-2 bottom-2 rounded-full bg-white/80 px-2 py-0.5 text-[9px] leading-tight text-neutral-700 pointer-events-none">© OpenFreeMap / OpenMapTiles / OSM</span>
      {ready && item && <PhotoBubble item={item} size={bubble} pop style={{ transform: `translate(${w / 2}px, ${(h + bubble) / 2}px)` }}/>}
    </div>);
};
