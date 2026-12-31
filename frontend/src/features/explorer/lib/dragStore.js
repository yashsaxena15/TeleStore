// The TeleStore items being dragged, and the place they come from. Kept outside the file grid,
// because the grid shows another folder as soon as the drag switches tabs.
import { useSyncExternalStore } from "react";

let drag = null;
const listeners = new Set();
const set = (next) => {
    if (drag === next) return;
    drag = next;
    listeners.forEach((l) => l());
};

export const getDrag = () => drag;
export const endDrag = () => set(null);
export const useDrag = () => useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
}, getDrag);

export function beginDrag(items, source) {
    set({ items, source });
    const mine = drag;
    const stop = new AbortController();
    const finish = () => {
        stop.abort();
        if (drag === mine) set(null);
    };
    const options = { capture: true, signal: stop.signal };
    // The drop is handled first, then the drag is forgotten
    window.addEventListener("drop", () => setTimeout(finish), options);
    window.addEventListener("dragend", finish, options);
    // No dragend comes when the dragged tile is no longer on the page: a free pointer says it's over
    window.addEventListener("pointermove", (e) => e.buttons === 0 && finish(), options);
}

/** A drag of TeleStore items (not of files from the computer). */
export const isItemDrag = (e) => Boolean(drag) && e.dataTransfer.types.includes("application/json");
export const isFileDrag = (e) => !e.dataTransfer.types.includes("application/json") && e.dataTransfer.types.includes("Files");
