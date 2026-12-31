// Tabs in the website, like Windows File Explorer: each with its own folder, history and look,
// and dragging between them.
import { test, expect } from "@playwright/test";

const row = (page, name) => page.getByRole("row", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")},`) });
const tab = (page, name) => page.getByRole("tablist", { name: "Open tabs" }).getByRole("tab", { name, exact: true });
const allTabs = (page) => page.getByRole("tablist", { name: "Open tabs" }).getByRole("tab");
const newTab = (page) => page.getByRole("button", { name: "New tab", exact: true });
const sidebar = (page, name) => page.getByRole("complementary").first().getByRole("button", { name, exact: true });
const openBehind = (page, name) => row(page, name).click({ button: "middle" });
const moves = async (request) => (await (await request.get("/__requests")).json()).filter((r) => r.path === "/files/move").map((r) => JSON.parse(r.body));
const centre = async (locator) => {
    const box = await locator.boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
};
/** Presses on an item and starts dragging; the caller moves on and lets go. */
const pickUp = async (page, item) => {
    const [x, y] = await centre(item);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 12, y + 12, { steps: 3 });
};
const hold = async (page, over) => page.mouse.move(...(await centre(over)), { steps: 5 });

const DRIVE = {
    root: [{ id: "fold9", name: "Instagram saves", type: "folder" }, { id: "my_drive", name: "My files", type: "folder", is_virtual: true }],
    my_drive: [{ id: "work", name: "Work", type: "folder" }, { id: "notes", name: "notes.txt", type: "file", size: 12 }],
    work: [{ id: "plan", name: "plan.txt", type: "file", size: 9 }],
};

test.beforeEach(async ({ request, page }) => {
    await page.route("**/cloud/acc1/files?*", (route) => route.fulfill({ json: { account_name: "My Drive", items: DRIVE[new URL(route.request().url()).searchParams.get("folder_id")] || [] } }));
    await request.delete("/__requests");
    await page.goto("/");
    await expect(row(page, "Movies")).toBeVisible();
});

test("+ opens a tab, and each tab keeps its own folder and its own Back", async ({ page }) => {
    await expect(allTabs(page)).toHaveCount(1);
    await row(page, "Movies").click();
    await expect(tab(page, "Movies")).toHaveAttribute("aria-selected", "true");
    await newTab(page).click();
    await expect(allTabs(page)).toHaveCount(2);
    await expect(row(page, "Movies")).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await row(page, "Music").click();
    await expect(row(page, "Song 01.mp3")).toBeVisible();

    await tab(page, "Movies").click();
    await expect(page).toHaveURL(/\/Movies$/);
    await expect(row(page, "poster.jpg")).toBeVisible();
    // The browser's Back walks this tab, although the last step was made in the other one
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await expect(row(page, "Movies")).toBeVisible();
    await expect(tab(page, "Music")).toBeVisible();
    await page.getByRole("button", { name: "Go forward in this tab" }).click();
    await expect(page).toHaveURL(/\/Movies$/);

    await tab(page, "Music").click();
    await page.getByRole("button", { name: "Go back in this tab" }).click();
    await expect(row(page, "Documents")).toBeVisible();
    await expect(page.getByRole("button", { name: "Go back in this tab" })).toBeDisabled();
    await expect(tab(page, "Movies")).toBeVisible();
});

test("switching tabs the moment a folder opens keeps every tab in its own place", async ({ page }) => {
    await openBehind(page, "Music");
    for (let i = 0; i < 3; i++) {
        // One click right after the other, faster than anyone could
        await page.evaluate(async () => {
            const click = (sel, text) => [...document.querySelectorAll(sel)].find((el) => el.textContent.includes(text)).click();
            click('[role="row"]', "Movies");
            await new Promise((done) => setTimeout(done));
            click('[role="tab"]', "Music");
        });
        await expect(allTabs(page)).toHaveText(["Movies", "Music"]);
        await expect(tab(page, "Music")).toHaveAttribute("aria-selected", "true");
        await expect(page).toHaveURL(/\/Music$/);
        await expect(row(page, "Song 01.mp3")).toBeVisible();
        await tab(page, "Movies").click();
        await expect(row(page, "poster.jpg")).toBeVisible();
        await page.goBack();
        await expect(row(page, "Movies")).toBeVisible();
        // Opening the same folder twice within 250 ms counts as one double-click
        await page.waitForTimeout(300);
    }
});

