// The Photos viewer, laid out like Google Photos (and the app): "Nov 1 ›" with the time and place
// at the top, star and ⋮; Share, Edit, Add to and Trash at the bottom. Videos play in place.
// ← / → move, Esc closes, i shows the details (date, caption, camera, file and place, editable).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
    Archive, ArchiveRestore, ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Cloud, Download, Info, Loader2, Lock, LockOpen, MapPin, MoreVertical,
    ImageMinus, Pencil, Play, Plus, Printer, RotateCcw, Share2, SlidersHorizontal, Star, Trash2, X,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { cn, formatBytes } from "@/lib/utils";
import { cameraLabel, mapsUrl } from "@/features/viewers/photoInfo";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { detailsDate, exposureCells, fileChips, timelineDate, viewerDay, viewerLine } from "./timeline";
import { ALBUMS_KEY, useAlbums } from "./Collections";
import { downloadItem, mediaUrl } from "./media";
import { stopWhenGone, useMediaSource, useStuckWatch } from "@/features/telegram/useMediaSource";
import { SourceDialog } from "@/features/telegram/SourceDialog";
import { SourceBadge } from "@/features/telegram/SourceBadge";
import { isPicture, useWholeFile, wholeAddress } from "@/features/telegram/useWholeFile";
import { NO_ZOOM, panBy, toggleZoom, wheelFactor, zoomAt } from "./zoom";
import { cachedPicture } from "@/features/explorer/Thumbnail";
import { LOCKED_STATUS_KEY, useMoveToLocked } from "./LockedFolder";
import { MiniMap } from "./places/MiniMap";

/**
 * Smooth zoom for a photo or a playing video, like Google Photos: the wheel or a trackpad pinch
 * zooms around the pointer, two fingers pinch on touch screens, a drag pans while zoomed and a
 * double-click zooms in on that spot (or back out). [resetKey]: a new photo starts unzoomed.
 */
const ZoomPan = ({ resetKey, onZoomedChange, doubleClick = true, children }) => {
    const box = useRef(null);
    const [z, setZ] = useState(NO_ZOOM);
    const [moving, setMoving] = useState(false);
    const pointers = useRef(new Map());
    const dragged = useRef(false);
    useEffect(() => setZ(NO_ZOOM), [resetKey]);
    const zoomed = z.scale > 1;
    useEffect(() => onZoomedChange?.(zoomed), [zoomed, onZoomedChange]);

    const local = (cx, cy) => {
        const r = box.current.getBoundingClientRect();
        return [cx - r.left - r.width / 2, cy - r.top - r.height / 2, r.width, r.height];
    };
    // The wheel needs a non-passive listener to stop the page from scrolling
    useEffect(() => {
        const el = box.current;
        if (!el) return undefined;
        const onWheel = (e) => {
            e.preventDefault();
            const [px, py, w, h] = local(e.clientX, e.clientY);
            setZ((s) => zoomAt(s, wheelFactor(e.deltaY), px, py, w, h));
        };
        el.addEventListener("wheel", onWheel, { passive: false });
        return () => el.removeEventListener("wheel", onWheel);
    }, []);

    const down = (e) => {
        pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        dragged.current = false;
        if (pointers.current.size > 1 || zoomed) {
            setMoving(true);
            e.currentTarget.setPointerCapture?.(e.pointerId);
        }
    };
    const move = (e) => {
        const prev = pointers.current.get(e.pointerId);
        if (!prev) return;
        const list = [...pointers.current.entries()];
        pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (list.length >= 2) {
            // Two fingers: zoom by how far apart they moved, around their middle, and follow it
            const [a, b] = list.map(([id, p]) => (id === e.pointerId ? prev : p));
            const [a2, b2] = [...pointers.current.values()];
            const before = Math.hypot(a.x - b.x, a.y - b.y) || 1;
            const after = Math.hypot(a2.x - b2.x, a2.y - b2.y) || 1;
            const [px, py, w, h] = local((a2.x + b2.x) / 2, (a2.y + b2.y) / 2);
            setZ((s) => panBy(zoomAt(s, after / before, px, py, w, h), (e.clientX - prev.x) / 2, (e.clientY - prev.y) / 2, w, h));
            dragged.current = true;
        } else if (zoomed) {
            const [, , w, h] = local(e.clientX, e.clientY);
            setZ((s) => panBy(s, e.clientX - prev.x, e.clientY - prev.y, w, h));
            if (Math.abs(e.clientX - prev.x) + Math.abs(e.clientY - prev.y) > 2) dragged.current = true;
        }
    };
    const up = (e) => {
        pointers.current.delete(e.pointerId);
        if (pointers.current.size === 0) setMoving(false);
    };

    return (<div ref={box} className="absolute inset-0 overflow-hidden" style={{ touchAction: zoomed ? "none" : "pan-y" }}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
        // A drag is not a click (the click would hide the bars)
        onClickCapture={(e) => { if (dragged.current) { e.stopPropagation(); dragged.current = false; } }}
        onDoubleClick={doubleClick ? (e) => {
            e.stopPropagation();
            const [px, py, w, h] = local(e.clientX, e.clientY);
            setZ((s) => toggleZoom(s, px, py, w, h));
        } : undefined}>
      <div className="w-full h-full grid place-items-center will-change-transform"
          style={{ transform: `translate3d(${z.x}px, ${z.y}px, 0) scale(${z.scale})`, transition: moving ? "none" : "transform 220ms cubic-bezier(0.2, 0, 0, 1)" }}>
        {children}
      </div>
    </div>);
};

