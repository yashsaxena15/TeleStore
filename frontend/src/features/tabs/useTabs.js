import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import * as model from "./tabsModel";

// Each browser tab has its own tabs (sessionStorage). A copy in localStorage brings them back when
// the site is opened again later at its plain address.
const KEY = "telestore.tabs";

const read = (storage) => {
    try {
        return model.parseState(window[storage].getItem(KEY));
    }
    catch {
        return null;
    }
};
const write = (state) => {
    // What was selected is not worth saving: after a reload nothing is selected, as before
    const text = JSON.stringify({ ...state, tabs: state.tabs.map((t) => ({ ...t, ui: t.ui && { ...t.ui, selected: [] } })) });
    for (const storage of ["sessionStorage", "localStorage"]) {
        try {
            window[storage].setItem(KEY, text);
        }
        catch {
            // Storage blocked or full: tabs still work, they just aren't remembered
        }
    }
};

/** Logging out: the next person must not see which folders were open. */
export const forgetTabs = () => {
    for (const storage of ["sessionStorage", "localStorage"]) {
        try {
            window[storage].removeItem(KEY);
        }
        catch {
            // nothing saved
        }
    }
};

const pick = ({ pathname, search, hash }) => ({ pathname, search, hash });
const placeFrom = (location) => ({ url: `${location.pathname}${location.search}${location.hash}`, explorer: location.state?.explorer || null });
const entryIndex = () => window.history.state?.idx ?? 0;

/**
 * The open tabs, kept in step with the browser's address. The tabs are the truth and the address
 * follows them, because the router applies address changes a moment later than other updates.
 *
 * `location` is what the open tab shows ({ pathname, state, key }).
 */
export function useTabs() {
    const address = useLocation();
    const kind = useNavigationType();
    const navigate = useNavigate();
    const [state, setState] = useState(() => {
        const place = placeFrom(address);
        const saved = read("sessionStorage");
        if (saved) return model.resume(saved, place, entryIndex());
        // Opened at the plain address: the tabs from last time, showing the folder open then
        const earlier = place.url === "/" && !place.explorer ? read("localStorage") : null;
        if (!earlier) return model.createState(place, entryIndex());
        return model.resume({ ...earlier, owners: {} }, place, entryIndex());
    });
    const stateRef = useRef(state);
    const seen = useRef({ key: address.key, idx: entryIndex() });
    const [visit, setVisit] = useState(0);

    const commit = useCallback((next) => {
        if (next === stateRef.current) return;
        const before = stateRef.current;
        stateRef.current = next;
        setState(next);
        // Tells useExplorerHistory that the open tab shows another place now
        if (model.placeOf(model.activeTab(before)) !== model.placeOf(model.activeTab(next)) || before.active !== next.active) setVisit((n) => n + 1);
    }, []);
    useEffect(() => write(state), [state]);

    // Puts the open tab's place in the address bar, without a new Back step
    const showAddress = useCallback(() => {
        const next = stateRef.current;
        const tab = model.activeTab(next);
        const place = model.placeOf(tab);
        const options = { state: { ...(place.explorer ? { explorer: place.explorer } : {}), tab: tab.id } };
        navigate(place.url, { ...options, replace: true });
        // The browser needs at least as many Back steps as this tab has
        for (let i = entryIndex(); i < tab.at; i++) navigate(place.url, options);
    }, [navigate]);

    // Opened at the plain address while a folder is shown: the address says which one
    useEffect(() => {
        if (model.placeOf(model.activeTab(stateRef.current)).url !== placeFrom(address).url) showAddress();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the address the page opened with
    }, []);

    // Takes in what happened in the browser: a link, a folder, Back or Forward. Reads the browser
    // itself, not the router: the router's address lags behind for a moment, and switching tabs in
    // that moment would note the visit in the wrong tab.
    const sync = useCallback((back) => {
        const { key = "default", idx = 0, usr } = window.history.state || {};
        if (seen.current.key === key) return;
        const delta = idx - seen.current.idx;
        seen.current = { key, idx };
        const now = stateRef.current;
        const place = placeFrom({ ...pick(window.location), state: usr });
        if (usr?.tab && !back) {
            // Our own correction (showAddress)
            const owners = { ...now.owners };
            for (let i = idx - Math.max(0, delta); i <= idx; i++) owners[i] = usr.tab;
            return commit({ ...now, owners, last: Math.max(now.last, idx) });
        }
        if (!back && delta >= 0) return commit(delta ? model.recordPush(now, place, idx) : model.recordReplace(now, place, idx));
        const next = model.recordPop(now, place, idx, delta);
        commit(next);
        if (!model.samePlace(model.placeOf(model.activeTab(next)), place)) showAddress();
    }, [commit, showAddress]);
    useLayoutEffect(() => sync(kind === "POP"), [address, kind, sync]);

    const change = useCallback((act) => {
        sync();
        const next = act(stateRef.current);
        const switched = next.active !== stateRef.current.active;
        commit(next);
        if (switched) showAddress();
        return switched ? model.activeTab(next) : null;
    }, [commit, showAddress, sync]);

    const step = (delta) => {
        sync();
        const now = stateRef.current;
        if (!model.canStep(model.activeTab(now), delta)) return;
        const idx = entryIndex();
        if (delta < 0 ? idx > 0 : idx < now.last) return void navigate(delta);
        commit(model.step(now, delta));
        showAddress();
    };

    const active = model.activeTab(state);
    const [pathname] = model.placeOf(active).url.split(/[?#]/);
    return {
        tabs: state.tabs,
        active,
        location: { pathname, state: { explorer: model.placeOf(active).explorer }, key: `${active.id}:${visit}` },
        canBack: model.canStep(active, -1),
        canForward: model.canStep(active, 1),
        back: () => step(-1),
        forward: () => step(1),
        /** Call after navigating, so the tab's name follows at once. */
        sync,
        full: state.tabs.length >= model.MAX_TABS,
        /** These return the tab to show when the open tab changed; `snapshot` is the look of the one left. */
        select: (id, snapshot) => change((now) => model.selectTab(model.keep(now, snapshot), id)),
        open: (place, snapshot) => change((now) => model.addTab(model.keep(now, snapshot), place, { activate: true })),
        openBehind: (place) => void change((now) => model.addTab(now, place)),
        close: (id) => change((now) => model.closeTab(now, id)),
        move: (id, overId) => void change((now) => model.moveTab(now, id, overId)),
    };
}