test("middle click and the menu open a folder in a tab behind; closing works from both ways", async ({ page }) => {
    await openBehind(page, "Movies");
    await expect(allTabs(page)).toHaveText(["Home", "Movies"]);
    await expect(tab(page, "Home")).toHaveAttribute("aria-selected", "true");
    await row(page, "Music").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open in new tab" }).click();
    await expect(allTabs(page)).toHaveText(["Home", "Movies", "Music"]);

    await tab(page, "Movies").click({ button: "middle" });
    await expect(allTabs(page)).toHaveText(["Home", "Music"]);
    await tab(page, "Music").click();
    await page.getByRole("button", { name: "Close tab Music" }).click();
    await expect(allTabs(page)).toHaveText(["Home"]);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("button", { name: /^Close tab/ })).toHaveCount(0);
});

test("search, selection and scrolling come back with the tab", async ({ page }) => {
    await row(page, "Documents").click();
    await expect(row(page, "scan-0001.pdf")).toBeVisible();
    await row(page, "scan-0002.pdf").click({ modifiers: ["Control"] });
    const scroller = page.locator("[data-drag-container] .custom-scrollbar").first();
    await scroller.evaluate((el) => { el.scrollTop = 420; });
    await newTab(page).click();
    await page.getByRole("textbox", { name: "Search in Home" }).fill("mus");
    await expect(row(page, "Movies")).toHaveCount(0);

    await tab(page, "Documents").click();
    await expect(page.getByRole("textbox", { name: "Search in Documents" })).toHaveValue("");
    await expect(page.getByText(/1 selected/)).toBeVisible();
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(420);
    await tab(page, "Home").click();
    await expect(page.getByRole("textbox", { name: "Search in Home" })).toHaveValue("mus");
    await expect(row(page, "Movies")).toHaveCount(0);
});

test("pages can be tabs, and all tabs come back after a reload", async ({ page }) => {
    await openBehind(page, "Movies");
    await sidebar(page, "Storage").click();
    await expect(allTabs(page)).toHaveText(["Storage", "Movies"]);
    await tab(page, "Movies").click();
    await expect(row(page, "poster.jpg")).toBeVisible();
    await page.reload();
    await expect(allTabs(page)).toHaveText(["Storage", "Movies"]);
    await expect(row(page, "poster.jpg")).toBeVisible();
    await tab(page, "Storage").click();
    await expect(page).toHaveURL(/\/storage$/);
    await expect(page.getByRole("heading", { level: 1, name: "Storage" })).toBeVisible();
    await page.goBack();
    await expect(row(page, "Music")).toBeVisible();
});

test("a Google Drive tab keeps its place", async ({ page }) => {
    await newTab(page).click();
    await sidebar(page, "My Drive").click();
    await expect(row(page, "Instagram saves")).toBeVisible();
    await tab(page, "Home").click();
    await expect(row(page, "Movies")).toBeVisible();
    await tab(page, "My Drive").click();
    await expect(row(page, "Instagram saves")).toBeVisible();
    await page.reload();
    await expect(row(page, "Instagram saves")).toBeVisible();
});

test("a Google Drive tab left while it is still loading has its real name", async ({ page }) => {
    let finish;
    const loading = new Promise((done) => { finish = done; });
    await page.route("**/cloud/acc1/files?*", async (route) => {
        await loading;
        await route.fallback();
    });
    await newTab(page).click();
    await sidebar(page, "My Drive").click();
    await expect(tab(page, "My Drive")).toBeVisible();
    await tab(page, "Home").click();
    await expect(allTabs(page)).toHaveText(["Home", "My Drive"]);
    finish();
    await tab(page, "My Drive").click();
    await expect(row(page, "Instagram saves")).toBeVisible();
});