/** A thin line at the bottom, only once loading has taken more than a second (no big spinner). */
const SlowLoadingLine = () => {
    const [slow, setSlow] = useState(false);
    useEffect(() => {
        const t = setTimeout(() => setSlow(true), 1000);
        return () => clearTimeout(t);
    }, []);
    if (!slow) return null;
    return (<div className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden" role="progressbar" aria-label="Loading">
      <div className="h-full w-1/3 bg-white/80 animate-photos-loading"/>
    </div>);
};

const BarButton = ({ icon: Icon, label, onClick }) => (<button type="button" onClick={onClick} className="w-20 py-1.5 grid justify-items-center gap-1.5 text-white rounded-xl hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white">
    <Icon className="w-6 h-6" aria-hidden="true"/>
    <span className="text-sm">{label}</span>
  </button>);

const PhotoSource = ({ direct }) => (<div className="absolute top-20 inset-x-0 grid justify-items-center pointer-events-none">
    <SourceBadge direct={direct} className="bg-black/60 text-white/80"/>
  </div>);

/** Prints one photo through a hidden frame (the browser's print dialog). */
async function printPhoto(item) {
    const address = await wholeAddress(item, mediaUrl(item));
    if (!address) return;
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;width:0;height:0;border:0;right:0;bottom:0";
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    doc.open();
    doc.write(`<!doctype html><title>${item.name.replace(/</g, "")}</title><style>html,body{margin:0;height:100%}img{max-width:100%;max-height:100vh;display:block;margin:auto}</style><img src="${address}">`);
    doc.close();
    const img = doc.querySelector("img");
    const go = () => { frame.contentWindow.focus(); frame.contentWindow.print(); setTimeout(() => frame.remove(), 60_000); };
    if (img.complete) go(); else img.onload = go;
}

/** Shares the photo as a file where the browser can (phones), else copies nothing and downloads it. */
async function sharePhoto(item) {
    try {
        if (navigator.canShare) {
            const address = await wholeAddress(item, mediaUrl(item));
            if (!address) return;
            const blob = await (await fetch(address)).blob();
            const file = new File([blob], item.name, { type: blob.type });
            if (navigator.canShare({ files: [file] })) {
                await navigator.share({ files: [file], title: item.name });
                return;
            }
        }
    } catch (e) {
        if (e?.name === "AbortError") return;
    }
    downloadItem(item);
    toast.info("This browser can't share files: downloading it instead.");
}

