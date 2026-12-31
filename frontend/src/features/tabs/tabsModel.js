// Tabs in the website, like Windows File Explorer: what is open, and where each tab has been.
// Plain functions over one state object, so the rules can be tested without a browser.
//
// The browser has a single Back/Forward list for the whole page, but every tab needs its own.
// So each tab keeps its own trail, and the browser's Back and Forward only say "one step back"
// or "one step forward": the step is taken in the tab that is open. `owners` remembers which tab
// made each browser entry; entries nobody here made (before a reload, say) are taken as they are.
import { explorerUrl, pathFromUrl, sameLocation, viewFromPathname } from "@/features/explorer/lib/explorerRoutes";

export const MAX_TABS = 20;
const MAX_TRAIL = 50;

export const HOME = { url: "/", explorer: { path: ["Home"], filter: "all", crumbs: null } };

let counter = 0;
const newId = () => `t${Date.now().toString(36)}${(counter++).toString(36)}`;

export const createTab = (place = HOME) => ({ id: newId(), trail: [place], at: 0, files: null, ui: null });

/** The place a tab shows: { url, explorer }, where explorer is its folder, filter and Drive path. */
export const placeOf = (tab) => tab.trail[tab.at];
export const pathnameOf = (place) => place.url.split(/[?#]/)[0];
export const viewOf = (place) => viewFromPathname(pathnameOf(place));

/** The folder a place shows, or null for a page such as Photos or Settings. */
export function filesOf(place) {
    if (viewOf(place) !== "files") return null;
    return place.explorer || { path: pathFromUrl(pathnameOf(place)), filter: null, crumbs: null };
}

export function samePlace(a, b) {
    if (a.url !== b.url) return false;
    return !a.explorer || !b.explorer || sameLocation(a.explorer, b.explorer);
}

export const activeTab = (state) => state.tabs.find((t) => t.id === state.active) || state.tabs[0];

export function createState(place = HOME, idx = 0) {
    const tab = createTab(place);
    return { tabs: [tab], active: tab.id, owners: { [idx]: tab.id }, last: idx };
}

const updateActive = (state, change) => ({ ...state, tabs: state.tabs.map((t) => (t.id === state.active ? change(t) : t)) });
const own = (state, idx) => ({ ...state, owners: { ...state.owners, [idx]: state.active } });

const goTo = (tab, place) => {
    const trail = [...tab.trail.slice(0, tab.at + 1), place].slice(-MAX_TRAIL);
    return { ...tab, trail, at: trail.length - 1 };
};

/** The open tab went somewhere new: browser entries after this one are gone. */
export function recordPush(state, place, idx) {
    const owners = Object.fromEntries(Object.entries(state.owners).filter(([i]) => Number(i) < idx));
    const next = own({ ...state, owners, last: idx }, idx);
    return samePlace(placeOf(activeTab(state)), place) ? next : updateActive(next, (t) => goTo(t, place));
}

/** The open tab's address was corrected in place. */
export function recordReplace(state, place, idx) {
    return updateActive(own(state, idx), (t) => {
        const trail = [...t.trail];
        trail[t.at] = place;
        // "/" turning into the folder that was already open must not leave it there twice
        if (t.at > 0 && samePlace(trail[t.at - 1], place)) {
            trail.splice(t.at, 1);
            return { ...t, trail, at: t.at - 1 };
        }
        return { ...t, trail };
    });
}

/** Back or Forward in the browser, `delta` entries away. */
export function recordPop(state, place, idx, delta) {
    if (!delta) return recordReplace(state, place, idx);
    const tab = activeTab(state);
    if (state.owners[idx] === undefined) {
        const next = tab.at + Math.sign(delta);
        if (tab.trail[next] && samePlace(tab.trail[next], place)) return updateActive(own(state, idx), (t) => ({ ...t, at: next }));
        if (delta > 0) return updateActive(own(state, idx), (t) => goTo(t, place));
        return updateActive(own(state, idx), (t) => ({ ...t, trail: [...t.trail.slice(0, t.at), place, ...t.trail.slice(t.at)] }));
    }
    return step(own(state, idx), delta);
}

/** Moves the open tab along its own trail, as far as it goes. */
export function step(state, delta) {
    return updateActive(state, (t) => ({ ...t, at: Math.min(t.trail.length - 1, Math.max(0, t.at + delta)) }));
}

export const canStep = (tab, delta) => Boolean(tab.trail[tab.at + delta]);

/** Keeps what the open tab looks like (search, sorting, selection…) for when it is shown again. */
export function keep(state, snapshot) {
    return updateActive(state, (t) => {
        const tab = { ...t, ...snapshot };
        const files = snapshot?.files;
        const place = placeOf(t);
        // Pages have no folder of their own; a page address without details is the folder itself
        if (!files || viewOf(place) !== "files") return tab;
        const shown = { path: files.path, filter: files.filter, crumbs: files.filter?.startsWith("cloud:") ? files.crumbs : null };
        if (place.explorer && sameLocation(place.explorer, shown)) return tab;
        // The folder on screen was opened a moment ago and its address has not arrived yet
        const now = { url: shown.crumbs ? "/" : explorerUrl(shown.path), explorer: shown };
        const known = !place.explorer || (shown.crumbs && place.explorer.filter === shown.filter);
        return known ? { ...tab, trail: tab.trail.map((p, i) => (i === tab.at ? now : p)) } : goTo(tab, now);
    });
}

/** A new tab goes right after the open one, or after others just opened from it. */
export function addTab(state, place, { activate = false } = {}) {
    if (state.tabs.length >= MAX_TABS) return state;
    const tab = { ...createTab(place), from: state.active };
    let at = state.tabs.findIndex((t) => t.id === state.active) + 1;
    while (state.tabs[at]?.from === state.active) at++;
    const tabs = [...state.tabs.slice(0, at), tab, ...state.tabs.slice(at)];
    return { ...state, tabs, active: activate ? tab.id : state.active };
}

/** Closes a tab; the one after it (or before) opens when it was the open one. The last tab stays. */
export function closeTab(state, id) {
    const at = state.tabs.findIndex((t) => t.id === id);
    if (at < 0 || state.tabs.length < 2) return state;
    const tabs = state.tabs.filter((t) => t.id !== id);
    return { ...state, tabs, active: state.active === id ? tabs[Math.min(at, tabs.length - 1)].id : state.active };
}

export const selectTab = (state, id) => (state.tabs.some((t) => t.id === id) ? { ...state, active: id } : state);

/** Puts a tab where another one is. */
export function moveTab(state, id, overId) {
    const from = state.tabs.findIndex((t) => t.id === id);
    const to = state.tabs.findIndex((t) => t.id === overId);
    if (from < 0 || to < 0 || from === to) return state;
    const tabs = [...state.tabs];
    tabs.splice(to, 0, ...tabs.splice(from, 1));
    return { ...state, tabs };
}

const isPlace = (p) => p && typeof p.url === "string" && p.url.startsWith("/") && (!p.explorer || Array.isArray(p.explorer.path));

/** Saved tabs, or null when they can't be used. */
export function parseState(text) {
    try {
        const saved = JSON.parse(text);
        const tabs = saved.tabs.filter((t) => t.id && Array.isArray(t.trail) && t.trail.every(isPlace) && t.trail[t.at]).slice(0, MAX_TABS);
        if (!tabs.length) return null;
        return { tabs, active: tabs.some((t) => t.id === saved.active) ? saved.active : tabs[0].id, owners: saved.owners || {}, last: saved.last || 0 };
    }
    catch {
        return null;
    }
}

/** The page has just loaded at `place`: fits it to the tabs saved in this browser tab. */
export function resume(saved, place, idx) {
    // Entries after this one may be from another visit: they are taken as they come
    const owners = Object.fromEntries(Object.entries(saved.owners).filter(([i]) => Number(i) < idx));
    const state = own({ ...saved, owners, last: Math.max(idx, 0) }, idx);
    const tab = activeTab(state);
    if (samePlace(placeOf(tab), place)) return updateActive(state, (t) => ({ ...t, trail: t.trail.map((p, i) => (i === t.at ? { ...p, ...(place.explorer ? place : {}) } : p)) }));
    // The plain address opens the site where it was left
    if (place.url === "/" && !place.explorer && viewOf(placeOf(tab)) === "files") return state;
    for (const delta of [-1, 1])
        if (tab.trail[tab.at + delta] && samePlace(tab.trail[tab.at + delta], place)) return step(state, delta);
    return updateActive(state, (t) => goTo(t, place));
}
