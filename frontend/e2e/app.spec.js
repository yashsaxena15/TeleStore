// End-to-end checks of the main screens against the mock backend (see e2e/mock-server.mjs).
import fs from "node:fs";
import { test, expect } from "@playwright/test";

const row = (page, name) => page.getByRole("row", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")},`) });

const mutations = async (request) => (await (await request.get("/__requests")).json());

test.beforeEach(async ({ request, page }) => {
    await request.delete("/__requests");
    await page.addInitScript(() => {
        try {
            // Start each test in a clean state: Home, dark theme, details pane closed
            if (!sessionStorage.getItem("e2e-init")) {
                localStorage.clear();
                sessionStorage.setItem("e2e-init", "1");
            }
        }
        catch {
            // storage blocked
        }
    });
});

test.describe("navigation", () => {
    const DEEP = ["My Drive", "Games", "Open World", "Rockstar Games", "Grand Theft Auto 6", "Setup Files", "Grand Theft Auto VI [FitGirl Repack]"];
    test("a long path collapses its middle folders into a menu, like Google Drive", async ({ page }) => {
        await page.goto("/" + DEEP.map(encodeURIComponent).join("/"));
        const path = page.getByRole("navigation", { name: "Breadcrumb" });
        await expect(path.getByRole("button", { name: /Grand Theft Auto VI \[FitGirl Repack\]/ })).toBeVisible();
        await expect(path.getByRole("button", { name: "Home" })).toBeVisible();
        // The folders in between wait in "…"
        await path.getByRole("button", { name: /more folders? in the path/ }).click();
        await expect(page.getByRole("menuitem", { name: "Games", exact: true })).toBeVisible();
        await page.getByRole("menuitem", { name: "Games", exact: true }).click();
        await expect(page).toHaveURL(/\/My%20Drive\/Games$/);
    });

    test("the current folder's ▾ menu has its actions", async ({ page }) => {
        await page.goto("/Movies");
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: /Movies/ }).click();
        await expect(page.getByRole("menuitem", { name: "New folder" })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Copy link to this folder" })).toBeVisible();
        await page.getByRole("menuitem", { name: "Folder details" }).click();
        await expect(page.getByRole("menuitem")).toHaveCount(0);
    });

    test("@phone tapping the folder's name shows its path", async ({ page }) => {
        await page.goto("/" + DEEP.map(encodeURIComponent).join("/"));
        await page.getByRole("button", { name: /path and folder actions/ }).click();
        await page.getByRole("menuitem", { name: "Rockstar Games" }).click();
        await expect(page).toHaveURL(/\/Rockstar%20Games$/);
    });

    test("sidebar opens every page and the address follows", async ({ page }) => {
        await page.goto("/");
        await expect(row(page, "Movies")).toBeVisible();
        const sidebar = page.getByRole("complementary").first();
        await sidebar.getByRole("button", { name: "Transfers" }).click();
        await expect(page).toHaveURL(/\/transfers$/);
        await expect(page.getByRole("heading", { level: 1, name: "Transfers" })).toBeVisible();
        await sidebar.getByRole("button", { name: "Storage" }).click();
        await expect(page).toHaveURL(/\/storage$/);
        await expect(page.getByRole("heading", { level: 1, name: "Storage" })).toBeVisible();
        await sidebar.getByRole("button", { name: "Home" }).click();
        await expect(page).toHaveURL(/\/$/);
        await expect(row(page, "Movies")).toBeVisible();
    });

    test("opening a page address directly never creates a fake folder", async ({ page }) => {
        await page.goto("/storage");
        await expect(page.getByRole("heading", { level: 1, name: "Storage" })).toBeVisible();
        await page.getByRole("complementary").first().getByRole("button", { name: "Home" }).click();
        const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
        await expect(crumbs).toContainText("Home");
        await expect(crumbs).not.toContainText("storage");
    });

    test("browser back and forward move between folders and pages", async ({ page }) => {
        await page.goto("/");
        await row(page, "Movies").dblclick();
        await expect(row(page, "Arrival.2016.1080p.mkv")).toBeVisible();
        await page.getByRole("complementary").first().getByRole("button", { name: "Storage" }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Storage" })).toBeVisible();
        await page.goBack();
        await expect(row(page, "Arrival.2016.1080p.mkv")).toBeVisible();
        await page.goBack();
        await expect(row(page, "Movies")).toBeVisible();
        await page.goForward();
        await expect(row(page, "Arrival.2016.1080p.mkv")).toBeVisible();
    });

    test("settings tabs live in the address and old addresses still work", async ({ page }) => {
        await page.goto("/profile");
        const sections = page.getByRole("navigation", { name: "Settings sections" });
        await expect(sections.getByRole("button", { name: "Account" })).toHaveAttribute("aria-current", "page");
        await sections.getByRole("button", { name: "Vault" }).click();
        await expect(page).toHaveURL(/\/settings\?tab=vault$/);
        await expect(page.getByText("Auto-lock", { exact: true })).toBeVisible();
        await page.goto("/users");
        await expect(sections.getByRole("button", { name: "Users" })).toHaveAttribute("aria-current", "page");
    });
});

test.describe("users and connection", () => {
    test("owner turns a user off and uploads off, and adds a user", async ({ page, request }) => {
        await page.goto("/settings?tab=users");
        await expect(page.getByText("Needs Telegram")).toBeVisible();
        // Linked by Telegram ID without a username still reads as connected
        await expect(page.getByRole("row", { name: /admin/ })).toContainText("Connected");
        await expect(page.getByRole("row", { name: /family/ })).toContainText("Not connected");
        // The owner's own switches are locked
        await expect(page.getByRole("switch", { name: "admin is active" })).toBeDisabled();
        await page.getByRole("switch", { name: "family is active" }).click();
        await page.getByRole("switch", { name: "family can upload" }).click();
        // The two requests can arrive in either order
        await expect.poll(async () => (await mutations(request)).filter((r) => r.path === "/user/u2").map((r) => r.body).sort()).toEqual(['{"active":false}', '{"can_upload":false}']);

        await page.getByRole("button", { name: "Add user" }).first().click();
        const dialog = page.getByRole("dialog");
        await dialog.getByLabel("Username").fill("newbie");
        await dialog.getByLabel("Email").fill("newbie@example.com");
        await dialog.getByLabel("Password").fill("secret123");
        await dialog.getByRole("switch").click();
        await dialog.getByRole("button", { name: "Add user" }).click();
        await expect(page.getByText("newbie", { exact: true })).toBeVisible();
        const add = (await mutations(request)).find((r) => r.path === "/user" && r.method === "POST");
        expect(JSON.parse(add.body)).toMatchObject({ username: "newbie", can_upload: false });
    });

    test("the owner turns compress & extract off for everyone or one user", async ({ page, request }) => {
        await page.goto("/");
        await row(page, "Documents").click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Compress to ZIP" })).toBeVisible();
        await page.keyboard.press("Escape");

        await page.goto("/settings?tab=users");
        await page.getByRole("switch", { name: "Compress and extract for everyone" }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/system/settings")?.body).toBe('{"archives_enabled":false}');
        await page.getByLabel("Compress and extract for family").selectOption("block");
        await expect.poll(async () => (await mutations(request)).filter((r) => r.path === "/user/u2").map((r) => r.body)).toContain('{"archives":"block"}');

        // Gone from the file menu once it's off
        await page.goto("/");
        await row(page, "Documents").click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Move to Trash" }).or(page.getByRole("menuitem", { name: "Delete" })).first()).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Compress to ZIP" })).toHaveCount(0);
    });

    test("connection page in a browser shows only the index chat", async ({ page }) => {
        await page.goto("/settings?tab=connection");
        await expect(page.getByText("Index chat", { exact: true })).toBeVisible();
        await expect(page.getByText("Backend server URL")).toHaveCount(0);
        await expect(page.getByLabel("Chat ID")).toHaveValue("-1004314578828");
        // An empty chat ID can't be saved (uploads would stop working)
        await page.getByLabel("Chat ID").fill("");
        await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
    });
});