/** "Add to": Favourites, or one of your albums (the photo stays in Photos and in its other albums). */
export const AddToDialog = ({ open, onOpenChange, starred, onFavourite, onAlbum }) => {
    const all = useAlbums();
    const albums = { ...all, data: all.data?.albums };
    return (<Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gphotos sm:max-w-sm">
        <DialogHeader><DialogTitle>Add to</DialogTitle></DialogHeader>
        <div className="grid gap-1 max-h-[60vh] overflow-y-auto -mx-2">
          {onFavourite && (<button type="button" onClick={onFavourite} className="flex items-center gap-4 px-3 py-3 rounded-lg hover:bg-muted text-left">
              <Star className={cn("w-5 h-5", starred && "fill-current")}/>{starred ? "Remove from Favourites" : "Favourites"}
            </button>)}
          <p className="px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground">Albums</p>
          {albums.isLoading && <Loader2 className="w-5 h-5 animate-spin mx-auto my-3 text-muted-foreground"/>}
          {albums.data?.length === 0 && <p className="px-3 py-2 text-sm text-muted-foreground">No albums yet.</p>}
          {albums.data?.map((a) => (<button key={a.id} type="button" onClick={() => onAlbum(a)} className="flex items-center gap-4 px-3 py-3 rounded-lg hover:bg-muted text-left">
              <Plus className="w-5 h-5 opacity-0" aria-hidden="true"/>{a.name}
            </button>))}
        </div>
      </DialogContent>
    </Dialog>);
};

/** "Add a location": a place name and, if known, its position. */
const LocationDialog = ({ open, onOpenChange, initial, onSave }) => {
    const [place, setPlace] = useState(initial?.place || "");
    const [coords, setCoords] = useState(initial?.coords || "");
    useEffect(() => { if (open) { setPlace(initial?.place || ""); setCoords(initial?.coords || ""); } }, [open, initial]);
    const parsed = coords.trim() ? coords.split(/[,\s]+/).map(Number).filter((n) => Number.isFinite(n)) : [];
    const coordsOk = !coords.trim() || (parsed.length === 2 && Math.abs(parsed[0]) <= 90 && Math.abs(parsed[1]) <= 180);
    return (<Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gphotos sm:max-w-sm">
        <DialogHeader><DialogTitle>Add a location</DialogTitle></DialogHeader>
        <div className="grid gap-3">
          <Input autoFocus value={place} onChange={(e) => setPlace(e.target.value)} placeholder="Place, e.g. Gandhinagar, Gujarat" aria-label="Place"/>
          <Input value={coords} onChange={(e) => setCoords(e.target.value)} placeholder="Position (optional), e.g. 23.21, 72.63" aria-label="Position"/>
          {!coordsOk && <p className="text-xs text-destructive">Write the position as latitude, longitude.</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!place.trim() || !coordsOk} onClick={() => onSave(place.trim(), parsed.length === 2 ? parsed : null)}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>);
};