test("Google Drive folders open in tabs, and items move between them inside Drive", async ({ page, request }) => {
    await sidebar(page, "My Drive").click();
    await row(page, "My files").click();
    await openBehind(page, "Work");
    await expect(allTabs(page)).toHaveText(["My files", "Work"]);
    await pickUp(page, row(page, "notes.txt"));
    await hold(page, tab(page, "Work"));
    await expect(row(page, "plan.txt")).toBeVisible();
    await page.mouse.move(900, 700, { steps: 4 });
    await page.mouse.up();
    await expect(page.getByText('Moved "notes.txt" to Work')).toBeVisible();
    const sent = (await (await request.get("/__requests")).json()).filter((r) => r.path.endsWith("/transfer-internal")).map((r) => JSON.parse(r.body));
    expect(sent).toEqual([{ file_ids: ["notes"], target_folder_id: "work", operation: "cut" }]);
});

test("cut in one tab, paste in another", async ({ page, request }) => {
    await openBehind(page, "Movies");
    await row(page, "project-src.zip").click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Cut/ }).click();
    await tab(page, "Movies").click();
    await expect(row(page, "poster.jpg")).toBeVisible();
    await page.locator("[data-drag-container] .custom-scrollbar").first().click({ button: "right", position: { x: 500, y: 500 } });
    await page.getByRole("menuitem", { name: /^Paste/ }).click();
    await expect.poll(() => moves(request)).toEqual([expect.objectContaining({ target_path: "/Home/Movies" })]);
});

test("dropping on a tab moves everything selected into its folder", async ({ page, request }) => {
    await openBehind(page, "Music");
    await row(page, "Movies").click();
    await row(page, "Arrival.2016.1080p.mkv").click({ modifiers: ["Control"] });
    await row(page, "poster.jpg").click({ modifiers: ["Control"] });
    await pickUp(page, row(page, "poster.jpg"));
    await hold(page, tab(page, "Music"));
    await page.mouse.up();
    await expect(page.getByText("Moved 2 items to Music")).toBeVisible();
    const sent = await moves(request);
    expect(sent.map((m) => m.target_path)).toEqual(["/Home/Music", "/Home/Music"]);
    expect(new Set(sent.map((m) => String(m.file_id))).size).toBe(2);
    // Let go quickly: the tab did not open
    await expect(tab(page, "Movies")).toHaveAttribute("aria-selected", "true");
});

test("holding items over a tab opens it, to drop them in a folder there", async ({ page, request }) => {
    await openBehind(page, "Movies");
    await tab(page, "Movies").click();
    await pickUp(page, row(page, "poster.jpg"));
    await hold(page, tab(page, "Home"));
    await expect(row(page, "Documents")).toBeVisible();
    await hold(page, row(page, "Documents"));
    await page.mouse.up();
    await expect(page.getByText('Moved "poster.jpg" to Documents')).toBeVisible();
    expect((await moves(request)).map((m) => m.target_path)).toEqual(["/Home/Documents"]);
});

test("or in the open space of that tab; letting go where they came from does nothing", async ({ page, request }) => {
    await openBehind(page, "Movies");
    await pickUp(page, row(page, "project-src.zip"));
    await page.mouse.move(900, 700, { steps: 4 });
    await page.mouse.up();
    await pickUp(page, row(page, "project-src.zip"));
    await hold(page, tab(page, "Movies"));
    await expect(row(page, "poster.jpg")).toBeVisible();
    await page.mouse.move(900, 700, { steps: 4 });
    await page.mouse.up();
    await expect(page.getByText('Moved "project-src.zip" to Movies')).toBeVisible();
    expect(await moves(request)).toHaveLength(1);
});

