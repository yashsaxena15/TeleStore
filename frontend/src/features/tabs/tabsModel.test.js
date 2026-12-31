import { describe, expect, it } from "vitest";
import { activeTab, addTab, canStep, closeTab, createState, filesOf, HOME, keep, MAX_TABS, moveTab, parseState, placeOf, recordPop, recordPush, recordReplace, resume, selectTab } from "./tabsModel";

const folder = (...path) => ({ url: `/${path.join("/")}`, explorer: { path: ["Home", ...path], filter: "all", crumbs: null } });
const page = (url) => ({ url, explorer: null });
const url = (state) => placeOf(activeTab(state)).url;

describe("one tab", () => {
    it("walks back and forward exactly as the browser does", () => {
        let s = createState(HOME, 0);
        s = recordPush(s, folder("Movies"), 1);
        s = recordPush(s, page("/photos"), 2);
        s = recordPop(s, folder("Movies"), 1, -1);
        expect(url(s)).toBe("/Movies");
        s = recordPop(s, HOME, 0, -1);
        expect(url(s)).toBe("/");
        s = recordPop(s, page("/photos"), 2, 2);
        expect(url(s)).toBe("/photos");
    });
    it("takes entries it did not make as they are", () => {
        const s = recordPop(createState(folder("Movies"), 3), page("/storage"), 2, -1);
        expect(url(s)).toBe("/storage");
        expect(canStep(activeTab(s), 1)).toBe(true);
    });
    it("does not list a folder twice when the address is only corrected", () => {
        let s = createState(folder("Movies"), 0);
        s = recordPush(s, page("/"), 1);
        s = recordReplace(s, folder("Movies"), 1);
        expect(activeTab(s).trail).toHaveLength(1);
    });
});

describe("several tabs", () => {
    const two = () => {
        let s = createState(HOME, 0);
        s = recordPush(s, folder("Movies"), 1);
        const a = s.active;
        s = addTab(s, HOME, { activate: true });
        s = recordReplace(s, HOME, 1);
        s = recordPush(s, folder("Music"), 2);
        return { s, a, b: s.active };
    };
    it("Back moves only the open tab", () => {
        const { s, a } = two();
        const inA = selectTab(s, a);
        // The browser's previous entry belongs to the other tab; this tab still goes to its own Home
        const back = recordPop(inA, HOME, 1, -1);
        expect(back.active).toBe(a);
        expect(url(back)).toBe("/");
        expect(back.tabs[1].trail[back.tabs[1].at].url).toBe("/Music");
    });
    it("Back with nothing behind stays where it is", () => {
        const { s } = two();
        let b = recordPop(s, HOME, 1, -1);
        b = recordPop(b, HOME, 0, -1);
        expect(url(b)).toBe("/");
        expect(b.active).toBe(s.active);
    });
    it("opens new tabs next to the open one, in the order they were opened", () => {
        let s = createState();
        s = addTab(s, folder("Last"), { activate: false });
        s = addTab(s, folder("Next"));
        expect(s.tabs.map((t) => placeOf(t).url)).toEqual(["/", "/Last", "/Next"]);
    });
    it("closing the open tab shows its neighbour, and the last tab stays", () => {
        const { s, a, b } = two();
        const left = closeTab(s, b);
        expect(left.active).toBe(a);
        expect(closeTab(left, a)).toBe(left);
        expect(closeTab(s, a).active).toBe(b);
    });
    it("keeps a folder opened just before the switch, and its Back", () => {
        const s = keep(createState(HOME, 0), { files: folder("Movies").explorer, ui: {} });
        expect(url(s)).toBe("/Movies");
        expect(canStep(activeTab(s), -1)).toBe(true);
        // Nothing new on screen: nothing is added
        expect(activeTab(keep(s, { files: folder("Movies").explorer })).trail).toHaveLength(2);
        // Under a page, the folder is only remembered
        expect(url(keep(createState(page("/photos"), 0), { files: folder("Movies").explorer }))).toBe("/photos");
    });
    it("corrects a Drive folder's name without adding a step", () => {
        const drive = (name) => ({ path: [name], filter: "cloud:a:root", crumbs: [{ id: "root", name }] });
        const s = keep(createState({ url: "/", explorer: drive("Google Drive") }, 0), { files: drive("My Drive") });
        expect(activeTab(s).trail).toHaveLength(1);
        expect(filesOf(placeOf(activeTab(s))).path).toEqual(["My Drive"]);
    });
    it("reorders", () => {
        const { s, a, b } = two();
        expect(moveTab(s, b, a).tabs.map((t) => t.id)).toEqual([b, a]);
    });
    it("stops at the limit", () => {
        let s = createState();
        for (let i = 0; i < MAX_TABS + 5; i++) s = addTab(s, HOME);
        expect(s.tabs).toHaveLength(MAX_TABS);
    });
});

describe("saved tabs", () => {
    it("come back after a reload", () => {
        let s = createState(HOME, 0);
        s = addTab(s, folder("Movies"), { activate: true });
        const back = resume(parseState(JSON.stringify(s)), folder("Movies"), 0);
        expect(back.tabs).toHaveLength(2);
        expect(url(back)).toBe("/Movies");
        expect(activeTab(back).trail).toHaveLength(1);
    });
    it("an address typed by hand opens in the open tab", () => {
        const s = resume(createState(HOME, 0), page("/storage"), 0);
        expect(s.tabs).toHaveLength(1);
        expect(url(s)).toBe("/storage");
    });
    it("broken data is ignored", () => {
        for (const text of [null, "", "{}", '{"tabs":[]}', '{"tabs":[{"id":"a","trail":[{"url":5}],"at":0}]}']) expect(parseState(text)).toBeNull();
    });
});

it("knows a tab's folder, and that pages have none", () => {
    expect(filesOf(page("/Movies/Old")).path).toEqual(["Home", "Movies", "Old"]);
    expect(filesOf(page("/photos"))).toBeNull();
});