/** The details panel: date (pencil), caption, Details cards, and the place. */
const DetailsPanel = ({ item, onClose, onChanged }) => {
    const { data: info, isLoading } = useQuery({
        queryKey: ["photo-info", item.id],
        queryFn: () => api.getPhotoInfo(item.id),
        enabled: item.fileType !== "video",
        staleTime: 5 * 60_000,
        retry: false,
    });
    const [caption, setCaption] = useState(item.photoCaption || "");
    const [editingDate, setEditingDate] = useState(false);
    const [cameraOpen, setCameraOpen] = useState(true);
    const [locating, setLocating] = useState(false);
    useEffect(() => setCaption(item.photoCaption || ""), [item.id, item.photoCaption]);

    const save = async (fields, change) => {
        try {
            await api.setPhotoMeta(item.id, fields);
            onChanged({ ...item, ...change });
        } catch (e) {
            toast.error(e.message || "Couldn't save that.");
        }
    };
    const taken = timelineDate(item);
    const localValue = taken ? new Date(taken.getTime() - taken.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : "";
    const camera = info ? cameraLabel(info.camera_make, info.camera_model) : "";
    const cells = exposureCells(info || {});
    const chips = fileChips(info || {});
    // A video's details aren't read; one opened from the Places map knows its place
    const lat = info?.latitude ?? item.lat;
    const lon = info?.longitude ?? item.lon;
    const place = item.place || info?.place;
    const maps = lat != null && lon != null ? mapsUrl(lat, lon) : null;
    const stop = (e) => e.stopPropagation();

    return (<aside aria-label="Photo details" onClick={stop} onPointerDown={stop} onWheel={stop} className="gphotos dark absolute z-[3] inset-x-0 bottom-0 max-h-[75vh] sm:inset-y-0 sm:left-auto sm:right-0 sm:max-h-none sm:w-[400px] bg-background text-foreground rounded-t-3xl sm:rounded-none overflow-y-auto">
      <div className="flex items-center justify-between px-5 pt-5">
        <h2 className="text-xl">{detailsDate(taken)}</h2>
        <div className="flex">
          <button type="button" onClick={() => setEditingDate((v) => !v)} className="w-10 h-10 grid place-items-center rounded-full hover:bg-muted" aria-label="Change date and time"><Pencil className="w-5 h-5"/></button>
          <button type="button" onClick={onClose} className="w-10 h-10 grid place-items-center rounded-full hover:bg-muted" aria-label="Close details"><X className="w-5 h-5"/></button>
        </div>
      </div>
      {editingDate && (<form className="flex gap-2 px-5 pt-3" onSubmit={(e) => {
            e.preventDefault();
            const value = new FormData(e.currentTarget).get("when");
            if (!value) return;
            const iso = new Date(value).toISOString();
            save({ taken_at: iso }, { takenAt: iso });
            setEditingDate(false);
        }}>
          <Input type="datetime-local" name="when" defaultValue={localValue} aria-label="Date and time taken"/>
          <Button type="submit">Save</Button>
        </form>)}
      <textarea value={caption} onChange={(e) => setCaption(e.target.value)} onBlur={() => { if (caption.trim() !== (item.photoCaption || "").trim()) save({ caption }, { photoCaption: caption.trim() || null }); }} rows={1} placeholder="Add a caption…" aria-label="Caption" className="w-full resize-none bg-transparent px-5 py-4 text-lg placeholder:text-muted-foreground focus:outline-none"/>
      <h3 className="px-5 pb-3 text-lg">Details</h3>
      <div className="mx-4 rounded-3xl overflow-hidden grid gap-[3px]">
        <div className="bg-card px-5 py-4 flex gap-4">
          <Cloud className="w-6 h-6 shrink-0 mt-0.5"/>
          <div>
            <p className="text-base">Backed up</p>
            <p className="text-primary underline">Original quality</p>
            <p className="text-muted-foreground">Stored in TeleStore on Telegram. It doesn't use space on your devices or the server.</p>
          </div>
        </div>
        {isLoading && <div className="bg-card px-5 py-6 grid place-items-center"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground"/></div>}
        {(camera || cells.length > 0) && (<>
            <button type="button" onClick={() => setCameraOpen((v) => !v)} className="bg-card px-5 py-4 flex items-center gap-4 text-left" aria-expanded={cameraOpen}>
              <span className="w-6 h-6 rounded-full border-2 border-current shrink-0" aria-hidden="true"/>
              <span className="flex-1 text-base">{camera || "Camera"}</span>
              {cells.length > 0 && (cameraOpen ? <ChevronUp className="w-5 h-5"/> : <ChevronDown className="w-5 h-5"/>)}
            </button>
            {cameraOpen && cells.length > 0 && (<div className="bg-card px-5 py-4 flex items-center">
                {cells.map((c, i) => (<span key={c} className="flex-1 flex items-center">
                    {i > 0 && <span className="w-px h-3 bg-muted-foreground/60 mr-auto" aria-hidden="true"/>}
                    <span className="mx-auto">{c}</span>
                  </span>))}
              </div>)}
          </>)}
        <div className="bg-card px-5 py-4">
          <p className="text-base break-all">{info?.file_name || item.name}</p>
          {chips.length > 0 && <div className="flex gap-2 mt-2">{chips.map((c) => <span key={c} className="rounded-lg bg-muted px-3 py-1">{c}</span>)}</div>}
        </div>
        <div className="bg-card px-5 py-4">
          <p className="text-base">In TeleStore{item.size ? ` • ${formatBytes(item.size)}` : ""}</p>
          <p className="text-muted-foreground break-all">{info?.folder || item.file_path}</p>
        </div>
      </div>
      <div className="flex items-center gap-6 px-7 py-5">
        <MapPin className={cn("w-6 h-6 shrink-0", !place && lat == null && "text-primary")}/>
        <div className="flex-1 min-w-0">
          {place || lat != null ? (<>
              {place && <p className="text-base">{place}</p>}
              {maps && <a href={maps} target="_blank" rel="noopener noreferrer" className="text-sm text-primary hover:underline">Open in Maps</a>}
            </>) : (<button type="button" onClick={() => setLocating(true)} className="text-base text-primary">Add a location</button>)}
        </div>
        {(place || lat != null) && <Button variant="ghost" size="sm" onClick={() => setLocating(true)}>Change</Button>}
      </div>
      {lat != null && lon != null && (<a href={maps} target="_blank" rel="noopener noreferrer" className="block mx-4 mb-6" aria-label="Open in Maps">
          <MiniMap lat={lat} lon={lon} item={item} zoom={14} bubble={60} className="h-56 rounded-3xl"/>
        </a>)}
      <LocationDialog open={locating} onOpenChange={setLocating} initial={{ place: place || "", coords: lat != null && item.place ? `${lat}, ${lon}` : "" }} onSave={(name, at) => {
            setLocating(false);
            save(at ? { place: name, latitude: at[0], longitude: at[1] } : { place: name }, { place: name });
        }}/>
    </aside>);
};

/**
 * [items]: the timeline's photos and videos; [index]: where to start. [onChanged] gets the
 * updated item (or null with its id when it left: trashed or archived out of the list).
 * [inTrash] / [inLocked]: opened from Photos' Trash or the Locked folder (fewer actions there).
 */
/** [album]: the album it was opened from ({ id, name }), for "Remove from album". */
export const PhotosViewer = ({ items: initialItems, index: startIndex, onClose, onChanged, onEdit, inTrash = false, inLocked = false, album = null }) => {
    const queryClient = useQueryClient();
    const lockedMove = useMoveToLocked();
    const [items, setItems] = useState(initialItems);
    const [index, setIndex] = useState(startIndex);
    const [chrome, setChrome] = useState(true);
    const [details, setDetails] = useState(false);
    const [slideshow, setSlideshow] = useState(false);
    const [addTo, setAddTo] = useState(false);
    const [zoomed, setZoomed] = useState(false);
    // Which photo's full picture has loaded (until then its grid thumbnail shows)
    const [loadedId, setLoadedId] = useState(null);
    const [confirmForever, setConfirmForever] = useState(false);
    const current = items[Math.min(index, items.length - 1)];
    const touch = useRef(null);

    const go = useCallback((delta) => {
        setIndex((i) => Math.max(0, Math.min(items.length - 1, i + delta)));
    }, [items.length]);
    const replace = (next) => {
        setItems((list) => list.map((i) => (i.id === next.id ? next : i)));
        onChanged?.(next);
    };
    const remove = (item) => {
        const left = items.filter((i) => i.id !== item.id);
        onChanged?.(null, item.id);
        if (!left.length) return onClose();
        setItems(left);
        setIndex((i) => Math.min(i, left.length - 1));
    };

    useEffect(() => {
        const onKey = (e) => {
            if (e.target.closest?.("input, textarea")) return;
            if (e.key === "ArrowRight") go(1);
            else if (e.key === "ArrowLeft") go(-1);
            else if (e.key === "Escape") { if (details) setDetails(false); else onClose(); }
            else if (e.key === "i") setDetails((v) => !v);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [go, details, onClose]);

    // Slideshow: a new photo every 4 seconds until the last (a click stops it)
    useEffect(() => {
        if (!slideshow) return undefined;
        const t = setTimeout(() => (index < items.length - 1 ? go(1) : setSlideshow(false)), 4000);
        return () => clearTimeout(t);
    }, [slideshow, index, items.length, go]);

    // Photos' own Favourites and Trash: Files' Starred and Trash stay as they are
    const star = async () => {
        try {
            await api.setPhotoMeta(current.id, { favorite: !current.photoFavorite });
            replace({ ...current, photoFavorite: !current.photoFavorite });
        } catch (e) { toast.error(e.message); }
    };
    const restore = async () => {
        try {
            await api.setPhotoMeta(current.id, { trashed: false });
            toast.success("Restored");
            remove(current);
        } catch (e) { toast.error(e.message || "Couldn't restore it."); }
    };
    const deleteForever = async () => {
        setConfirmForever(false);
        try {
            await api.setPhotoMeta(current.id, { removed: true });
            toast.success("Deleted from Photos");
            remove(current);
        } catch (e) { toast.error(e.message || "Couldn't delete it."); }
    };
    const archive = async () => {
        try {
            await api.setPhotoMeta(current.id, { archived: !current.archived });
            toast.success(current.archived ? "Back in Photos" : "Moved to Archive");
            replace({ ...current, archived: !current.archived });
        } catch (e) { toast.error(e.message); }
    };
    // Its file stays in Files, so protection from deletion doesn't apply
    const trash = async () => {
        try {
            await api.setPhotoMeta(current.id, { trashed: true });
            toast.success("Moved to Trash");
            remove(current);
        } catch (e) { toast.error(e.message || "Couldn't move it to Trash."); }
    };
    const toLocked = () => {
        const item = current;
        lockedMove.move([item.id], () => remove(item));
    };
    const outOfLocked = async () => {
        try {
            await api.lockedMove([current.id], false);
            toast.success("Moved out of Locked folder");
            remove(current);
        } catch (e) {
            toast.error(e.message || "Couldn't move it out.");
            if (e?.status === 403) queryClient.invalidateQueries({ queryKey: LOCKED_STATUS_KEY });
        }
    };
    const toAlbum = async (target) => {
        setAddTo(false);
        try {
            const res = await api.addToAlbum(target.id, [current.id]);
            toast.success(res?.added === 0 ? `Already in ${target.name}` : `Added to ${target.name}`);
            queryClient.invalidateQueries({ queryKey: ALBUMS_KEY });
        } catch (e) { toast.error(e.message); }
    };
    const outOfAlbum = async () => {
        const item = current;
        try {
            await api.removeFromAlbum(album.id, [item.id]);
            toast.success(`Removed from ${album.name}. It's still in Photos.`);
            queryClient.invalidateQueries({ queryKey: ALBUMS_KEY });
            remove(item);
        } catch (e) { toast.error(e.message); }
    };

    const date = useMemo(() => (current ? timelineDate(current) : null), [current]);
    // A video straight from Telegram, or through the server (then, or if Telegram fails, the person chooses)
    const source = useMediaSource(current?.fileType === "video" ? { url: mediaUrl(current), fileName: current.name, fileItem: current } : null);
    // A photo too, read whole
    const isPhoto = current && current.fileType !== "video";
    const photo = useWholeFile(isPhoto && isPicture(current.name) ? current : null, isPhoto ? mediaUrl(current) : undefined);
    const videoRef = useRef(null);
    const [waiting, setWaiting] = useState(false);
    useEffect(() => {
        setWaiting(Boolean(source.direct));
        const el = videoRef.current;
        return () => stopWhenGone(el);
    }, [source.direct, source.url]);
    useStuckWatch(Boolean(source.direct && waiting), current?.id, (reason) => source.failed(videoRef.current?.currentTime || source.position, reason));
    if (!current) return null;
    const isVideo = current.fileType === "video";
    const shown = chrome && !slideshow;
    const placeholder = cachedPicture(current);
    const loaded = loadedId === current.id;

    return (<div className="gphotos dark fixed inset-0 z-50 bg-black text-white select-none" role="dialog" aria-label={current.name}
        onTouchStart={(e) => { touch.current = e.touches.length === 1 ? e.touches[0].clientX : null; }}
        onTouchEnd={(e) => {
            if (touch.current == null || zoomed) return;
            const dx = e.changedTouches[0].clientX - touch.current;
            if (Math.abs(dx) > 60) go(dx < 0 ? 1 : -1);
            touch.current = null;
        }}>
      <div className="absolute inset-0 grid place-items-center overflow-hidden" onClick={() => { if (slideshow) setSlideshow(false); else setChrome((v) => !v); }}>
        {isVideo ? (<ZoomPan resetKey={current.id} onZoomedChange={setZoomed} doubleClick={false}>
            {/* Its still frame until it plays; the wheel or a pinch zooms the playing video */}
            <video ref={videoRef} key={`${current.id} ${source.url}`} onWaiting={() => setWaiting(true)} onCanPlay={() => setWaiting(false)} onPlaying={() => setWaiting(false)} src={source.url} poster={placeholder || undefined} controls autoPlay playsInline className="max-w-full max-h-full" onClick={(e) => e.stopPropagation()}
                onLoadedMetadata={(e) => { if (source.position) e.currentTarget.currentTime = source.position; }}
                onError={(e) => { if (source.direct) source.failed(e.currentTarget.currentTime || source.position); }}/>
          </ZoomPan>) : (<ZoomPan resetKey={current.id} onZoomedChange={setZoomed}>
            {/* The grid's thumbnail at once, then the full photo fades in over it (no spinner) */}
            {placeholder && !loaded && <img src={placeholder} alt="" aria-hidden="true" draggable={false} className="absolute inset-0 w-full h-full object-contain"/>}
            <img key={current.id} src={photo.url} alt={current.photoCaption || current.name} draggable={false}
                onLoad={() => setLoadedId(current.id)}
                className={cn("relative w-full h-full object-contain transition-opacity duration-300", loaded || !placeholder ? "opacity-100" : "opacity-0")}/>
          </ZoomPan>)}
        {!isVideo && !loaded && <SlowLoadingLine key={current.id}/>}
        {!isVideo && shown && photo.url && !photo.url.startsWith("blob:") && <PhotoSource direct={false}/>}
        {!isVideo && shown && photo.direct && <PhotoSource direct/>}
        {isVideo && shown && source.status !== "ask" && (<div className="absolute top-20 inset-x-0 grid justify-items-center pointer-events-none">
            {source.status === "preparing" ? <span role="status" className="text-xs text-white/80">Opening…</span> : !source.url.startsWith("blob:") && <SourceBadge direct={source.direct} className="bg-black/60 text-white/80"/>}
          </div>)}
      </div>
      {!isVideo && photo.status === "ask" && <SourceDialog action="open" source={photo} name={current.name} onClose={onClose}/>}
      {source.status === "ask" && <SourceDialog source={source} name={current.name} onClose={onClose}/>}

      {shown && index > 0 && <button type="button" onClick={() => go(-1)} className="hidden sm:grid absolute left-3 top-1/2 -translate-y-1/2 w-12 h-12 place-items-center rounded-full bg-black/40 hover:bg-black/60" aria-label="Previous"><ChevronLeft className="w-7 h-7"/></button>}
      {shown && index < items.length - 1 && <button type="button" onClick={() => go(1)} className="hidden sm:grid absolute right-3 top-1/2 -translate-y-1/2 w-12 h-12 place-items-center rounded-full bg-black/40 hover:bg-black/60" aria-label="Next"><ChevronRight className="w-7 h-7"/></button>}

      <div className={cn("absolute inset-x-0 top-0 flex items-center gap-1 px-2 pt-3 pb-8 bg-gradient-to-b from-black/80 to-transparent transition-opacity", shown ? "opacity-100" : "opacity-0 pointer-events-none")}>
        <button type="button" onClick={onClose} className="w-11 h-11 grid place-items-center rounded-full hover:bg-white/10" aria-label="Back"><ArrowLeft className="w-6 h-6"/></button>
        <button type="button" onClick={() => setDetails(true)} className="flex-1 min-w-0 grid justify-items-center">
          <span className="flex items-center text-xl">{viewerDay(date) || current.name}<ChevronRight className="w-5 h-5"/></span>
          <span className="text-sm text-white/80 truncate max-w-full">{viewerLine(date, current.place)}</span>
        </button>
        {!inTrash && !inLocked && (<button type="button" onClick={star} className="w-11 h-11 grid place-items-center rounded-full hover:bg-white/10" aria-label={current.photoFavorite ? "Remove from Favourites" : "Add to Favourites"} aria-pressed={current.photoFavorite}>
            <Star className={cn("w-6 h-6", current.photoFavorite && "fill-white")}/>
          </button>)}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="w-11 h-11 grid place-items-center rounded-full hover:bg-white/10" aria-label="More"><MoreVertical className="w-6 h-6"/></button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="gphotos dark w-60 bg-black text-white border-white/10">
            <DropdownMenuItem onSelect={() => setDetails(true)} className="gap-4 py-3 text-base"><Info className="w-5 h-5"/>About</DropdownMenuItem>
            {album && <DropdownMenuItem onSelect={outOfAlbum} className="gap-4 py-3 text-base"><ImageMinus className="w-5 h-5"/>Remove from album</DropdownMenuItem>}
            <DropdownMenuSeparator className="bg-white/15"/>
            {!inLocked && <DropdownMenuItem onSelect={archive} className="gap-4 py-3 text-base">{current.archived ? <ArchiveRestore className="w-5 h-5"/> : <Archive className="w-5 h-5"/>}{current.archived ? "Unarchive" : "Archive"}</DropdownMenuItem>}
            {!inTrash && (inLocked ? <DropdownMenuItem onSelect={outOfLocked} className="gap-4 py-3 text-base"><LockOpen className="w-5 h-5"/>Move out of Locked folder</DropdownMenuItem>
                : <DropdownMenuItem onSelect={toLocked} className="gap-4 py-3 text-base"><Lock className="w-5 h-5"/>Move to Locked folder</DropdownMenuItem>)}
            <DropdownMenuItem onSelect={() => { setChrome(false); setSlideshow(true); }} className="gap-4 py-3 text-base"><Play className="w-5 h-5"/>Slideshow</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => downloadItem(current)} className="gap-4 py-3 text-base"><Download className="w-5 h-5"/>Download</DropdownMenuItem>
            {!isVideo && <DropdownMenuItem onSelect={() => printPhoto(current)} className="gap-4 py-3 text-base"><Printer className="w-5 h-5"/>Print</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className={cn("absolute inset-x-0 bottom-0 flex justify-around pt-8 pb-4 bg-gradient-to-t from-black/80 to-transparent transition-opacity", shown && !isVideo ? "opacity-100" : shown ? "opacity-100 pointer-events-none [&>*]:pointer-events-auto" : "opacity-0 pointer-events-none")}>
        {inTrash ? (<>
            <BarButton icon={RotateCcw} label="Restore" onClick={restore}/>
            <BarButton icon={Trash2} label="Delete" onClick={() => setConfirmForever(true)}/>
          </>) : inLocked ? (<>
            <BarButton icon={Share2} label="Share" onClick={() => sharePhoto(current)}/>
            <BarButton icon={Download} label="Download" onClick={() => downloadItem(current)}/>
            <BarButton icon={LockOpen} label="Move out" onClick={outOfLocked}/>
          </>) : (<>
            <BarButton icon={Share2} label="Share" onClick={() => sharePhoto(current)}/>
            <BarButton icon={SlidersHorizontal} label="Edit" onClick={() => (isVideo ? toast.info("Trim videos in the TeleStore Android app.") : onEdit?.(current))}/>
            <BarButton icon={Plus} label="Add to" onClick={() => setAddTo(true)}/>
            <BarButton icon={Trash2} label="Trash" onClick={trash}/>
          </>)}
      </div>
      <Dialog open={confirmForever} onOpenChange={setConfirmForever}>
        <DialogContent className="gphotos sm:max-w-md">
          <DialogHeader><DialogTitle>Delete forever from Photos?</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">It leaves Photos for good. Its file stays in Files.</p>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setConfirmForever(false)}>Cancel</Button>
            <Button type="button" variant="destructive" onClick={deleteForever}>Delete forever</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {lockedMove.dialog}
      {details && <DetailsPanel item={current} onClose={() => setDetails(false)} onChanged={replace}/>}
      <AddToDialog open={addTo} onOpenChange={setAddTo} starred={current.photoFavorite} onFavourite={() => { setAddTo(false); star(); }} onAlbum={toAlbum}/>
    </div>);
};