test("places that can't take items say why, and nothing is moved", async ({ page, request }) => {
    await newTab(page).click();
    await sidebar(page, "Trash").click();
    await expect(row(page, "old-notes.txt")).toBeVisible();
    await newTab(page).click();
    await sidebar(page, "My Drive").click();
    await expect(row(page, "Instagram saves")).toBeVisible();
    await newTab(page).click();
    await sidebar(page, "Storage").click();
    await expect(tab(page, "Storage")).toBeVisible();
    await tab(page, "Home").click();
    for (const [name, message] of [["Trash", /Items in Trash can't be moved/], ["My Drive", /between Google Drive and TeleStore/], ["Storage", /isn't a folder/]]) {
        await pickUp(page, row(page, "project-src.zip"));
        await hold(page, tab(page, name));
        await page.mouse.up();
        await expect(page.getByText(message).first()).toBeVisible();
    }
    expect(await moves(request)).toEqual([]);
});

test("dropping on Home in the sidebar moves to Home", async ({ page, request }) => {
    await row(page, "Movies").click();
    await pickUp(page, row(page, "poster.jpg"));
    await hold(page, sidebar(page, "Home"));
    await page.mouse.up();
    await expect(page.getByText('Moved "poster.jpg" to Home')).toBeVisible();
    expect((await moves(request)).map((m) => m.target_path)).toEqual(["/Home"]);
});

test("files from the computer dropped on a tab upload to its folder", async ({ page, request }) => {
    await openBehind(page, "Movies");
    const files = await page.evaluateHandle(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(["hello"], "from-pc.txt", { type: "text/plain" }));
        return dt;
    });
    await tab(page, "Movies").dispatchEvent("dragover", { dataTransfer: files });
    await tab(page, "Movies").dispatchEvent("drop", { dataTransfer: files });
    await expect(page.getByText(/Added 1 file to Transfers/)).toBeVisible();
    await expect.poll(async () => JSON.stringify(await (await request.get("/__requests")).json())).toContain("/Home/Movies");
});

test("tabs can be reordered, and Alt+T and Alt+W open and close them", async ({ page }) => {
    await openBehind(page, "Movies");
    await openBehind(page, "Music");
    await tab(page, "Music").dragTo(tab(page, "Home"));
    await expect(allTabs(page)).toHaveText(["Music", "Home", "Movies"]);
    await page.keyboard.press("Alt+t");
    await expect(allTabs(page)).toHaveCount(4);
    await page.keyboard.press("Alt+w");
    await expect(allTabs(page)).toHaveCount(3);
    await page.getByRole("textbox", { name: "Search in" }).first().focus();
    await page.keyboard.press("Alt+w");
    await expect(allTabs(page)).toHaveCount(3);
});

test("many tabs scroll, and the open one is always fully in view", async ({ page }) => {
    await page.setViewportSize({ width: 834, height: 700 });
    for (let i = 2; i <= 20; i++) {
        await newTab(page).click();
        await expect(allTabs(page)).toHaveCount(i);
    }
    await expect(newTab(page)).toBeDisabled();
    const last = page.getByRole("button", { name: "Close tab Home" }).last();
    await expect(last).toBeInViewport({ ratio: 1 });
    await page.getByRole("tablist", { name: "Open tabs" }).hover();
    await page.mouse.wheel(0, -4000);
    await expect(allTabs(page).first()).toBeInViewport({ ratio: 0.9 });
});

test("a locked vault tab asks for the password again", async ({ page }) => {
    await page.evaluate(() => {
        const vault = { path: ["Private Vault", "Tax"], filter: "vault", crumbs: null };
        const saved = JSON.parse(sessionStorage.getItem("telestore.tabs"));
        saved.tabs.push({ id: "vault1", trail: [{ url: "/Private%20Vault/Tax", explorer: vault }], at: 0 });
        sessionStorage.setItem("telestore.tabs", JSON.stringify(saved));
    });
    await page.reload();
    await tab(page, "Tax").click();
    await expect(page.getByRole("dialog")).toBeVisible();
});

test("@phone there are no tabs on a phone", async ({ page }) => {
    await expect(newTab(page)).toBeHidden();
    await expect(page.getByRole("tablist", { name: "Open tabs" })).toBeHidden();
});