test.describe("trash, starter folders and new transfers", () => {
    test("Home in the Trash breadcrumb goes home without looping", async ({ page }) => {
        await page.goto("/");
        await page.getByRole("complementary").first().getByRole("button", { name: "Trash" }).click();
        await expect(row(page, "old-notes.txt")).toBeVisible();
        const before = await page.evaluate(() => history.length);
        await page.getByRole("button", { name: "Home", exact: true }).nth(1).click();
        await expect(row(page, "Movies")).toBeVisible();
        await page.waitForTimeout(1500);
        expect(await page.evaluate(() => history.length) - before).toBeLessThanOrEqual(1);
        await expect(page).toHaveURL(/\/$/);
    });

    test("items in Trash can't be dragged into a folder", async ({ page, request }) => {
        await page.goto("/");
        await page.getByRole("complementary").first().getByRole("button", { name: "Trash" }).click();
        await row(page, "old-notes.txt").dragTo(row(page, "Old stuff"));
        await expect(page.getByText(/Items in Trash can't be moved/).first()).toBeVisible();
        expect((await mutations(request)).some((r) => r.path === "/files/move")).toBe(false);
    });

    test("a starter folder like Documents can be deleted", async ({ page, request }) => {
        await page.goto("/");
        await row(page, "Documents").click({ button: "right" });
        const del = page.getByRole("menuitem", { name: /Delete|Move to Trash/i }).first();
        await expect(del).toBeEnabled();
        await del.click();
        const confirm = page.getByRole("alertdialog").or(page.getByRole("dialog"));
        await confirm.getByRole("button", { name: /Delete|Move to Trash/i }).last().click();
        await expect.poll(async () => (await mutations(request)).some((r) => /delete|trash/.test(r.path) && r.body.includes("f2"))).toBe(true);
    });

    test("right-click Move to Trash acts on every selected item", async ({ page, request }) => {
        await page.goto("/");
        await page.getByRole("button", { name: "Select Movies" }).click();
        await page.getByRole("button", { name: "Select Music" }).click();
        await page.getByRole("button", { name: "Select Documents" }).click();
        await row(page, "Music").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Move to Trash (3)" }).click();
        const confirm = page.getByRole("alertdialog").or(page.getByRole("dialog"));
        await confirm.getByRole("button", { name: /Delete|Move to Trash/i }).last().click();
        await expect.poll(async () => (await mutations(request)).filter((r) => r.path === "/files/trash").map((r) => JSON.parse(r.body).file_id).sort()).toEqual(["f1", "f2", "f3"]);
    });

    test("a folder copy says why its files failed and can retry them", async ({ page, request }) => {
        await page.goto("/transfers");
        const folder = page.getByRole("row").filter({ hasText: "Goa trip" });
        await expect(folder.getByText(/2 of 3 files failed: Google Drive refused the download/)).toBeVisible();
        // Only the failed files go again
        await folder.getByRole("button", { name: /Retry failed/ }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/transfers/remote/retry-failed")?.body).toBe('{"group_id":"drive1"}');
        expect((await mutations(request)).some((r) => r.path === "/transfers/remote/resume-group")).toBe(false);
    });

    test("live ↓/↑ totals, the machine, and Google's limit as a note on a running folder", async ({ page, request }) => {
        await page.goto("/transfers");
        await expect(page.getByRole("banner").getByText(/↓ .*MB\/s ↑ .*KB\/s/)).toBeVisible();
        const iso = page.getByRole("row").filter({ hasText: "ubuntu-24.04.1-desktop-amd64.iso" });
        await expect(iso.getByText("vm2")).toBeVisible();
        const tools = page.getByRole("row").filter({ hasText: "Other Tools" });
        await expect(tools.getByText("Downloading")).toBeVisible();
        await expect(tools.getByText(/^3 files wait for Google's limit · next resumes at /)).toBeVisible();
        await tools.getByRole("button", { name: /Resume now/ }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/transfers/remote/resume-group")?.body).toBe('{"group_id":"tools1"}');
    });

    test("a transfer's details: source link, destination, machine and what can be done", async ({ page }) => {
        await page.goto("/transfers");
        await page.getByRole("button", { name: "ubuntu-24.04.1-desktop-amd64.iso", exact: true }).click();
        const details = page.getByRole("dialog", { name: "ubuntu-24.04.1-desktop-amd64.iso" });
        await expect(details.getByText("magnet:?xt=urn:btih:ubuntu2404")).toBeVisible();
        await expect(details.getByText("/Home/ISO")).toBeVisible();
        await expect(details.getByText("vm2")).toBeVisible();
        await expect(details.getByRole("button", { name: "Copy link" })).toBeVisible();
        await expect(details.getByRole("button", { name: "Cancel" })).toBeVisible();
        await expect(details.getByRole("button", { name: "Retry" })).toHaveCount(0);
    });

    test("cancelling everything asks first", async ({ page, request }) => {
        await page.goto("/transfers");
        await page.getByRole("button", { name: "Bulk actions" }).click();
        await page.getByRole("menuitem", { name: "Cancel all…" }).click();
        const ask = page.getByRole("alertdialog", { name: "Cancel all transfers?" });
        await ask.getByRole("button", { name: "Keep them" }).click();
        await expect(ask).toBeHidden();
        expect((await mutations(request)).filter((r) => r.path.startsWith("/transfers/remote/cancel"))).toEqual([]);
    });

    test("a folder transfer has its own page: pages of 50, search, filter, per-file retry, retry failed, cancel asks", async ({ page, request }) => {
        await page.goto("/transfers");
        await page.getByRole("button", { name: "Other Tools", exact: true }).click();
        const folder = page.getByRole("region", { name: "Folder transfer Other Tools" });
        await expect(folder.getByText(/40 of 120 files/)).toBeVisible();
        await expect(folder.getByRole("link", { name: "https://drive.google.com/drive/folders/tools" })).toBeVisible();
        await expect(folder.getByText(/^3 files wait for Google's limit/)).toBeVisible();
        await expect(page.getByText("50 of 120 files")).toBeVisible();
        // Running first, then failed, waiting and done
        const files = page.getByRole("table", { name: "Files in Other Tools" }).getByRole("row");
        await expect(files.first()).toContainText("file-041.bin");
        await expect(files.nth(1)).toContainText("file-042.bin");
        // The next pages load by themselves near the end of the list, so "Load more" may be gone before a click
        await expect(async () => {
            await files.last().scrollIntoViewIfNeeded({ timeout: 1000 });
            await expect(page.getByText("120 of 120 files")).toBeVisible({ timeout: 1000 });
        }).toPass({ timeout: 15000 });
        await expect(files).toHaveCount(120);

        await page.getByRole("textbox", { name: "Search files" }).fill("file-007");
        await expect(page.getByText("1 of 1 files")).toBeVisible();
        await expect(files).toHaveCount(1);
        await page.getByRole("textbox", { name: "Search files" }).fill("");

        await page.getByRole("group", { name: "Filter files" }).getByRole("button", { name: "Failed" }).click();
        await expect(page.getByText("2 of 2 files")).toBeVisible();
        await expect.poll(async () => (await mutations(request)).some((r) => r.path === "/transfers/remote/groups/tools1/tasks" && r.body.includes("filter=failed"))).toBe(true);
        await page.getByRole("button", { name: "Retry file-043.bin" }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/transfers/remote/retry")?.body).toBe('{"task_id":"tool-43"}');

        await folder.getByRole("button", { name: "Retry 2 failed" }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/transfers/remote/retry-failed")?.body).toBe('{"group_id":"tools1"}');

        await folder.getByRole("button", { name: "Cancel folder…" }).click();
        const ask = page.getByRole("alertdialog", { name: "Cancel Other Tools?" });
        await expect(ask.getByText(/The 80 files not copied yet won't be/)).toBeVisible();
        await ask.getByRole("button", { name: "Cancel folder" }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/transfers/remote/cancel-group")?.body).toBe('{"group_id":"tools1"}');

        await page.getByRole("button", { name: "All transfers" }).click();
        await expect(page.getByRole("table", { name: "Transfers" })).toBeVisible();
    });

    test("the owner pauses and resumes a worker from Transfers", async ({ page, request }) => {
        await page.goto("/transfers");
        const workers = page.getByRole("region", { name: "Workers" });
        await expect(workers.getByText("Main server")).toBeVisible();
        await expect(workers.getByText("2 transfers running")).toBeVisible();
        await expect(workers.getByText("Offline")).toBeVisible();

        await workers.getByRole("button", { name: "Pause phone-redmi" }).click();
        await page.getByRole("menuitem", { name: /Stop now/ }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/worker/machines/phone-redmi/pause")?.body).toBe('{"stop_now":true}');
        await expect(page.getByText(/phone-redmi paused. 2 transfers went back to the queue/)).toBeVisible();
        await expect(workers.getByText("Takes no new transfers until resumed")).toBeVisible();

        await workers.getByRole("button", { name: "Resume phone-redmi" }).click();
        await expect.poll(async () => (await mutations(request)).some((r) => r.path === "/worker/machines/phone-redmi/resume")).toBe(true);
        await expect(workers.getByRole("button", { name: "Pause phone-redmi" })).toBeVisible();
    });

    test("New transfer offers leech, video and Instagram", async ({ page }) => {
        await page.goto("/transfers");
        await page.getByRole("button", { name: "New transfer" }).first().click();
        await expect(page.getByRole("menuitem", { name: /Remote leech/ })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: /Import from Instagram/ })).toBeVisible();
        await page.getByRole("menuitem", { name: /Download video or audio/ }).click();
        await expect(page.getByRole("dialog", { name: "Download video or audio" })).toBeVisible();
    });
});

test.describe("large downloads", () => {
    test("a big file goes to the browser's own downloads", async ({ page, request }) => {
        await page.goto("/");
        await row(page, "Music").dblclick();
        await page.getByRole("button", { name: "Select huge-backup.zip" }).click();
        const download = page.waitForEvent("download");
        await page.getByRole("toolbar", { name: "1 selected" }).getByRole("button", { name: /^Download/ }).click();
        expect((await download).suggestedFilename()).toBe("huge-backup.zip");
        // Saved by the browser (straight to disk), not collected in the page's memory
        const calls = (await mutations(request)).filter((r) => r.path === "/dl/huge-backup.zip");
        expect(calls.map((c) => c.method)).toEqual(["HEAD", "GET"]);
        expect(calls[1].body).toMatch(/file_id=f500/);
        expect(calls[1].body).toMatch(/download=1/);
        await page.goto("/transfers");
        await expect(page.getByText("In browser downloads").first()).toBeVisible();
    });
});

test.describe("staying signed in", () => {
    test("moving between pages doesn't re-check the sign-in", async ({ page }) => {
        let checks = 0;
        page.on("request", (r) => { if (new URL(r.url()).pathname === "/auth/check") checks++; });
        await page.goto("/");
        await expect(row(page, "Movies")).toBeVisible();
        const sidebar = page.getByRole("complementary").first();
        for (const name of ["Transfers", "Storage", "Home", "Transfers", "Home"])
            await sidebar.getByRole("button", { name }).click();
        await expect(row(page, "Movies")).toBeVisible();
        expect(checks).toBe(1);
    });

    test("a slow or dropped check doesn't sign you out", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("auth_token", "kept-token"));
        let calls = 0;
        await page.route("**/auth/check", async (route) => {
            calls++;
            if (calls === 1)
                return route.abort("connectionreset");
            await new Promise((r) => setTimeout(r, 4000)); // slower than the old 3-second limit
            return route.continue();
        });
        await page.goto("/");
        await expect(row(page, "Movies")).toBeVisible({ timeout: 15000 });
        await expect(page).not.toHaveURL(/\/login/);
        expect(await page.evaluate(() => localStorage.getItem("auth_token"))).toBe("kept-token");
    });
});

test.describe("video and audio downloads", () => {
    const openDialog = async (page) => {
        await page.goto("/");
        await page.getByRole("button", { name: "New", exact: true }).first().click();
        await page.getByRole("menuitem", { name: /Download video or audio/ }).click();
        const dialog = page.getByRole("dialog", { name: "Download video or audio" });
        await expect(dialog).toBeVisible();
        return dialog;
    };
    const downloadBody = async (request) => JSON.parse((await mutations(request)).find((r) => r.path === "/transfers/remote/media").body);

    test("one video as MP3 into the open folder", async ({ page, request }) => {
        const dialog = await openDialog(page);
        // Copied from a chat with the message time stuck to it
        await dialog.getByLabel("Link", { exact: true }).fill("https://www.youtube.com/watch?v=dQw4w9WgXcQ 05:23 PM");
        await expect(dialog.getByLabel("Link", { exact: true })).toHaveValue("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
        await expect(dialog.getByLabel("Link preview")).toContainText("Never Gonna Give You Up");
        await expect(dialog.getByLabel("Link preview")).toContainText("3:33");
        await dialog.getByRole("radio", { name: "Audio only" }).click();
        // The site's own audio first; MP3 320 says it won't sound better than the 130 kbps source
        await dialog.getByLabel("Audio format").selectOption("mp3:320");
        await expect(dialog.getByText(/source is 130 kbps/)).toBeVisible();
        await dialog.getByRole("button", { name: "Download", exact: true }).click();
        await expect(page.getByText("Downloading 2 video files.")).toBeVisible();
        expect(await downloadBody(request)).toEqual({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", choice: { mode: "audio", audio_format: "mp3", audio_bitrate: "320" }, destination: { kind: "home", path: "/Home" }, sync: false });
    });

    test("the quality list shows exactly what the video has", async ({ page, request }) => {
        const dialog = await openDialog(page);
        await dialog.getByLabel("Link", { exact: true }).fill("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
        await expect(dialog.getByLabel("Link preview")).toContainText("Never Gonna Give You Up");
        const options = await dialog.getByLabel("Quality").locator("option").allTextContents();
        expect(options[0]).toBe("Best available (2160p)");
        expect(options.slice(1, 9).map((o) => o.split(" ")[0])).toEqual(["2160p", "1440p", "1080p", "720p", "480p", "360p", "240p", "144p"]);
        expect(options.at(-1)).toMatch(/Most compatible/);
        await dialog.getByLabel("Quality").selectOption("2160");
        await dialog.getByRole("button", { name: "Download", exact: true }).click();
        await expect.poll(async () => (await mutations(request)).some((r) => r.path === "/transfers/remote/media")).toBe(true);
        expect((await downloadBody(request)).choice.quality).toBe("2160");
    });

    test("Facebook shows its HD and SD versions", async ({ page, request }) => {
        const dialog = await openDialog(page);
        await dialog.getByLabel("Link", { exact: true }).fill("https://www.facebook.com/facebook/videos/10153231379946729/");
        await expect(dialog.getByLabel("Link preview")).toContainText("How to Share With Just Friends");
        expect(await dialog.getByLabel("Quality").locator("option").allTextContents()).toEqual(["Best available", "HD", "SD"]);
        await dialog.getByLabel("Quality").selectOption("fmt:hd");
        await dialog.getByRole("button", { name: "Download", exact: true }).click();
        await expect.poll(async () => (await mutations(request)).some((r) => r.path === "/transfers/remote/media")).toBe(true);
        expect((await downloadBody(request)).choice.quality).toBe("fmt:hd");
    });

    test("chosen playlist videos at 720p with subtitles", async ({ page, request }) => {
        const dialog = await openDialog(page);
        await dialog.getByLabel("Link", { exact: true }).fill("https://www.youtube.com/playlist?list=PL123");
        await expect(dialog.getByLabel("Link preview")).toContainText("Playlist · 3 videos");
        await expect(dialog.getByLabel("Playlist videos")).toContainText("1:02:05");
        await dialog.getByRole("checkbox", { name: /Song two/ }).uncheck();
        await dialog.getByLabel("Quality").selectOption("720");
        await dialog.getByLabel("Subtitles").selectOption("hi");
        await dialog.getByRole("checkbox", { name: /Also download new videos automatically/ }).check();
        await dialog.getByRole("button", { name: "Download 2 videos" }).click();
        await expect.poll(async () => (await mutations(request)).some((r) => r.path === "/transfers/remote/media")).toBe(true);
        const body = await downloadBody(request);
        expect(body.items).toEqual([1, 3]);
        expect(body.sync).toBe(true);
        expect(body.choice).toEqual({ mode: "video", quality: "720", subtitles: "hi" });
    });

    test("a refused link says why", async ({ page }) => {
        const dialog = await openDialog(page);
        await dialog.getByLabel("Link", { exact: true }).fill("http://127.0.0.1:8000/admin");
        await expect(dialog.getByRole("alert")).toHaveText("Links to private or local network addresses can't be downloaded.");
        await expect(dialog.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
    });

    test("the owner adds a cookies.txt", async ({ page }) => {
        await page.goto("/settings?tab=integrations");
        await expect(page.getByRole("heading", { name: "Video downloads" })).toBeVisible();
        await expect(page.getByText("yt-dlp 2026.10.21")).toBeVisible();
        await page.getByLabel("cookies.txt file").setInputFiles({ name: "cookies.txt", mimeType: "text/plain", buffer: Buffer.from("# Netscape HTTP Cookie File\n") });
        await expect(page.getByText("Signed in", { exact: true })).toBeVisible();
        await expect(page.getByText(/YouTube confirmed the sign-in/).first()).toBeVisible();
        await expect(page.getByText("Bot-check helper running")).toBeVisible();
    });

    test("the owner updates yt-dlp", async ({ page }) => {
        await page.goto("/settings?tab=integrations");
        await page.getByRole("button", { name: "Update yt-dlp" }).click();
        await expect(page.getByText("yt-dlp is now 2026.11.03")).toBeVisible();
        await expect(page.getByText(/yt-dlp 2026.11.03 \(updated; built-in 2026.10.21\)/)).toBeVisible();
        await expect(page.getByRole("button", { name: "Use the built-in version" })).toBeVisible();
    });

    test("synced playlists can be checked, paused and removed", async ({ page, request }) => {
        await page.goto("/settings?tab=integrations");
        const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "Synced playlists" }) });
        await expect(panel).toContainText("Daily mix");
        await expect(panel).toContainText("Playlist · MP3 · to /Home/Music");
        await panel.getByRole("button", { name: "Check now" }).click();
        await expect(page.getByText("3 new videos queued")).toBeVisible();
        await panel.getByRole("button", { name: "Pause" }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/transfers/remote/media/syncs/sync_1")?.body).toBe('{"enabled":false}');
    });
});

test.describe("import from Instagram", () => {
    const openDialog = async (page) => {
        await page.goto("/");
        await page.getByRole("button", { name: "New", exact: true }).first().click();
        await page.getByRole("menuitem", { name: /Import from Instagram/ }).click();
        const dialog = page.getByRole("dialog", { name: "Import from Instagram" });
        await expect(dialog).toBeVisible();
        return dialog;
    };
    const importBody = async (request) => JSON.parse((await mutations(request)).find((r) => r.path === "/transfers/remote/instagram").body);

    test("a carousel goes to the open Home folder", async ({ page, request }) => {
        const dialog = await openDialog(page);
        await expect(dialog.getByRole("button", { name: /^Import/ })).toBeDisabled();
        await dialog.getByLabel("Instagram link").fill("https://www.instagram.com/p/ABCdef12345/?igsh=x");
        await expect(dialog.getByLabel("Post preview")).toContainText("@nasa");
        await expect(dialog.getByLabel("Post preview")).toContainText("Carousel · 2 items");
        await dialog.getByRole("button", { name: "Import 2 items" }).click();
        await expect(page.getByText("Importing 2 items from @nasa.")).toBeVisible();
        expect(await importBody(request)).toEqual({ url: "https://www.instagram.com/p/ABCdef12345/?igsh=x", destination: { kind: "home", path: "/Home" } });
    });

    test("a Google Drive folder can be picked", async ({ page, request }) => {
        const dialog = await openDialog(page);
        await dialog.getByLabel("Instagram link").fill("https://www.instagram.com/reel/ABCdef12345/");
        await dialog.getByRole("radio", { name: "Google Drive" }).click();
        await dialog.getByRole("button", { name: /Folder: My Drive \/ My Drive/ }).click();
        await page.getByRole("button", { name: "Open Instagram saves" }).click();
        await page.getByRole("button", { name: "Save here" }).click();
        await expect(dialog.getByRole("button", { name: /Folder: My Drive \/ Instagram saves/ })).toBeVisible();
        await dialog.getByRole("button", { name: "Import 2 items" }).click();
        await expect.poll(async () => (await mutations(request)).some((r) => r.path === "/transfers/remote/instagram")).toBe(true);
        expect((await importBody(request)).destination).toEqual({ kind: "gdrive", account_id: "acc1", folder_id: "fold9", folder_name: "Instagram saves" });
    });

    test("the vault must be unlocked; a missing post shows why", async ({ page }) => {
        const dialog = await openDialog(page);
        await dialog.getByRole("radio", { name: "Private Vault" }).click();
        await expect(dialog.getByText("Your vault is locked.")).toBeVisible();
        await dialog.getByRole("button", { name: "Unlock" }).click();
        await expect(page.getByRole("dialog").filter({ hasText: /PIN/i }).first()).toBeVisible();
        await page.keyboard.press("Escape");
        await dialog.getByLabel("Instagram link").fill("https://www.instagram.com/p/MISSING123/");
        await expect(dialog.getByRole("alert")).toHaveText("This post is private or was removed.");
        await expect(dialog.getByRole("button", { name: /^Import/ })).toBeDisabled();
    });

    test("the owner connects Instagram with the browser's sign-in", async ({ page, request }) => {
        await page.goto("/settings?tab=integrations");
        await expect(page.getByRole("heading", { name: "Instagram" })).toBeVisible();
        await page.getByRole("button", { name: "Connect" }).last().click();
        await expect(page.getByLabel("Instagram username")).toBeVisible();
        await page.getByRole("button", { name: "Use my browser's sign-in" }).click();
        await page.getByLabel("sessionid").fill("1234567%3AAbCd12%3A9%3AAYx");
        await page.getByRole("button", { name: "Connect", exact: true }).last().click();
        await expect(page.getByText("Instagram connected as @spare.account")).toBeVisible();
        expect((await mutations(request)).find((r) => r.path === "/transfers/remote/instagram/session/browser").body).toBe('{"sessionid":"1234567%3AAbCd12%3A9%3AAYx"}');
    });
});

test.describe("sign-in and passwords", () => {
    test("login trims the username or email; there is no Google sign-in", async ({ page, request }) => {
        await page.goto("/login");
        await expect(page.getByText("Forgot password?")).toBeVisible();
        await expect(page.getByText("Or continue with")).toHaveCount(0);
        // The website is the server; only the desktop app picks one
        await expect(page.getByText("Configure Backend URL")).toHaveCount(0);
        await page.getByLabel("Username or email").fill("yashsaxena15 ");
        await page.getByLabel("Password", { exact: true }).fill("right");
        await page.getByRole("button", { name: "Sign In" }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/auth/login")?.body).toBe('{"username":"yashsaxena15","password":"right"}');
    });

    test("forgot password: code by email, then a new password", async ({ page, request }) => {
        await page.goto("/login");
        await page.getByText("Forgot password?").click();
        const dialog = page.getByRole("dialog");
        await dialog.getByLabel("Username").fill("yashsaxena15");
        await dialog.getByRole("button", { name: "Send code" }).click();
        await expect(dialog.getByText(/sent a 6-digit code/)).toBeVisible();
        await dialog.getByLabel("Code from the email").fill("123456");
        await dialog.getByLabel("New password", { exact: true }).fill("brandnew1");
        await dialog.getByLabel("Repeat new password").fill("brandnew1");
        await dialog.getByRole("button", { name: "Set new password" }).click();
        await expect(page.getByText("Password changed. Sign in with your new password.")).toBeVisible();
        const reset = (await mutations(request)).find((r) => r.path === "/auth/forgot-password/reset");
        expect(JSON.parse(reset.body)).toEqual({ username: "yashsaxena15", code: "123456", new_password: "brandnew1" });
    });

    test("your devices: this one is marked, others can be signed out", async ({ page, request }) => {
        await page.goto("/settings?tab=account");
        const list = page.getByRole("list", { name: "Signed-in devices" });
        await expect(list.getByRole("listitem").filter({ hasText: "Chrome on Linux" }).getByText("This device")).toBeVisible();
        await expect(list.getByRole("button", { name: "Sign out Chrome on Linux" })).toHaveCount(0);
        await list.getByRole("button", { name: "Sign out Android app" }).click();
        await page.getByRole("alertdialog").getByRole("button", { name: "Sign out" }).click();
        await expect(list.getByText("Android app")).toHaveCount(0);
        expect((await mutations(request)).some((r) => r.method === "DELETE" && r.path === "/auth/devices/d2")).toBe(true);
        // Only one other left: no "all others" button needed
        await expect(page.getByRole("button", { name: "Sign out all others" })).toHaveCount(0);
    });

    test("sign out all other devices", async ({ page, request }) => {
        await page.goto("/settings?tab=account");
        await page.getByRole("button", { name: "Sign out all others" }).click();
        await expect(page.getByRole("alertdialog").getByText("Sign out 2 other devices?")).toBeVisible();
        await page.getByRole("alertdialog").getByRole("button", { name: "Sign out" }).click();
        await expect(page.getByText("You're only signed in here.")).toBeVisible();
        expect((await mutations(request)).some((r) => r.path === "/auth/devices/sign-out-others")).toBe(true);
    });

    test("owner sets a new password without the old one", async ({ page, request }) => {
        await page.goto("/settings?tab=users");
        await page.getByRole("button", { name: "Actions for family" }).click();
        await page.getByRole("menuitem", { name: "Set a new password" }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog.getByLabel("Current password")).toHaveCount(0);
        await dialog.getByLabel("New password", { exact: true }).fill("fresh123");
        await dialog.getByRole("button", { name: "Set password" }).click();
        await expect.poll(async () => (await mutations(request)).find((r) => r.path === "/user/u2/password")?.body).toBe('{"current_password":"","new_password":"fresh123"}');
    });
});

test.describe("file explorer", () => {
    test("selection bar, details pane and Move to…", async ({ page, request }) => {
        await page.goto("/");
        await page.getByRole("button", { name: "Select Q3-report.pdf" }).click();
        const bar = page.getByRole("toolbar", { name: "1 selected" });
        await expect(bar).toContainText("1 selected");
        await page.keyboard.press("i");
        await expect(page.getByRole("complementary", { name: "Details" })).toContainText("Q3-report.pdf");
        await page.keyboard.press("i");
        await bar.getByRole("button", { name: /Move to/ }).click();
        await page.getByRole("button", { name: "Open Movies" }).click();
        await page.getByRole("button", { name: /^(Move here|Select)/ }).last().click();
        await expect.poll(async () => (await mutations(request)).some((r) => r.path === "/files/move" && r.body.includes('"target_path":"/Home/Movies"'))).toBe(true);
    });

    test("a folder with 1,500 files shows them all when the page size is All", async ({ page }) => {
        await page.goto("/");
        await row(page, "Documents").dblclick();
        await expect(row(page, "scan-0001.pdf")).toBeVisible();
        await page.getByRole("combobox").last().click();
        await page.getByRole("option", { name: "All" }).click();
        // Only the visible part of the list is in the page, yet the last file can be reached
        const rendered = await page.getByRole("row", { name: /^scan-/ }).count();
        expect(rendered).toBeLessThan(400);
        await page.getByRole("grid").first().focus();
        await page.keyboard.press("End");
        await expect(row(page, "scan-1500.pdf")).toBeVisible();
    });
});

test.describe("item actions", () => {
    const sent = async (request, path) => (await mutations(request)).filter((r) => r.path === path);

    test("star, rename and move to trash", async ({ page, request }) => {
        await page.goto("/");
        await page.getByRole("button", { name: "Star Q3-report.pdf" }).click();
        await expect.poll(async () => (await sent(request, "/files/star")).length).toBe(1);

        // The list redraws after the star (and when offline marks load): open the menu again if a click lands mid-redraw
        await expect(async () => {
            await page.getByRole("button", { name: "More actions for project-src.zip" }).first().click();
            await expect(page.getByRole("menuitem", { name: /Rename/ })).toBeVisible({ timeout: 2000 });
        }).toPass({ timeout: 15000 });
        await page.getByRole("menuitem", { name: /Rename/ }).click();
        const input = page.locator("input:focus");
        await input.fill("project-src-2.zip");
        await input.press("Enter");
        await expect.poll(async () => (await mutations(request)).some((r) => /rename/.test(r.path) && r.body.includes("project-src-2.zip"))).toBe(true);

        await page.getByRole("button", { name: "Select team-offsite.jpg" }).click();
        await page.getByRole("toolbar", { name: /selected$/ }).getByRole("button", { name: /Delete/ }).click();
        const confirm = page.getByRole("alertdialog");
        if (await confirm.isVisible().catch(() => false))
            await confirm.getByRole("button", { name: /Delete|Move to Trash|Trash/ }).last().click();
        await expect.poll(async () => (await sent(request, "/files/trash")).some((r) => r.body.includes('"f8"'))).toBe(true);
    });

    test("new folder from the New menu", async ({ page, request }) => {
        await page.goto("/");
        await page.getByRole("button", { name: "New", exact: true }).first().click();
        await page.getByRole("menuitem", { name: /New folder/ }).click();
        const dialog = page.getByRole("dialog");
        await dialog.getByRole("textbox").fill("Taxes 2026");
        await dialog.getByRole("button", { name: /Create/ }).click();
        await expect.poll(async () => (await mutations(request)).some((r) => r.path.startsWith("/folders/create") && r.body.includes("Taxes 2026"))).toBe(true);
    });

    test("upload a file from the New menu", async ({ page, request }) => {
        await page.goto("/");
        await row(page, "Movies").dblclick();
        await expect(row(page, "Arrival.2016.1080p.mkv")).toBeVisible();
        const chooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "New", exact: true }).first().click();
        await page.getByRole("menuitem", { name: /Upload files/ }).click();
        await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
        await expect.poll(async () => (await mutations(request)).some((r) => r.path.startsWith("/files/upload") && r.body.includes("notes.txt") && r.body.includes("/Home/Movies"))).toBe(true);
        // 5 bytes in 2-byte chunks, sent together as raw bodies; chunk 1 is told to wait (429) once
        await expect.poll(async () => (await mutations(request)).some((r) => r.path === "/files/upload/complete")).toBe(true);
        const puts = (await mutations(request)).filter((r) => r.method === "PUT" && r.path.startsWith("/files/upload/chunk/up1/"));
        const indexes = puts.map((r) => Number(r.path.split("/").pop()));
        expect([...new Set(indexes)].sort()).toEqual([0, 1, 2]);
        expect(indexes.filter((i) => i === 1)).toHaveLength(2); // asked to wait, then sent again
        expect(puts.find((r) => r.path.endsWith("/0")).body).toBe("he"); // the raw bytes, no form wrapping
    });

    test("an upload continues after a page reload", async ({ page, request }, testInfo) => {
        // The same file picked again (same name, size and modification time) after a reload
        const filePath = testInfo.outputPath("notes.txt");
        fs.writeFileSync(filePath, "hello");
        fs.utimesSync(filePath, 1_700_000_000, 1_700_000_000);
        // What the page remembered before the reload: this file belongs to session up-old
        await page.addInitScript(() => {
            localStorage.setItem("telestore.uploadResume", JSON.stringify({ "/Home/Movies|notes.txt|5|1700000000000": "up-old" }));
        });
        await page.goto("/");
        await row(page, "Movies").dblclick();
        await expect(row(page, "Arrival.2016.1080p.mkv")).toBeVisible();
        const chooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "New", exact: true }).first().click();
        await page.getByRole("menuitem", { name: /Upload files/ }).click();
        await (await chooser).setFiles(filePath);
        await expect.poll(async () => (await mutations(request)).some((r) => r.path === "/files/upload/complete")).toBe(true);
        const sent = (await mutations(request)).filter((r) => r.method === "PUT").map((r) => r.path);
        expect(sent.every((p) => p.startsWith("/files/upload/chunk/up-old/"))).toBe(true);
        expect([...new Set(sent.map((p) => Number(p.split("/").pop())))].sort()).toEqual([1, 2]); // chunk 0 was already there
    });

    test("copy in one folder, paste in another", async ({ page, request }) => {
        await page.goto("/");
        await page.getByRole("button", { name: "Select Q3-report.pdf" }).click();
        await page.getByRole("toolbar", { name: "1 selected" }).getByRole("button", { name: /^Copy/ }).click();
        await row(page, "Movies").dblclick();
        await expect(row(page, "Arrival.2016.1080p.mkv")).toBeVisible();
        // Right-click empty space below the files
        await page.mouse.click(900, 600, { button: "right" });
        await page.getByRole("menuitem", { name: /Paste/ }).click();
        await expect.poll(async () => (await mutations(request)).some((r) => /copy|paste/.test(r.path) && r.body.includes("/Home/Movies"))).toBe(true);
    });
});

test.describe("player", () => {
    test("video starts on its own and stays paused when audio takes over", async ({ page }) => {
        await page.goto("/");
        await row(page, "Movies").dblclick();
        await row(page, "Arrival.2016.1080p.mkv").dblclick();
        const video = page.locator("video");
        await expect.poll(() => video.evaluate((v) => !v.paused && v.currentTime > 0)).toBe(true);
        await page.evaluate(() => window.dispatchEvent(new Event("telestore:pause-video")));
        await video.evaluate((v) => v.dispatchEvent(new Event("canplay")));
        await page.waitForTimeout(600);
        expect(await video.evaluate((v) => v.paused)).toBe(true);
        // The folder's other video is next in the playlist
        await page.getByRole("button", { name: "Next video" }).click();
        await expect(page.getByText("Blade.Runner.2049.mkv").first()).toBeVisible();
    });
});

test.describe("player panels", () => {
    test("a long audio queue scrolls and opens at the playing song", async ({ page }) => {
        await page.goto("/");
        await row(page, "Music").dblclick();
        await row(page, "Song 14.mp3").dblclick();
        await page.getByRole("button", { name: "Queue" }).click();
        const list = page.getByLabel("Queue list");
        const playing = list.locator('[aria-current="true"]');
        await expect(playing).toContainText("Song 14");
        await expect(playing).toBeInViewport();
        // Every song can be reached
        await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await expect(list.getByRole("button", { name: /Song 20/ })).toBeInViewport();
        await list.getByRole("button", { name: /Song 20/ }).click();
        await expect(page.getByText(/track 20 of 20/)).toBeVisible();
    });

    test("settings, details, playlist and minimize to the dock", async ({ page }) => {
        await page.goto("/");
        await row(page, "Movies").dblclick();
        await row(page, "Arrival.2016.1080p.mkv").dblclick();
        const video = page.locator("video");
        await expect.poll(() => video.evaluate((v) => !v.paused)).toBe(true);
        // Settings: change speed
        await page.getByRole("button", { name: "Settings" }).click();
        const speed = page.getByRole("region", { name: "Playback speed" }).or(page.locator('section[aria-label="Playback speed"]'));
        await speed.getByRole("button", { name: /1\.5/ }).click();
        await expect.poll(() => video.evaluate((v) => v.playbackRate)).toBe(1.5);
        await page.keyboard.press("Escape");
        // File details
        await page.getByRole("button", { name: "File details" }).click();
        await expect(page.getByText("Media Details")).toBeVisible();
        await page.getByRole("button", { name: "Close details" }).click();
        await expect(page.getByText("Media Details")).toHaveCount(0);
        // Playlist lists the folder's videos
        await page.getByRole("button", { name: "Playlist", exact: true }).first().click();
        await expect(page.getByText("Blade.Runner.2049.mkv").first()).toBeVisible();
        await page.keyboard.press("Escape");
        // Minimize: the same video keeps playing in the dock, without a pause or a reload
        const before = await video.evaluate((v) => {
            v.dataset.e2e = "same-element";
            window.__pauses = 0;
            window.__loads = 0;
            v.addEventListener("pause", () => { window.__pauses++; });
            v.addEventListener("loadstart", () => { window.__loads++; });
            return v.currentTime;
        });
        await page.getByRole("button", { name: "Minimize to dock" }).click();
        await expect(page.getByRole("button", { name: "Open video in theater mode" }).first()).toBeVisible();
        await expect.poll(() => page.locator("video").evaluate((v) => v.currentTime)).toBeGreaterThan(before);
        await expect(page.locator('video[data-e2e="same-element"]')).toHaveCount(1);
        expect((await page.locator("video").boundingBox()).width).toBeLessThan(100); // shown in the dock thumbnail
        // …and back to theater mode
        await page.getByRole("button", { name: "Open video in theater mode" }).first().click();
        await expect(page.getByRole("button", { name: "Minimize to dock" })).toBeVisible();
        await page.waitForTimeout(500);
        await expect(page.locator('video[data-e2e="same-element"]')).toHaveCount(1);
        expect(await page.evaluate(() => [window.__pauses, window.__loads])).toEqual([0, 0]);
        expect(await page.locator("video").evaluate((v) => v.paused)).toBe(false);
        expect((await page.locator("video").boundingBox()).width).toBeGreaterThan(800); // fills the theater again
    });
});

test.describe("security messages", () => {
    test("a locked-out vault shows the wait time", async ({ page }) => {
        await page.goto("/");
        await page.getByRole("complementary").first().getByRole("button", { name: "Private Vault" }).click();
        for (const d of ["1", "2", "3", "4"])
            await page.getByRole("button", { name: d, exact: true }).click();
        await expect(page.getByText(/Try again in 1 minute/)).toBeVisible();
    });
});

test.describe("storage", () => {
    test("totals, usage table and largest files", async ({ page }) => {
        await page.goto("/storage");
        await expect(page.getByText("1843")).toBeVisible();
        await expect(page.getByRole("cell", { name: "Videos" })).toBeVisible();
        await expect(page.getByText("Dune.Part.Two.2024.2160p.HDR.mkv")).toBeVisible();
        await expect(page.getByLabel("Storage space")).toHaveText(/^of 100 TB · 99\.\d+ TB free$/);
    });
});

test.describe("phone @phone", () => {
    test("a tap shows the video controls and they stay a few seconds", async ({ page }) => {
        await page.goto("/");
        await row(page, "Movies").click();
        await row(page, "Arrival.2016.1080p.mkv").click();
        const video = page.locator("video");
        await expect.poll(() => video.evaluate((v) => v.currentTime)).toBeGreaterThan(0.2);
        const topBar = page.getByRole("button", { name: "Back / Close" }).locator("xpath=ancestor::div[contains(@class,'top-0')][1]");
        // Playing: the controls fade out by themselves
        await expect(topBar).toHaveClass(/opacity-0/, { timeout: 8000 });
        // One tap on the video brings them back, and they are still there 2 seconds later
        const box = await video.boundingBox();
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        await expect(topBar).toHaveClass(/opacity-100/);
        await page.waitForTimeout(2000);
        await expect(topBar).toHaveClass(/opacity-100/);
        // A second tap hides them right away
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        await expect(topBar).toHaveClass(/opacity-0/, { timeout: 1500 });
    });

    test("the controls row fits a phone and fullscreen turns the video sideways", async ({ page }) => {
        await page.addInitScript(() => {
            window.__locks = [];
            if (screen.orientation)
                screen.orientation.lock = (o) => { window.__locks.push(o); return Promise.resolve(); };
        });
        await page.goto("/");
        await row(page, "Movies").click();
        await row(page, "Arrival.2016.1080p.mkv").click();
        const video = page.locator("video");
        await expect.poll(() => video.evaluate((v) => v.currentTime)).toBeGreaterThan(0.2);
        // The controls show when playback starts. No 10-second buttons on a phone (double-tap the sides instead); fullscreen fits on screen
        await expect(page.getByRole("button", { name: "Rewind 10 seconds" })).toBeHidden();
        await expect(page.getByRole("button", { name: "Forward 10 seconds" })).toBeHidden();
        const fullscreen = page.getByRole("button", { name: "Fullscreen" });
        await expect(fullscreen).toBeInViewport({ ratio: 1 });
        await fullscreen.click();
        await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
        await expect.poll(() => page.evaluate(() => window.__locks)).toEqual(["landscape"]);
    });

    test("bottom tabs and settings sub-menu fit the screen", async ({ page }) => {
        await page.goto("/");
        await expect(row(page, "Movies")).toBeVisible();
        await page.getByRole("button", { name: "Transfers" }).last().click();
        await expect(page).toHaveURL(/\/transfers$/);
        await page.goto("/settings?tab=vault");
        await expect(page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Vault" })).toBeInViewport();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow).toBeLessThanOrEqual(0);
    });
});

test.describe("photos", () => {
    test("Collections opens an album, Favourites and the Archive", async ({ page }) => {
        await page.goto("/photos");
        await page.getByRole("button", { name: "Account and Photos settings" }).click();
        await expect(page.getByText("Backup runs in the TeleStore Android app")).toBeVisible();
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Collections" }).click();
        // The albums are behind the Albums card: yours, then the phone folders photos came from
        await page.getByRole("button", { name: "Albums" }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Albums" })).toBeVisible();
        await expect(page.getByRole("heading", { name: "From your phone" })).toBeVisible();
        await page.getByRole("button", { name: /^Wardrobe/ }).click();
        await expect(page.getByText("Nothing in Wardrobe yet")).toBeVisible();
        await page.getByRole("button", { name: "Show all photos" }).click();
        await page.getByRole("button", { name: "Collections" }).click();
        await page.getByRole("button", { name: "Albums" }).click();
        await page.getByRole("button", { name: /^Camera/ }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Camera" })).toBeVisible();
        await expect(page.getByTestId("photo-tile")).toHaveCount(3);
        await page.getByRole("button", { name: "Back to Photos" }).click();
        await page.getByRole("button", { name: "Collections" }).click();
        await page.getByRole("button", { name: "Favourites" }).click();
        await expect(page.getByText("No favourites yet")).toBeVisible();
    });

    test("albums are lists of photos: adding keeps it in Photos, removing keeps it too", async ({ page, request }) => {
        await page.goto("/photos");
        await expect(page.getByTestId("photo-tile")).toHaveCount(3);
        // Into Wardrobe from the selection sheet: one request, nothing moved
        await page.getByRole("button", { name: "Select IMG_0001.jpg" }).click();
        await page.getByRole("toolbar", { name: "1 selected" }).getByRole("button", { name: "Add to Wardrobe" }).click();
        await expect(page.getByText("Added to Wardrobe: 1 item")).toBeVisible();
        const sent = await mutations(request);
        expect(sent.some((r) => r.path === "/photos/albums/alb2/add" && r.body.includes("ph3"))).toBe(true);
        expect(sent.some((r) => r.path === "/files/move")).toBe(false);
        await expect(page.getByTestId("photo-tile")).toHaveCount(3);
        // In the album: Remove from album; it's still in Photos
        await page.getByRole("button", { name: "Collections" }).click();
        await page.getByRole("button", { name: "Albums" }).click();
        await page.getByRole("button", { name: /^Wardrobe/ }).click();
        await expect(page.getByTestId("photo-tile")).toHaveCount(1);
        await page.getByRole("button", { name: "Select IMG_0001.jpg" }).click();
        await page.getByRole("toolbar", { name: "1 selected" }).getByRole("button", { name: "Remove from album" }).click();
        await expect(page.getByText("Nothing in Wardrobe yet")).toBeVisible();
        // Rename, then delete the album (its photos stay)
        await page.getByRole("button", { name: "More for Wardrobe" }).click();
        await page.getByRole("menuitem", { name: "Rename album" }).click();
        await page.getByRole("textbox", { name: "Album name" }).fill("Clothes");
        await page.getByRole("button", { name: "Rename" }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Clothes" })).toBeVisible();
        await page.getByRole("button", { name: "More for Clothes" }).click();
        await page.getByRole("menuitem", { name: "Delete album" }).click();
        await page.getByRole("button", { name: "Delete album" }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Albums" })).toBeVisible();
        await expect(page.getByRole("button", { name: /^Clothes/ })).toHaveCount(0);
        await page.getByRole("button", { name: "Back to Collections" }).click();
        await page.getByRole("button", { name: "Back to Photos" }).click();
        await expect(page.getByTestId("photo-tile")).toHaveCount(3);
    });

    for (const tag of ["", "@phone "]) {
        test(`${tag}the header buttons sit side by side without overlapping`, async ({ page }) => {
            await page.goto("/photos");
            await expect(page.getByRole("heading", { level: 1, name: "Photos" })).toBeVisible();
            const photos = page.locator(".gphotos").first();
            const names = ["Collections", "Create", /^Notifications/, "Account and Photos settings"];
            const boxes = [];
            for (const name of names) boxes.push(await photos.getByRole("button", { name }).first().boundingBox());
            const width = page.viewportSize().width;
            for (let i = 0; i < boxes.length; i++) {
                expect(boxes[i].width).toBeLessThanOrEqual(48);
                expect(boxes[i].x + boxes[i].width).toBeLessThanOrEqual(width);
                if (i) expect(boxes[i].x).toBeGreaterThanOrEqual(boxes[i - 1].x + boxes[i - 1].width - 0.5);
            }
            await expect(photos.getByText("Notifications", { exact: true })).toHaveCount(0);
            await photos.getByRole("button", { name: /^Notifications/ }).click();
            const list = await page.getByRole("dialog").boundingBox();
            expect(list.x + list.width).toBeLessThanOrEqual(width);
            expect(list.y).toBeGreaterThan(boxes[2].y);
        });
    }

    test("Places: a card in Collections opens the map, with the photos in view in the sheet", async ({ page }) => {
        await page.goto("/photos");
        await page.getByRole("button", { name: "Collections" }).click();
        const photos = page.locator(".gphotos");
        await expect(photos.getByRole("button", { name: "Places", exact: true })).toBeVisible();
        await expect(photos.getByText("2 items")).toBeVisible();
        await photos.getByRole("button", { name: "Places", exact: true }).click();
        const sheet = page.getByRole("region", { name: "Photos in this area" });
        await expect(sheet.getByText("2 photos")).toBeVisible();
        await expect(page.getByRole("button", { name: "Show my location" })).toBeVisible();
        await page.getByRole("button", { name: "Map options" }).click();
        await expect(page.getByRole("menuitem", { name: "Satellite" })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Map" })).toBeVisible();
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Back to Collections" }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Collections" })).toBeVisible();
    });

    test("Collections is laid out like Google Photos: Favourites, Trash, Albums, then the list", async ({ page }) => {
        await page.goto("/photos");
        await page.getByRole("button", { name: "Collections" }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Collections" })).toBeVisible();
        const photos = page.locator(".gphotos");
        for (const name of ["Favourites", "Trash", "Albums", "Videos", "Recently added", "Archive", "Locked"]) {
            await expect(photos.getByRole("button", { name, exact: true })).toBeVisible();
        }
        // Not on the website: things only the phone has, or that Photos here doesn't make
        for (const name of ["Screenshots", "People", "On this device"]) await expect(photos.getByRole("button", { name })).toHaveCount(0);
        // Favourites and Trash side by side, above the Albums card
        const fav = await photos.getByRole("button", { name: "Favourites" }).boundingBox();
        const trash = await photos.getByRole("button", { name: "Trash", exact: true }).boundingBox();
        const albums = await photos.getByRole("button", { name: "Albums" }).boundingBox();
        expect(Math.abs(fav.y - trash.y)).toBeLessThan(2);
        expect(trash.x).toBeGreaterThan(fav.x + fav.width - 1);
        expect(albums.y).toBeGreaterThan(fav.y + fav.height);
        // Videos: only the timeline's videos
        await photos.getByRole("button", { name: "Videos" }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Videos" })).toBeVisible();
        await expect(page.getByTestId("photo-tile")).toHaveCount(1);
        await expect(page.getByRole("button", { name: "Select VID_0002.mp4" })).toBeAttached();
        // Recently added: every photo and video, by when they were added (no day headings)
        await page.getByRole("button", { name: "Collections" }).click();
        await photos.getByRole("button", { name: "Recently added" }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Recently added" })).toBeVisible();
        await expect(page.getByTestId("photo-tile")).toHaveCount(3);
        await expect(page.getByRole("heading", { level: 2, name: "Today" })).toHaveCount(0);
    });

    test("the Locked folder: set up a PIN, lock, unlock, and reset a forgotten PIN", async ({ page, request }) => {
        await page.goto("/photos");
        await page.getByRole("button", { name: "Collections" }).click();
        await page.locator(".gphotos").getByRole("button", { name: "Locked", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Set up your Locked folder" })).toBeVisible();
        for (const d of "1234") await page.getByRole("button", { name: d, exact: true }).click();
        await expect(page.getByRole("heading", { name: "Confirm your PIN" })).toBeVisible();
        // A different PIN the second time: start again
        for (const d of "1111") await page.getByRole("button", { name: d, exact: true }).click();
        await expect(page.getByRole("alert")).toContainText("didn't match");
        await expect(page.getByRole("heading", { name: "Set up your Locked folder" })).toBeVisible();
        await page.keyboard.type("1234");
        await page.keyboard.type("1234");
        await expect(page.getByRole("heading", { level: 1, name: "Locked folder" })).toBeVisible();
        await expect(page.getByText("Nothing in your Locked folder")).toBeVisible();
        const setup = (await mutations(request)).filter((r) => r.path === "/photos/locked/setup").map((r) => JSON.parse(r.body));
        expect(setup).toEqual([{ pin: "1234" }]);
        // Lock: back to Collections; opening it again asks for the PIN
        await page.getByRole("button", { name: "Lock", exact: true }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Collections" })).toBeVisible();
        await page.locator(".gphotos").getByRole("button", { name: "Locked", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Locked folder" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Forgot PIN?" })).toBeVisible();
        await page.keyboard.type("9999");
        await expect(page.getByRole("alert")).toContainText("Wrong PIN.");
        await page.keyboard.type("1234");
        await expect(page.getByRole("heading", { level: 1, name: "Locked folder" })).toBeVisible();
        // Forgot PIN?: a code to the vault's recovery email, then a new PIN twice (it unlocks too)
        await page.getByRole("button", { name: "Lock", exact: true }).click();
        await page.locator(".gphotos").getByRole("button", { name: "Locked", exact: true }).click();
        await page.getByRole("button", { name: "Forgot PIN?" }).click();
        await expect(page.getByText("We emailed a 6-digit code to ow***er@example.com.")).toBeVisible();
        await page.getByRole("textbox", { name: "Code from the email" }).fill("123456");
        await page.getByRole("button", { name: "Next" }).click();
        await expect(page.getByRole("heading", { name: "Choose a new PIN" })).toBeVisible();
        await page.keyboard.type("5678");
        await page.keyboard.type("5678");
        await expect(page.getByRole("heading", { level: 1, name: "Locked folder" })).toBeVisible();
        const reset = (await mutations(request)).filter((r) => r.path === "/photos/locked/forgot-pin/reset").map((r) => JSON.parse(r.body));
        expect(reset).toEqual([{ otp_code: "123456", new_pin: "5678" }]);
    });

    test("Move to Locked folder from the viewer, then out again from a selection", async ({ page, request }) => {
        await page.goto("/photos");
        await expect(page.getByTestId("photo-tile")).toHaveCount(3);
        await page.getByTestId("photo-tile").nth(2).click();
        const viewer = page.getByRole("dialog", { name: "IMG_0001.jpg" });
        await viewer.getByRole("button", { name: "More" }).click();
        await page.getByRole("menuitem", { name: "Move to Locked folder" }).click();
        // No PIN yet: set it up first, then it moves
        await expect(page.getByRole("heading", { name: "Set up your Locked folder" })).toBeVisible();
        await page.keyboard.type("1234");
        await page.keyboard.type("1234");
        await expect(page.getByText("Moved to Locked folder")).toBeVisible();
        await expect(viewer).toHaveCount(0);
        await expect(page.getByRole("dialog", { name: "IMG_0003.HEIC" }).or(page.getByRole("dialog", { name: "VID_0002.mp4" }))).toBeVisible();
        const moved = (await mutations(request)).filter((r) => r.path === "/photos/locked/move").map((r) => JSON.parse(r.body));
        expect(moved).toEqual([{ file_ids: ["ph3"], locked: true }]);
        await page.keyboard.press("Escape");
        // It left the timeline…
        await expect(page.getByTestId("photo-tile")).toHaveCount(2);
        // …and is in the Locked folder (still unlocked from the set-up), with fewer actions
        await page.getByRole("button", { name: "Collections" }).click();
        await page.locator(".gphotos").getByRole("button", { name: "Locked", exact: true }).click();
        await expect(page.getByTestId("photo-tile")).toHaveCount(1);
        await page.getByRole("button", { name: "Select IMG_0001.jpg" }).click();
        const sheet = page.getByRole("toolbar", { name: "1 selected" });
        await expect(sheet.getByRole("button", { name: "Favourite" })).toHaveCount(0);
        await sheet.getByRole("button", { name: "Move out of Locked folder" }).click();
        await expect(page.getByText("Moved out of Locked folder: 1 item")).toBeVisible();
        await expect(page.getByText("Nothing in your Locked folder")).toBeVisible();
    });

    test("Move to Locked folder from a selection asks for nothing once a PIN is set", async ({ page, request }) => {
        await request.post("/photos/locked/setup", { data: { pin: "1234" } });
        await request.post("/photos/locked/lock");
        await page.goto("/photos");
        await page.getByRole("button", { name: "Select IMG_0003.HEIC" }).click();
        await page.getByRole("toolbar", { name: "1 selected" }).getByRole("button", { name: "Move to Locked folder" }).click();
        await expect(page.getByText("Moved to Locked folder")).toBeVisible();
        await expect(page.getByTestId("photo-tile")).toHaveCount(2);
        await expect(page.getByRole("heading", { name: "Set up your Locked folder" })).toHaveCount(0);
    });

    test("Photos view switches the layout and remembers it", async ({ page }) => {
        await page.goto("/photos");
        await page.getByRole("button", { name: "Account and Photos settings" }).click();
        await page.getByRole("menuitem", { name: "Photos view" }).click();
        await page.getByRole("radio", { name: "Month" }).click();
        await page.keyboard.press("Escape");
        // Month view: month titles, no day headings
        await expect(page.getByRole("heading", { level: 2, name: "Today" })).toHaveCount(0);
        await expect(page.getByTestId("photo-tile")).toHaveCount(3);
        await page.reload();
        await expect(page.getByRole("heading", { level: 2, name: "Today" })).toHaveCount(0);
    });

    test("shows only the phone backup, by day, with previews for files without a thumbnail", async ({ page, request }) => {
        await page.goto("/");
        await page.getByRole("complementary").first().getByRole("button", { name: "Photos" }).click();
        await expect(page).toHaveURL(/\/photos$/);
        await expect(page.getByRole("heading", { level: 1, name: "Photos" })).toBeVisible();
        await expect(page.getByRole("heading", { level: 2, name: "Today" })).toBeVisible();
        await expect(page.getByRole("heading", { level: 2, name: "Fri, Jan 3, 2025" })).toBeVisible();
        await expect(page.getByTestId("photo-tile")).toHaveCount(3);
        await expect(page.getByTestId("photo-tile").locator("img")).toHaveCount(3);
        const asked = (await mutations(request)).map((r) => r.path);
        // HEIC and the video have no Telegram thumbnail: the server makes previews
        expect(asked).toEqual(expect.arrayContaining(["/files/preview/ph1", "/files/preview/ph2", "/files/thumbnail/THUMB1"]));
        expect(asked).not.toContain("/files/preview/ph3");
    });

    test("select, favourite, and Escape ends the selection", async ({ page, request }) => {
        await page.goto("/photos");
        await page.getByRole("button", { name: "Select IMG_0003.HEIC" }).click();
        await expect(page.getByRole("button", { name: "Cancel selection of 1" })).toBeVisible();
        await page.getByTestId("photo-tile").nth(1).click(); // while selecting, a click selects
        await expect(page.getByRole("button", { name: "Cancel selection of 2" })).toBeVisible();
        await page.getByRole("toolbar", { name: "2 selected" }).getByRole("button", { name: "Favourite" }).click();
        await expect(page.getByText("Added to Favourites: 2 items")).toBeVisible();
        // Photos' own Favourites, in one request (Files' Starred is untouched)
        const sent = await mutations(request);
        expect(sent.filter((r) => r.path === "/files/star")).toEqual([]);
        const batch = sent.filter((r) => r.path === "/files/photos/batch").map((r) => JSON.parse(r.body));
        expect(batch).toHaveLength(1);
        expect(batch[0].file_ids.sort()).toEqual(["ph1", "ph2"]);
        expect(batch[0].favorite).toBe(true);
        // …and they show in Favourites, as photos
        await page.getByRole("button", { name: "Collections" }).click();
        await page.getByRole("button", { name: "Favourites" }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Favourites" })).toBeVisible();
        await expect(page.getByTestId("photo-tile")).toHaveCount(2);
        await page.getByRole("button", { name: "Back to Photos" }).click();
        await page.getByRole("button", { name: "Select Today" }).click();
        await expect(page.getByRole("toolbar", { name: /selected$/ })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByRole("heading", { level: 1, name: "Photos" })).toBeVisible();
    });

    test("Trash in Photos is its own: restore, or delete forever from Photos", async ({ page, request }) => {
        await page.goto("/photos");
        await page.getByRole("button", { name: "Select IMG_0003.HEIC" }).click();
        await page.getByRole("toolbar", { name: "1 selected" }).getByRole("button", { name: "Trash" }).click();
        await expect(page.getByText("Moved to Trash: 1 item")).toBeVisible();
        await expect(page.getByTestId("photo-tile")).toHaveCount(2);
        // Photos' Trash, not Files' (the file stays in Files)
        const sent = await mutations(request);
        expect(sent.filter((r) => r.path === "/files/trash")).toEqual([]);
        // Collections › Trash shows it as a photo, with how long it stays
        await page.getByRole("button", { name: "Collections" }).click();
        await page.locator(".gphotos").getByRole("button", { name: "Trash", exact: true }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Trash" })).toBeVisible();
        await expect(page.getByText("Items in Trash leave Photos after 30 days. Their files stay in Files.")).toBeVisible();
        await expect(page.getByTestId("photo-tile")).toHaveCount(1);
        await page.getByRole("button", { name: "Select IMG_0003.HEIC" }).click();
        await page.getByRole("toolbar", { name: "1 selected" }).getByRole("button", { name: "Restore" }).click();
        await expect(page.getByText("Nothing in Trash")).toBeVisible();
        // Trash it again, then Empty trash: gone from Photos for good
        await page.getByRole("button", { name: "Back to Photos" }).click();
        await page.getByRole("button", { name: "Select IMG_0001.jpg" }).click();
        await page.getByRole("toolbar", { name: "1 selected" }).getByRole("button", { name: "Trash" }).click();
        await page.getByRole("button", { name: "Collections" }).click();
        await page.locator(".gphotos").getByRole("button", { name: "Trash", exact: true }).click();
        await page.getByRole("button", { name: "Empty trash" }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Empty trash" }).click();
        await expect(page.getByText("Nothing in Trash")).toBeVisible();
        const removed = (await mutations(request)).filter((r) => r.path === "/files/photos/batch").map((r) => JSON.parse(r.body)).find((b) => b.removed);
        expect(removed.file_ids).toEqual(["ph3"]);
    });

    test("the viewer zooms smoothly with the wheel and a double-click, and shows the thumbnail first", async ({ page }) => {
        await page.goto("/photos");
        await expect(page.getByTestId("photo-tile").locator("img")).toHaveCount(3);
        await page.getByTestId("photo-tile").nth(2).click();
        const viewer = page.getByRole("dialog", { name: "IMG_0001.jpg" });
        await expect(viewer).toBeVisible();
        // No big spinner while it loads
        await expect(viewer.locator(".animate-spin")).toHaveCount(0);
        const layer = viewer.locator(".will-change-transform");
        const box = await viewer.boundingBox();
        await page.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2);
        await page.mouse.wheel(0, -300);
        await expect.poll(async () => (await layer.getAttribute("style")) || "").toMatch(/scale\((1\.[1-9]|[2-6])/);
        // Double-click when zoomed: back to the whole photo
        await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
        await expect.poll(async () => (await layer.getAttribute("style")) || "").toContain("scale(1)");
        // Double-click again: zoomed in on that spot
        await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
        await expect.poll(async () => (await layer.getAttribute("style")) || "").toContain("scale(2.5)");
    });

    test("the first zoom works at once, before the full photo has loaded, and on a video", async ({ page }) => {
        // The full photo never arrives: only its thumbnail shows, and it still zooms
        await page.route(/\/dl\/IMG_0001\.jpg/, () => {});
        await page.goto("/photos");
        await expect(page.getByTestId("photo-tile").locator("img")).toHaveCount(3);
        await page.getByTestId("photo-tile").nth(2).click();
        const viewer = page.getByRole("dialog", { name: "IMG_0001.jpg" });
        const layer = viewer.locator(".will-change-transform");
        await expect(layer.locator("img[aria-hidden=true]")).toHaveCount(1);
        const box = await viewer.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, -200);
        await expect.poll(async () => (await layer.getAttribute("style")) || "").toMatch(/scale\((1\.[1-9]|[2-6])/);
        await page.keyboard.press("Escape");
        // A video: the first wheel zooms it too
        await page.getByTestId("photo-tile").nth(1).click();
        const video = page.getByRole("dialog", { name: "VID_0002.mp4" });
        const vlayer = video.locator(".will-change-transform");
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
        await page.mouse.wheel(0, -200);
        await expect.poll(async () => (await vlayer.getAttribute("style")) || "").toMatch(/scale\((1\.[1-9]|[2-6])/);
    });

    test("@phone Photos is in the More sheet", async ({ page }) => {
        await page.goto("/");
        await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "More" }).click();
        await page.getByRole("button", { name: "Photos" }).click();
        await expect(page).toHaveURL(/\/photos$/);
        await expect(page.getByTestId("photo-tile")).toHaveCount(3);
    });
});

test.describe("playlists", () => {
    test("@phone Playlists is in the More sheet and a playlist plays", async ({ page }) => {
        await page.goto("/");
        await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "More" }).click();
        await page.getByRole("button", { name: "Playlists" }).click();
        await expect(page).toHaveURL(/\/playlists$/);
        await page.getByRole("button", { name: /^Road trip/ }).click();
        await page.getByRole("button", { name: "Play", exact: true }).click();
        await expect(page.getByRole("button", { name: "Open now playing" })).toBeVisible();
    });

    test("open, reorder, remove and play a playlist; Liked music can't be deleted", async ({ page, request }) => {
        await page.goto("/");
        await page.getByRole("complementary").first().getByRole("button", { name: "Playlists" }).click();
        await expect(page).toHaveURL(/\/playlists$/);
        await expect(page.getByRole("button", { name: /^Liked music/ })).toBeVisible();
        await page.getByRole("button", { name: /^Road trip/ }).click();
        await expect(page).toHaveURL(/\/playlists\/pl1$/);
        await expect(page.getByRole("heading", { level: 1, name: "Road trip" })).toBeVisible();
        const list = page.getByRole("list", { name: "Road trip items" });
        await expect(list.getByRole("listitem")).toHaveCount(3);
        await page.getByRole("button", { name: "Move Song 04.mp3 up" }).click();
        await expect(list.getByRole("listitem").nth(1)).toContainText("Song 04");
        await page.getByRole("button", { name: "Remove Song 01.mp3 from the playlist" }).click();
        await expect(list.getByRole("listitem")).toHaveCount(2);
        const sent = (await mutations(request)).filter((r) => r.path.startsWith("/files/playlists/pl1"));
        expect(sent.map((r) => r.method)).toEqual(["PUT", "POST"]);
        expect(JSON.parse(sent[0].body).file_ids).toEqual(["f3000", "f3003", "f3002"]);
        await page.getByRole("button", { name: "Play", exact: true }).click();
        await expect(page.getByText(/track 1 of 2/)).toBeVisible();

        await page.getByRole("button", { name: "All playlists" }).click();
        await page.getByRole("button", { name: /^Liked music/ }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Liked music" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Playlist options" })).toHaveCount(0);
    });

    test("add a song from its menu, make a new playlist, and the heart", async ({ page, request }) => {
        await page.goto("/Music");
        await row(page, "Song 05.mp3").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Add to playlist" }).click();
        const dialog = page.getByRole("dialog", { name: "Add to playlist" });
        await dialog.getByRole("button", { name: /^Road trip/ }).click();
        await expect(page.getByText("Added 1 item to Road trip")).toBeVisible();
        const added = (await mutations(request)).find((r) => r.path === "/files/playlists/pl1/items");
        expect(JSON.parse(added.body).file_ids).toEqual(["f3004"]);

        await row(page, "Song 06.mp3").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Add to playlist" }).click();
        await dialog.getByRole("button", { name: "New playlist" }).click();
        await dialog.getByLabel("Playlist name").fill("Gym");
        await dialog.getByRole("button", { name: "Create" }).click();
        await expect(page.getByText("Added to Gym")).toBeVisible();

        // Song 02 is in Liked music: the heart shows it, and a click takes it out
        await row(page, "Song 02.mp3").dblclick();
        const heart = page.getByRole("button", { name: "Remove from Liked music" }).first();
        await expect(heart).toHaveAttribute("aria-pressed", "true");
        await heart.click();
        await expect(page.getByRole("button", { name: "Add to Liked music" }).first()).toBeVisible();
        const like = (await mutations(request)).find((r) => r.path === "/files/playlists/like");
        expect(JSON.parse(like.body)).toEqual({ file_id: "f3001", liked: false });
    });
});

test.describe("notifications", () => {
    test("the bell shows the unread count; a notification opens Transfers and is marked read", async ({ page, request }) => {
        await page.goto("/");
        const bell = page.getByRole("complementary").first().getByRole("button", { name: /^Notifications/ });
        await expect(bell.getByTestId("notification-badge")).toHaveText("1");
        await bell.click();
        await expect(page.getByText("New file in Telegram Inbox")).toBeVisible();
        await expect(page.getByText("5 min ago")).toBeVisible();
        await page.getByRole("button", { name: /Transfer finished/ }).click();
        await expect(page).toHaveURL(/\/transfers$/);
        await expect.poll(async () => (await mutations(request)).filter((r) => r.path === "/user/notifications/read").map((r) => JSON.parse(r.body))).toEqual([{ ids: ["n3"] }]);
        await expect(bell.getByTestId("notification-badge")).toHaveCount(0);
    });

    test("@phone the bell in the top bar opens notifications", async ({ page }) => {
        await page.goto("/");
        await page.getByRole("button", { name: "Notifications, 1 new" }).click();
        await expect(page.getByRole("button", { name: /Transfer finished/ })).toBeVisible();
    });

    test("@phone Notifications and Offline are in the More sheet", async ({ page }) => {
        await page.goto("/");
        await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "More" }).click();
        await expect(page.getByRole("button", { name: /^Offline/ })).toBeVisible();
        await page.getByRole("button", { name: /^Notifications/ }).click();
        await expect(page.getByRole("button", { name: /Transfer finished/ })).toBeVisible();
        await page.getByRole("button", { name: "Mark all as read" }).click();
        await expect(page.getByRole("button", { name: "Mark all as read" })).toBeDisabled();
    });
});

test.describe("offline files", () => {
    test("make a file available offline from its menu, see it on the Offline page, then remove it", async ({ page }) => {
        await page.goto("/");
        await row(page, "Q3-report.pdf").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Make available offline" }).click();
        await expect(page.getByText("“Q3-report.pdf” is available offline")).toBeVisible();
        await expect(row(page, "Q3-report.pdf").getByTestId("offline-mark").first()).toBeAttached();
        // The menu now offers to remove it
        await row(page, "Q3-report.pdf").click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Remove offline copy" })).toBeVisible();
        await page.keyboard.press("Escape");

        await page.getByRole("complementary").first().getByRole("button", { name: "Offline" }).click();
        await expect(page).toHaveURL(/\/offline$/);
        const list = page.getByRole("list", { name: "Offline files" });
        await expect(list.getByRole("button", { name: "Open Q3-report.pdf" })).toBeVisible();
        await expect(page.getByText(/1 file · .* used/)).toBeVisible();
        // It opens from the copy saved in this browser, not from the server
        await list.getByRole("button", { name: "Open Q3-report.pdf" }).click();
        await expect(page.locator("iframe[title='Q3-report.pdf']")).toHaveAttribute("src", /^blob:/);
        await page.getByRole("button", { name: "Close document reader" }).click();
        await expect(page.locator("iframe[title='Q3-report.pdf']")).toHaveCount(0);
        await list.getByRole("button", { name: "Remove Q3-report.pdf" }).click();
        await expect(page.getByText(/Nothing saved yet/)).toBeVisible();
    });

    test.describe("without internet", () => {
        test.use({ serviceWorkers: "allow" });
        test("the site and the Offline page open with no connection", async ({ page, context }) => {
            await page.goto("/offline");
            await expect(page.getByRole("heading", { level: 1, name: "Offline" })).toBeVisible();
            await page.evaluate(async () => {
                await navigator.serviceWorker.ready;
                // Wait until the worker controls the page and has kept the built files
                for (let i = 0; i < 50 && !navigator.serviceWorker.controller; i++) await new Promise((r) => setTimeout(r, 100));
                for (let i = 0; i < 50; i++) {
                    const cache = await caches.open("telestore-shell-v1");
                    const keys = (await cache.keys()).map((r) => new URL(r.url).pathname);
                    if (keys.includes("/index.html") && keys.some((k) => /OfflinePage/.test(k))) return;
                    await new Promise((r) => setTimeout(r, 200));
                }
            });
            await context.setOffline(true);
            await page.reload();
            await expect(page.getByRole("heading", { level: 1, name: "Offline" })).toBeVisible({ timeout: 15000 });
            await expect(page.getByText(/You're offline/)).toBeVisible();
            await context.setOffline(false);
        });
    });
});

test.describe("protect from deletion, folder colours and photo details", () => {
    const sent = async (request, path) => (await mutations(request)).filter((r) => r.path === path).map((r) => JSON.parse(r.body || "{}"));

    test("a protected file can't be trashed until its protection is removed with the password", async ({ page, request }) => {
        await page.goto("/");
        // Q3-report.pdf starts protected: its menu has no Move to Trash
        await expect(row(page, "Q3-report.pdf").getByTestId("protected-mark").first()).toBeAttached();
        await expect(async () => {
            await row(page, "Q3-report.pdf").click({ button: "right" });
            await expect(page.getByRole("menuitem", { name: "Remove protection" })).toBeVisible({ timeout: 2000 });
        }).toPass({ timeout: 15000 });
        await expect(page.getByRole("menuitem", { name: /Move to Trash/ })).toHaveCount(0);
        await expect(page.getByRole("menuitem", { name: "Protect from deletion" })).toHaveCount(0);

        // Remove protection: wrong password → error, right one → done
        await page.getByRole("menuitem", { name: "Remove protection" }).click();
        const dialog = page.getByRole("dialog", { name: "Confirm it's you" });
        await expect(dialog).toContainText("remove the protection from “Q3-report.pdf”");
        await dialog.getByLabel("Password").fill("nope");
        await dialog.getByRole("button", { name: "Confirm" }).click();
        await expect(dialog.getByRole("alert")).toHaveText("Wrong password");
        await dialog.getByLabel("Password").fill("right-pass");
        await dialog.getByRole("button", { name: "Confirm" }).click();
        await expect(dialog).toBeHidden();
        await expect.poll(() => sent(request, "/files/protection/unlock")).toEqual([{ password: "nope", file_id: "f5" }, { password: "right-pass", file_id: "f5" }]);
        // The pass is used for that one request only
        await expect.poll(() => sent(request, "/files/protect")).toEqual([{ file_id: "f5", protected: false, unlock_token: "tok-1" }]);
        await expect(row(page, "Q3-report.pdf").getByTestId("protected-mark")).toHaveCount(0);

        // Now it can go to Trash, with no password asked
        await row(page, "Q3-report.pdf").click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Protect from deletion" })).toBeVisible();
        await page.getByRole("menuitem", { name: "Move to Trash" }).click();
        await page.getByRole("alertdialog").getByRole("button", { name: "Move to Trash" }).click();
        await expect.poll(() => sent(request, "/files/trash")).toEqual([{ file_id: "f5" }]);
        await expect(page.getByText("Moved \"Q3-report.pdf\" to Trash")).toBeVisible();
    });

    test("protecting is free, and the Delete key then refuses", async ({ page, request }) => {
        await page.goto("/");
        await expect(async () => {
            await row(page, "project-src.zip").click({ button: "right" });
            await expect(page.getByRole("menuitem", { name: "Protect from deletion" })).toBeVisible({ timeout: 2000 });
        }).toPass({ timeout: 15000 });
        await page.getByRole("menuitem", { name: "Protect from deletion" }).click();
        await expect.poll(() => sent(request, "/files/protect")).toEqual([{ file_id: "f7", protected: true }]);
        await expect(row(page, "project-src.zip").getByRole("img", { name: "Protected" }).first()).toBeAttached();
        await page.getByRole("button", { name: "Select project-src.zip" }).click();
        await page.keyboard.press("Delete");
        await expect(page.getByText("“project-src.zip” is protected. Remove protection first.").first()).toBeVisible();
        await expect(page.getByRole("alertdialog")).toHaveCount(0);
        expect(await sent(request, "/files/trash")).toEqual([]);
    });

    test("selecting a protected file disables Delete in the selection bar", async ({ page, request }) => {
        await page.goto("/");
        await page.getByRole("button", { name: "Select Q3-report.pdf" }).click();
        await page.getByRole("button", { name: "Select team-offsite.jpg" }).click();
        const del = page.getByRole("toolbar", { name: /selected$/ }).getByRole("button", { name: "Delete" });
        await expect(del).toBeDisabled();
        await expect(del).toHaveAttribute("aria-description", "1 protected item — remove protection first");
        await del.click({ force: true });
        await expect(page.getByText("1 protected item — remove protection first").first()).toBeVisible();
        await expect(page.getByRole("alertdialog")).toHaveCount(0);
        expect(await sent(request, "/files/trash")).toEqual([]);
    });

    test("only the protected folder itself is kept: what's inside trashes as usual", async ({ page, request }) => {
        await page.goto("/");
        await expect(async () => {
            await row(page, "Movies").click({ button: "right" });
            await expect(page.getByRole("menuitem", { name: "Protect from deletion" })).toBeVisible({ timeout: 2000 });
        }).toPass({ timeout: 15000 });
        await page.getByRole("menuitem", { name: "Protect from deletion" }).click();
        await expect.poll(() => sent(request, "/files/protect")).toEqual([{ file_id: "f1", protected: true }]);
        await row(page, "Movies").dblclick();
        await expect(row(page, "Arrival.2016.1080p.mkv")).toBeVisible();
        await row(page, "Arrival.2016.1080p.mkv").click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: /Protected by folder/ })).toHaveCount(0);
        await page.getByRole("menuitem", { name: /Move to Trash/ }).click();
        const confirm = page.getByRole("alertdialog");
        if (await confirm.isVisible().catch(() => false))
            await confirm.getByRole("button", { name: /Delete|Move to Trash|Trash/ }).last().click();
        await expect.poll(async () => (await sent(request, "/files/trash")).length).toBe(1);
    });

    test("folders show their colour and the menu changes it", async ({ page, request }) => {
        await page.goto("/");
        await expect(row(page, "Movies").locator("[data-folder-color='blue']").first()).toBeAttached();
        await row(page, "Music").click({ button: "right" });
        const swatches = page.getByRole("group", { name: "Folder colour" });
        await expect(swatches.getByRole("menuitemradio", { name: "Default colour" })).toHaveAttribute("aria-checked", "true");
        await swatches.getByRole("menuitemradio", { name: "Red" }).click();
        await expect.poll(() => sent(request, "/files/color")).toEqual([{ file_id: "f3", color: "red" }]);
        await expect(row(page, "Music").locator("[data-folder-color='red']").first()).toBeAttached();
        // Files don't get the colour choice
        await row(page, "Q3-report.pdf").click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Remove protection" })).toBeVisible();
        await expect(page.getByRole("group", { name: "Folder colour" })).toHaveCount(0);
    });

    test("the image viewer shows the photo's camera, size and place", async ({ page }) => {
        await page.goto("/");
        await row(page, "team-offsite.jpg").dblclick();
        const toolbar = page.locator(".yarl__toolbar");
        await toolbar.getByRole("button", { name: "Details" }).click();
        const panel = page.getByRole("complementary", { name: "Photo details" });
        await expect(panel).toContainText("Apple iPhone 13");
        await expect(panel).toContainText("12.2 MP · 4032 × 3024");
        await expect(panel).toContainText("f/1.8 · 1/120 s · ISO 100 · 4.2 mm");
        await expect(panel).toContainText("No flash");
        await expect(panel).toContainText("15.5527° N, 73.7517° E");
        const maps = panel.getByRole("link", { name: "Open in Maps" });
        await expect(maps).toHaveAttribute("href", "https://www.google.com/maps?q=15.55271,73.75169");
        await expect(maps).toHaveAttribute("target", "_blank");
        await panel.getByRole("button", { name: "Close details" }).click();
        await expect(panel).toBeHidden();
    });
});
