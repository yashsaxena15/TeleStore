import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowUpDown, Folder, HardDrive, HardDriveDownload, Home, Images, Inbox, ListMusic, Plus, Settings, Share2, ShieldCheck, Star, Trash2, Users, X, Cloud } from "lucide-react";
import { cn } from "@/lib/utils";
import { isFileDrag, isItemDrag } from "@/features/explorer/lib/dragStore";
import { describePlace } from "@/features/explorer/lib/explorerPlace";
import { filesOf, placeOf, viewOf } from "./tabsModel";

const PAGES = {
    photos: ["Photos", Images], playlists: ["Playlists", ListMusic], offline: ["Offline", HardDriveDownload], transfers: ["Transfers", ArrowUpDown],
    storage: ["Storage", HardDrive], settings: ["Settings", Settings], "shared-with-me": ["Shared with me", Users], "shared-by-me": ["Shared by me", Share2],
};
const TAB_TYPE = "application/x-telestore-tab";
// Holding dragged items over a tab this long opens it
const HOVER_MS = 500;

/** A tab's name and icon. */
function tabLabel(tab) {
    const place = placeOf(tab);
    const files = filesOf(place);
    if (!files) {
        const [name, icon] = PAGES[viewOf(place)] || PAGES.settings;
        return { name, icon };
    }
    const where = describePlace(files);
    const name = files.path[files.path.length - 1] || "Home";
    const icon = where.isCloud ? Cloud : where.isTrash ? Trash2 : where.apiPath === "/starred" ? Star : where.apiPath === "/inbox" ? Inbox
        : where.apiPath === "/Vault" ? ShieldCheck : where.apiPath === "/Home" ? Home : Folder;
    return { name, icon };
}

/** The row of tabs above the page, on computers and tablets. */
export function TabBar({ tabs, activeId, canBack, canForward, full, onBack, onForward, onSelect, onClose, onNew, onMove, onDropOn }) {
    const [over, setOver] = useState(null);
    const hover = useRef({ id: null, timer: null });
    const barRef = useRef(null);

    const stopHover = () => {
        clearTimeout(hover.current.timer);
        hover.current = { id: null, timer: null };
        setOver(null);
    };
    useEffect(() => () => clearTimeout(hover.current.timer), []);
    useEffect(() => {
        barRef.current?.querySelector('[aria-selected="true"]')?.parentElement.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [activeId, tabs.length]);

    const onDragOver = (e, id) => {
        if (e.dataTransfer.types.includes(TAB_TYPE)) {
            e.preventDefault();
            return;
        }
        const files = isFileDrag(e);
        if (!files && !isItemDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = files ? "copy" : "move";
        if (hover.current.id === id) return;
        stopHover();
        setOver(id);
        hover.current = { id, timer: id === activeId ? null : setTimeout(() => onSelect(id), HOVER_MS) };
    };
    const onDrop = (e, id) => {
        const tabId = e.dataTransfer.getData(TAB_TYPE);
        const wanted = tabId || isFileDrag(e) || isItemDrag(e);
        stopHover();
        if (!wanted) return;
        e.preventDefault();
        e.stopPropagation();
        if (tabId) onMove(tabId, id);
        else onDropOn(e, id);
    };
    const onKeyDown = (e, id) => {
        const at = tabs.findIndex((t) => t.id === id);
        const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (to === undefined && e.key !== "Delete") return;
        // The file grid listens to these keys too
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Delete") return void (tabs.length > 1 && onClose(id));
        const next = tabs[to];
        if (!next) return;
        onSelect(next.id);
        barRef.current?.querySelector(`[data-tab="${next.id}"]`)?.focus();
    };

    const arrow = "grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35";
    return (<div className="hidden md:flex h-10 shrink-0 items-end gap-0.5 border-b border-border bg-sidebar px-2 select-none" onContextMenu={(e) => e.preventDefault()}>
      <div className="flex items-center self-center pr-1">
        <button type="button" className={arrow} disabled={!canBack} onClick={onBack} title="Back" aria-label="Go back in this tab"><ArrowLeft className="h-4 w-4"/></button>
        <button type="button" className={arrow} disabled={!canForward} onClick={onForward} title="Forward" aria-label="Go forward in this tab"><ArrowRight className="h-4 w-4"/></button>
      </div>
      <div ref={barRef} role="tablist" aria-label="Open tabs" className="flex min-w-0 items-end gap-0.5 overflow-x-auto no-scrollbar" onWheel={(e) => { e.currentTarget.scrollLeft += e.deltaY; }}>
        {tabs.map((tab) => {
            const active = tab.id === activeId;
            const { name, icon: Icon } = tabLabel(tab);
            return (<div key={tab.id} role="presentation" draggable
                className={cn("group/tab relative -mb-px flex h-8 w-48 min-w-28 shrink items-center rounded-t-lg border border-b-0 text-xs transition-colors",
                    active ? "border-border bg-background font-medium text-foreground" : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    over === tab.id && "bg-primary/15 text-foreground ring-2 ring-inset ring-primary")}
                onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData(TAB_TYPE, tab.id);
                }}
                onDragEnter={(e) => onDragOver(e, tab.id)}
                onDragOver={(e) => onDragOver(e, tab.id)}
                onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget) && stopHover()}
                onDrop={(e) => onDrop(e, tab.id)}
                onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                onAuxClick={(e) => {
                    if (e.button !== 1) return;
                    e.preventDefault();
                    if (tabs.length > 1) onClose(tab.id);
                }}>
              <button type="button" role="tab" data-tab={tab.id} aria-selected={active} tabIndex={active ? 0 : -1} title={name}
                className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-t-lg pl-2.5 pr-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
                onClick={() => onSelect(tab.id)} onKeyDown={(e) => onKeyDown(e, tab.id)}>
                <Icon className="h-3.5 w-3.5 shrink-0"/>
                <span className="truncate">{name}</span>
              </button>
              {tabs.length > 1 && (<button type="button" tabIndex={active ? 0 : -1} onClick={() => onClose(tab.id)} title="Close tab (Alt+W)" aria-label={`Close tab ${name}`}
                className={cn("mr-1.5 grid h-5 w-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:opacity-100 touch:opacity-100", !active && "opacity-0 group-hover/tab:opacity-100")}>
                <X className="h-3.5 w-3.5"/>
              </button>)}
            </div>);
        })}
      </div>
      <button type="button" className={cn(arrow, "self-center")} disabled={full} onClick={onNew} title={full ? "Close a tab to open another" : "New tab (Alt+T)"} aria-label="New tab"><Plus className="h-4 w-4"/></button>
    </div>);
}
