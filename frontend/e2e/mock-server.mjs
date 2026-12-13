// A small stand-in for the TeleStore backend, used by the Playwright tests.
// Serves the built app from `dist` plus canned API answers. Every POST/PUT/DELETE is
// recorded and can be read back from GET /__requests (and cleared with DELETE /__requests).
//
// Usage: node e2e/mock-server.mjs <distDir> <port>
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(process.argv[2] || path.join(here, "..", "dist"));
const PORT = Number(process.argv[3] || 4173);

const DATES = ["2026-10-17T10:00:00Z", "2026-10-03T10:00:00Z", "2026-09-12T10:00:00Z", "2026-10-19T09:20:00Z", "2026-10-12T10:00:00Z", "2026-10-13T10:00:00Z", "2026-10-07T10:00:00Z", "2025-12-30T10:00:00Z"];
const file = (i, name, type, size, filePath = "/Home", extra = {}) => ({
    id: `f${i}`, file_unique_id: `u${i}`, file_name: name, file_type: type, file_size: size, file_path: filePath,
    modified_date: DATES[(i - 1) % DATES.length], chat_id: -100, message_id: i, ...extra,
});

const FOLDERS = {
    "/Home": [
        file(1, "Movies", "folder", 0), file(2, "Documents", "folder", 0), file(3, "Music", "folder", 0),
        file(4, "Dune.Part.Two.2024.2160p.HDR.mkv", "video", 62_400_000_000, "/Home", { starred: true }),
        file(5, "Q3-report.pdf", "document", 2_300_000), file(6, "Hans Zimmer - Dune Suite.flac", "audio", 48_200_000),
        file(7, "project-src.zip", "archive", 412_000_000), file(8, "team-offsite.jpg", "photo", 4_800_000),
    ],
    "/Home/Movies": [
        file(11, "Arrival.2016.1080p.mkv", "video", 4_200_000_000, "/Home/Movies"),
        file(12, "Blade.Runner.2049.mkv", "video", 9_800_000_000, "/Home/Movies"),
        file(13, "poster.jpg", "photo", 1_200_000, "/Home/Movies"),
    ],
};
// Trash: a deleted folder and a deleted file
FOLDERS["/trash"] = [
    file(90, "Old stuff", "folder", 0, "/Home", { trashed: true, trashed_at: "2026-10-20T10:00:00+00:00", original_path: "/Home" }),
    file(91, "old-notes.txt", "document", 12_000, "/Home", { trashed: true, trashed_at: "2026-10-21T10:00:00+00:00", original_path: "/Home" }),
];
// A folder of songs, to check that a long audio queue scrolls
FOLDERS["/Home/Music"] = Array.from({ length: 20 }, (_, n) => file(3000 + n, `Song ${String(n + 1).padStart(2, "0")}.mp3`, "audio", 5_000_000, "/Home/Music"));
// A file too big to collect in the page: it goes to the browser's own downloads
FOLDERS["/Home/Music"].push(file(500, "huge-backup.zip", "archive", 300 * 1024 * 1024, "/Home/Music"));
// A big folder, to check that long lists stay quick to render
FOLDERS["/Home/Documents"] = Array.from({ length: 1500 }, (_, n) => file(1000 + n, `scan-${String(n + 1).padStart(4, "0")}.pdf`, "document", 120_000 + n, "/Home/Documents"));

// Protect from deletion and folder colours: Q3-report.pdf starts protected, Movies is blue.
// Protected items (and ones inside a protected folder, or folders holding one) can't be deleted:
// trash/delete always answer 423. Removing protection needs the password ("right-pass"): unlock
// gives "tok-1" for that file_id, good for one /files/protect.
const PROTECTED = new Set();
const COLORS = {};
const resetProtection = () => {
    PROTECTED.clear();
    PROTECTED.add("f5");
    Object.keys(COLORS).forEach((k) => delete COLORS[k]);
    COLORS.f1 = "blue";
};
resetProtection();
let UNLOCK = null; // the file_id the last unlock was for, until it's spent
// Settings › Server: compress & extract for everyone (the features reply follows it)
let SERVER = { archives_enabled: true, cloud_enabled: false };
// Transfers › Workers: the machines that run cloud transfers
const freshMachines = () => [
    { worker_id: "master-vm1", name: "Main server", is_main: true, online: true, paused: false, running: 1 },
    { worker_id: "phone-redmi", name: "phone-redmi", is_main: false, online: true, paused: false, running: 2 },
    { worker_id: "vm2-mumbai", name: "vm2-mumbai", is_main: false, online: false, paused: false, running: 0 },
];
let MACHINES = freshMachines();
const ALL = () => Object.values(FOLDERS).flat();
const byId = (id) => ALL().find((f) => f.id === id);
const fullPath = (f) => `${f.file_path}/${f.file_name}`;
// Like the server: only the item itself is protected (what's inside a protected folder isn't),
// and a folder can't be deleted while it holds something protected
const lockedReason = (f) => {
    if (!f) return null;
    if (PROTECTED.has(f.id)) return `“${f.file_name}” is protected. Remove protection first.`;
    const inner = f.file_type === "folder" && ALL().find((x) => PROTECTED.has(x.id) && `${x.file_path}/`.startsWith(`${fullPath(f)}/`));
    return inner ? `“${f.file_name}” contains a protected item (“${inner.file_name}”). Remove its protection first.` : null;
};
const withMarks = (f) => ({ ...f, protected: PROTECTED.has(f.id), color: f.file_type === "folder" ? (COLORS[f.id] || null) : null, shared: isShared(f.id) });
// Photo details (EXIF) for team-offsite.jpg
const PHOTO_INFO = {
    f8: { width: 4032, height: 3024, megapixels: 12.2, camera_make: "Apple", camera_model: "iPhone 13", lens: "iPhone 13 back dual wide camera 5.1mm f/1.6", aperture: 1.8, exposure: 1 / 120, iso: 100, focal_length: 4.2, flash: false, taken_at: "2026-10-12T17:45:00", latitude: 15.55271, longitude: 73.75169, altitude: 12, format: "JPEG", file_size: 4_800_000, file_name: "team-offsite.jpg", folder: "/Home" },
};

// Folder transfers' files, for GET /transfers/remote/groups/{id}/tasks (paged, searchable, filtered).
// "Other Tools": 120 files; 40 done, 1 downloading on vm2, 2 failed, 3 waiting for Google's limit, the rest queued.
const TOOLS_RESUMES = "2026-11-02T16:08:00Z";
const TOOLS_FILES = Array.from({ length: 120 }, (_, n) => {
    const i = n + 1;
    const status = i <= 40 ? "completed" : i === 41 ? "downloading" : i <= 43 ? "failed" : i <= 46 ? "paused_quota" : "queued";
    return {
        task_id: `tool-${i}`, filename: `file-${String(i).padStart(3, "0")}.bin`, status, filesize: 200_000_000,
        transferred_bytes: status === "completed" ? 200_000_000 : status === "downloading" ? 80_000_000 : 0,
        progress: status === "completed" ? 100 : status === "downloading" ? 40 : 0,
        download_bps: status === "downloading" ? 5_976_883 : 0, upload_bps: 0, speed_bps: status === "downloading" ? 5_976_883 : 0,
        worker: status === "downloading" ? "vm2" : status === "completed" ? "main" : undefined,
        cooldown_until: status === "paused_quota" ? TOOLS_RESUMES : undefined,
        error_message: status === "failed" ? "Google Drive answered 500" : undefined,
        source_url: `https://drive.google.com/file/d/tool${i}`, destination_path: "/Home/Other Tools",
        group_id: "tools1", group_name: "Other Tools", source_type: "gdrive_file", created_at: "2026-11-02T07:00:00Z",
    };
});
const TOOLS_SUMMARY = {
    name: "Other Tools", total: 120, counts: { completed: 40, downloading: 1, failed: 2, paused_quota: 3, queued: 74 },
    filesize: 24_000_000_000, transferred_bytes: 8_080_000_000, speed_bps: 5_976_883, download_bps: 5_976_883, upload_bps: 0,
    resumes_at: TOOLS_RESUMES, error: "Google Drive answered 500", source_url: "https://drive.google.com/drive/folders/tools",
    destination_path: "/Home/Other Tools", created_at: "2026-11-02T07:00:00Z",
};
const GROUP_FILES = {
    tools1: { files: TOOLS_FILES, summary: TOOLS_SUMMARY },
    drive1: {
        files: [
            { task_id: "g0", filename: "IMG_000.jpg", filesize: 2_000_000, transferred_bytes: 2_000_000, status: "completed", progress: 100, group_id: "drive1", group_name: "Goa trip" },
            { task_id: "g1", filename: "IMG_001.jpg", filesize: 2_000_000, transferred_bytes: 0, status: "failed", progress: 0, group_id: "drive1", group_name: "Goa trip", error_message: "Google Drive refused the download (its sign-in had expired). Tap Retry." },
            { task_id: "g2", filename: "IMG_002.jpg", filesize: 2_000_000, transferred_bytes: 0, status: "failed", progress: 0, group_id: "drive1", group_name: "Goa trip", error_message: "Google Drive refused the download (its sign-in had expired). Tap Retry." },
        ],
        summary: null,
    },
};
const GROUP_ORDER = { discovering: 0, downloading: 0, uploading_tg: 0, failed: 1, queued: 2, paused_quota: 2, completed: 3, cancelled: 3 };
const GROUP_FILTER = { active: ["discovering", "downloading", "uploading_tg"], waiting: ["queued", "paused_quota"], failed: ["failed"], done: ["completed", "cancelled"] };
const groupTasks = (id, url) => {
    const group = GROUP_FILES[id];
    if (!group) return null;
    const filter = url.searchParams.get("filter") || "all";
    const q = (url.searchParams.get("q") || "").toLowerCase();
    const offset = Number(url.searchParams.get("offset") || 0);
    const limit = Number(url.searchParams.get("limit") || 50);
    const matching = group.files
        .filter((t) => filter === "all" || (GROUP_FILTER[filter] || []).includes(t.status))
        .filter((t) => !q || t.filename.toLowerCase().includes(q))
        .map((t, i) => ({ t, i }))
        .sort((a, b) => GROUP_ORDER[a.t.status] - GROUP_ORDER[b.t.status] || a.i - b.i)
        .map(({ t }) => t);
    return { tasks: matching.slice(offset, offset + limit), total: matching.length, offset, limit, summary: group.summary || ROUTES["/transfers/remote/tasks"].groups[id] };
};

const ROUTES = {
    "/files/protection": { method: "password", email_hint: null },
    "/auth/check": { authenticated: true, username: "admin" },
    "/user/profile": { username: "admin", email: "owner@example.com", telegram_first_name: "Yash" },
    "/user/is-owner": { is_owner: true },
    "/user": { users: [
        { id: "1", username: "admin", email: "owner@example.com", active: true, can_upload: true, is_owner: true, has_telegram: true, has_index_chat: true, user_type: "local" },
        { id: "u2", username: "family", email: "family@example.com", active: true, can_upload: true, has_telegram: false, has_index_chat: false, user_type: "local" },
    ] },
    "/user/index-chat": { index_chat_id: -1004314578828 },
    "/cloud/accounts": { accounts: [{ id: "acc1", account_name: "My Drive", account_email: "me@gmail.com" }] },
    "/cloud/acc1/storage": { usageInDrive: 10_200_000_000, limit: 15_000_000_000 },
    "/vault/status": { is_setup: true, is_unlocked: false, email: "ow***er@example.com", remaining_seconds: 0, auto_lock_minutes: 15 },
    "/api/health": { status: "healthy" },
    "/auth/google/config": { client_id: null },
    "/transfers/remote/instagram/session": { connected: false, username: null },
    "/transfers/remote/media/settings": { version: "2026.10.21", builtin_version: "2026.10.21", updated: false, has_cookies: false, cookie_sites: [], cookies_updated_at: null, youtube_sign_in: null, pot_helper: true },
    "/transfers/remote/media/syncs": { every_hours: 6, syncs: [
        { id: "sync_1", title: "Daily mix", url: "https://www.youtube.com/playlist?list=PLmix", is_channel: false, choice: { mode: "audio", audio_format: "mp3" }, destination_label: "/Home/Music", enabled: true, known_count: 40, last_checked: "2026-10-22T08:00:00Z", last_new_count: 2, last_error: null },
    ] },
    "/cloud/acc1/files": { files: [{ id: "fold9", name: "Instagram saves", is_folder: true }, { id: "doc1", name: "notes.txt", is_folder: false }] },
    "/files/analytics": {
        quota_bytes: 100 * 1024 ** 4, free_bytes: 100 * 1024 ** 4 - 214_000_000_000,
        total_bytes: 214_000_000_000, total_files: 1843, total_folders: 96, starred_count: 12, trash_count: 7, trash_bytes: 3_400_000_000,
        by_category: { video: { count: 312, bytes: 168_000_000_000 }, audio: { count: 640, bytes: 9_800_000_000 }, photo: { count: 702, bytes: 6_100_000_000 }, document: { count: 151, bytes: 1_900_000_000 }, archive: { count: 31, bytes: 26_000_000_000 }, other: { count: 7, bytes: 2_200_000_000 } },
        largest_files: [
            { id: "f4", file_name: "Dune.Part.Two.2024.2160p.HDR.mkv", file_size: 62_400_000_000, file_type: "video", file_path: "/Home" },
            { id: "f7", file_name: "project-src.zip", file_size: 412_000_000, file_type: "archive", file_path: "/Home" },
        ],
    },
    "/media/cache/stats": { chunk_count: 1820, header_count: 44, total_size_formatted: "18.2 GB", max_size_formatted: "25 GB", usage_percent: 45.5, free_disk_space_formatted: "112 GB" },
    "/transfers/remote/tasks": { tasks: [
        { task_id: "t1", filename: "ubuntu-24.04.1-desktop-amd64.iso", filesize: 5_700_000_000, transferred_bytes: 3_600_000_000, speed_bps: 12_400_000, download_bps: 11_744_051, upload_bps: 655_949, status: "downloading", progress: 63, source_type: "magnet", peer_count: 48, worker: "vm2", source_url: "magnet:?xt=urn:btih:ubuntu2404", destination_path: "/Home/ISO", created_at: "2026-11-02T08:00:00Z" },
        { task_id: "t5", filename: "old-backup.tar.gz", filesize: 1_200_000_000, transferred_bytes: 0, status: "failed", progress: 0, source_type: "url", error_message: "HTTP 403 from source", created_at: "2026-10-18T20:00:00Z" },
        // A Google Drive folder copy whose files failed (the summary says why)
        { task_id: "g1", filename: "IMG_001.jpg", filesize: 2_000_000, transferred_bytes: 0, status: "failed", progress: 0, source_type: "direct_url", group_id: "drive1", group_name: "Goa trip", group_type: "folder", error_message: "Google Drive refused the download (its sign-in had expired). Tap Retry.", created_at: "2026-10-27T20:00:00Z" },
    ], groups: {
        drive1: { total: 3, counts: { completed: 1, failed: 2 }, filesize: 6_000_000, transferred_bytes: 2_000_000, speed_bps: 0, error: "Google Drive refused the download (its sign-in had expired). Tap Retry.", name: "Goa trip", source_url: "https://drive.google.com/drive/folders/goa", destination_path: "/Home/Goa trip" },
        // A big folder still running while three of its files wait for Google's limit (only a summary is sent)
        tools1: { ...TOOLS_SUMMARY },
    } },
};

// Notifications for the bell: one unread (a finished transfer), two already read
const NOTIFICATIONS = [];
const resetNotifications = () => {
    NOTIFICATIONS.length = 0;
    const ago = (min) => new Date(Date.now() - min * 60_000).toISOString().replace(/\.\d+Z$/, "");
    NOTIFICATIONS.push(
        { id: "n3", kind: "transfer", title: "Transfer finished", body: "ubuntu-24.04.1-desktop-amd64.iso is saved.", target: { type: "transfers" }, created_at: ago(5), read: false },
        { id: "n2", kind: "inbox", title: "New file in Telegram Inbox", body: "scan.pdf", target: { type: "folder", path: "/Telegram Inbox" }, created_at: ago(90), read: true },
        { id: "n1", kind: "sign_in", title: "New sign-in", body: "Chrome on Windows", target: { type: "settings" }, created_at: ago(60 * 30), read: true },
    );
};
resetNotifications();
const notificationsJson = () => ({ items: NOTIFICATIONS, unread: NOTIFICATIONS.filter((n) => !n.read).length, latest: NOTIFICATIONS[0]?.id || null });

// Your devices (Settings › Account): this browser, the phone app and an old sign-in
const DEVICES = [];
const resetDevices = () => {
    DEVICES.length = 0;
    const ago = (min) => new Date(Date.now() - min * 60_000).toISOString().replace(/\.\d+Z$/, "");
    DEVICES.push(
        { id: "d1", name: "Chrome on Linux", kind: "browser", method: "password", signed_in_at: ago(60 * 24), last_seen: ago(0), current: true },
        { id: "d2", name: "Android app", kind: "app", method: "password", signed_in_at: ago(60 * 48), last_seen: ago(12), current: false },
        { id: "d3", name: "Unknown device (signed in before this update)", kind: "browser", method: "google", signed_in_at: ago(60 * 24 * 9), last_seen: ago(60 * 24 * 3), current: false },
    );
};
resetDevices();

const requests = [];
const uploadState = { sentOne: false };

const send = (res, code, body, type = "application/json") => {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    res.writeHead(code, { "Content-Type": type, "Content-Length": data.length });
    res.end(data);
};

// Photos: the phone backup, newest taken first (one with a Telegram thumbnail, two without)
const PHOTOS = [
    { id: "ph1", file_name: "IMG_0003.HEIC", file_type: "document", file_size: 3_100_000, file_path: "/Home/TeleStore Photos", device_folder: "Camera", taken_at: new Date().toISOString(), modified_date: new Date().toISOString() },
    { id: "ph2", file_name: "VID_0002.mp4", file_type: "document", file_size: 9_400_000, file_path: "/Home/TeleStore Photos", device_folder: "Camera", taken_at: new Date().toISOString(), modified_date: new Date().toISOString() },
    { id: "ph3", file_name: "IMG_0001.jpg", file_type: "photo", thumbnail: "THUMB1", file_size: 2_000_000, file_path: "/Home/TeleStore Photos", device_folder: "Camera", taken_at: "2025-01-03T10:00:00", modified_date: "2026-10-01T10:00:00" },
];
// Photos' albums: lists of photos (a photo in many; out of an album it stays in Photos)
const freshAlbums = () => [{ id: "alb1", name: "Trip", file_ids: ["ph3"] }, { id: "alb2", name: "Wardrobe", file_ids: [] }];
let ALBUMS = freshAlbums();
const albumsRoute = (req, res, url, body) => {
    const data = JSON.parse(body || "{}");
    const [, , , id, action] = url.pathname.split("/");
    const cover = (test) => { const list = photosWith((f) => !f.photo_trashed && test(f)); return { count: list.length, cover: list[0] ? withMarks(list[0]) : null }; };
    if (req.method === "GET" && !id) {
        return send(res, 200, {
            albums: [...ALBUMS].sort((a, b) => a.name.localeCompare(b.name)).map((a) => ({ id: a.id, name: a.name, ...cover((f) => a.file_ids.includes(f.id)) })),
            folders: [...new Set(PHOTOS.map((f) => f.device_folder).filter(Boolean))].map((name) => ({ name, ...cover((f) => !f.archived && f.device_folder === name) })),
        });
    }
    requests.push({ method: req.method, path: url.pathname, body });
    if (req.method === "POST" && !id) {
        const album = { id: `alb${Date.now()}`, name: data.name, file_ids: [...(data.file_ids || [])] };
        ALBUMS.push(album);
        return send(res, 200, { id: album.id, name: album.name, count: album.file_ids.length });
    }
    const album = ALBUMS.find((a) => a.id === id);
    if (!album) return send(res, 404, { detail: "That album isn't there any more." });
    if (req.method === "PATCH") { album.name = data.name; return send(res, 200, { id, name: data.name }); }
    if (req.method === "DELETE") { ALBUMS = ALBUMS.filter((a) => a !== album); return send(res, 200, { deleted: true }); }
    if (action === "add") {
        const fresh = data.file_ids.filter((f) => !album.file_ids.includes(f));
        album.file_ids.push(...fresh);
        return send(res, 200, { added: fresh.length });
    }
    if (action === "remove") {
        const before = album.file_ids.length;
        album.file_ids = album.file_ids.filter((f) => !data.file_ids.includes(f));
        return send(res, 200, { removed: before - album.file_ids.length });
    }
    return send(res, 404, { detail: "Not found" });
};
// Photos' own flags (separate from Files' Starred and Trash): favourite, in Photos' Trash, or gone from Photos
const PHOTO_FLAGS = new Map();
const flagsOf = (id) => PHOTO_FLAGS.get(id) || {};
const setPhotoFlags = (id, data) => {
    const f = { ...flagsOf(id) };
    if ("favorite" in data) f.photo_favorite = Boolean(data.favorite);
    if ("archived" in data) f.archived = Boolean(data.archived);
    if ("trashed" in data) f.photo_trashed = Boolean(data.trashed);
    if (data.removed) { f.photo_removed = true; f.photo_trashed = false; }
    PHOTO_FLAGS.set(id, f);
};
// Photos' Locked folder: its own PIN ("1234" once set up), unlocked until Lock; locked items leave every other list
const LOCKED = { pin: null, unlocked: false, ids: new Set() };
const resetLocked = () => { LOCKED.pin = null; LOCKED.unlocked = false; LOCKED.ids.clear(); };
const lockedStatus = () => ({ is_setup: Boolean(LOCKED.pin), is_unlocked: LOCKED.unlocked, remaining_seconds: LOCKED.unlocked ? 300 : 0, can_reset: true });
const photosWith = (test, locked = false) => PHOTOS.map((f) => ({ ...f, ...flagsOf(f.id), photo_locked: LOCKED.ids.has(f.id) }))
    .filter((f) => !f.photo_removed && f.photo_locked === locked && test(f));
const lockedRoute = (req, res, url, body) => {
    const action = url.pathname.slice("/photos/locked/".length);
    if (req.method === "GET") return action === "status" ? send(res, 200, lockedStatus()) : send(res, 404, { detail: "Not found" });
    requests.push({ method: req.method, path: url.pathname, body });
    const data = JSON.parse(body || "{}");
    const pinOk = (pin) => /^\d{4}$/.test(pin || "");
    if (action === "setup") {
        if (LOCKED.pin) return send(res, 409, { detail: "The Locked folder already has a PIN." });
        if (!pinOk(data.pin)) return send(res, 400, { detail: "The PIN is 4 digits." });
        LOCKED.pin = data.pin;
        LOCKED.unlocked = true;
        return send(res, 200, { success: true });
    }
    if (action === "unlock") {
        if (!LOCKED.pin) return send(res, 404, { detail: "Set up the Locked folder first." });
        if (data.pin !== LOCKED.pin) return send(res, 401, { detail: "Wrong PIN." });
        LOCKED.unlocked = true;
        return send(res, 200, { success: true });
    }
    if (action === "lock") { LOCKED.unlocked = false; return send(res, 200, { success: true }); }
    if (action === "forgot-pin/request-otp") return send(res, 200, { success: true, masked_email: "ow***er@example.com" });
    if (action === "forgot-pin/reset") {
        if (data.otp_code !== "123456") return send(res, 400, { detail: "That code is wrong or has expired." });
        LOCKED.pin = data.new_pin;
        LOCKED.unlocked = true;
        return send(res, 200, { success: true });
    }
    if (action === "move") {
        if (!LOCKED.pin) return send(res, 404, { detail: "Set up the Locked folder first." });
        if (!data.locked && !LOCKED.unlocked) return send(res, 403, { detail: "Unlock your Locked folder first." });
        data.file_ids.forEach((id) => (data.locked ? LOCKED.ids.add(id) : LOCKED.ids.delete(id)));
        return send(res, 200, { changed: data.file_ids.length });
    }
    return send(res, 200, { success: true });
};
// Playlists: Liked music plus one of the user's, holding songs from /Home/Music
const songById = (id) => FOLDERS["/Home/Music"].find((f) => String(f.id) === String(id));
const PLAYLISTS = [];
const resetPlaylists = () => {
    PLAYLISTS.length = 0;
    PLAYLISTS.push({ id: "liked", name: "Liked music", kind: "liked", items: ["f3001"] }, { id: "pl1", name: "Road trip", kind: "user", items: ["f3000", "f3002", "f3003"] });
};
resetPlaylists();
const playlistJson = (p, withItems = false) => {
    const files = p.items.map(songById).filter(Boolean);
    return { id: p.id, name: p.name, kind: p.kind, count: p.items.length, file_ids: [...p.items], cover: files[0] || null, ...(withItems ? { items: files } : {}) };
};
const playlistRoute = (req, res, url, body) => {
    const parts = url.pathname.split("/").slice(3); // after /files/playlists
    const data = body ? JSON.parse(body) : {};
    if (!parts.length) {
        if (req.method === "GET") return send(res, 200, { playlists: PLAYLISTS.map((p) => playlistJson(p)) });
        const made = { id: `pl${PLAYLISTS.length + 1}`, name: data.name, kind: "user", items: [...(data.file_ids || [])] };
        PLAYLISTS.push(made);
        return send(res, 200, { ...playlistJson(made), added: made.items.length });
    }
    if (parts[0] === "like") {
        const liked = PLAYLISTS[0];
        liked.items = data.liked ? [data.file_id, ...liked.items.filter((i) => i !== data.file_id)] : liked.items.filter((i) => i !== data.file_id);
        return send(res, 200, { liked: Boolean(data.liked) });
    }
    const p = PLAYLISTS.find((x) => x.id === parts[0]);
    if (!p) return send(res, 404, { detail: "Playlist not found" });
    if (parts.length === 1) {
        if (req.method === "GET") return send(res, 200, playlistJson(p, true));
        if (req.method === "DELETE") {
            if (p.kind === "liked") return send(res, 400, { detail: "“Liked music” can't be deleted" });
            PLAYLISTS.splice(PLAYLISTS.indexOf(p), 1);
            return send(res, 200, { deleted: true });
        }
        p.name = data.name;
        return send(res, 200, playlistJson(p));
    }
    if (parts[1] === "items" && parts[2] === "remove") p.items = p.items.filter((i) => !data.file_ids.includes(i));
    else if (parts[1] === "items") {
        const fresh = data.file_ids.filter((i) => !p.items.includes(i));
        p.items.push(...fresh);
        return send(res, 200, { ...playlistJson(p), added: fresh.length });
    }
    else if (parts[1] === "order") p.items = [...data.file_ids];
    return send(res, 200, playlistJson(p));
};

// A 1×1 PNG for thumbnails and previews
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

// ── Sharing (docs/sharing-api.md) ──────────────────────────────────────────
// Your items' Share dialogs, by item id. The flac starts shared with "family" as a viewer.
const SHARE_VIEWS = {};
const ACCOUNTS = { family: { user_id: "u2", username: "family", name: "Family", email: "family@example.com" }, "alice@example.com": { user_id: "u3", username: "alice", name: "Alice", email: "alice@example.com" } };
const shareItemOf = (f) => ({ id: f.id, name: f.file_name, type: f.file_type, size: f.file_size, modified_date: f.modified_date, taken_at: null, duration: null, has_thumb: ["photo", "video"].includes(f.file_type), path: "" });
const resetShares = () => {
    Object.keys(SHARE_VIEWS).forEach((k) => delete SHARE_VIEWS[k]);
    SHARE_VIEWS.f6 = { share_id: "sh_f6", link: null, members: [{ ...ACCOUNTS.family, role: "viewer" }] };
};
const isShared = (id) => Boolean(SHARE_VIEWS[id] && (SHARE_VIEWS[id].members.length || SHARE_VIEWS[id].link?.enabled));
const shareView = (id) => {
    const v = SHARE_VIEWS[id] || { share_id: null, link: null, members: [] };
    const f = byId(id);
    return { share_id: v.share_id, item: f ? shareItemOf(f) : null, link: v.link, members: v.members };
};
const linkState = (l) => (!l.enabled ? "off" : l.expires_at && new Date(l.expires_at) < new Date() ? "expired" : l.max_downloads && l.downloads >= l.max_downloads ? "used_up" : "active");
// Shared with me: Alice's "Goa trip" folder (editor) and a menu she shared as viewer
const GOA = { id: "s1", name: "Goa trip", type: "folder", size: 0, modified_date: "2026-10-30T10:00:00", has_thumb: false, path: "" };
const MENU = { id: "s9", name: "menu.pdf", type: "document", size: 120_000, modified_date: "2026-10-29T10:00:00", has_thumb: false, path: "" };
const GOA_FILES = {
    "": [
        { id: "s2", name: "Day 1", type: "folder", size: 0, modified_date: "2026-10-30T10:00:00", has_thumb: false, path: "" },
        { id: "s3", name: "beach.jpg", type: "photo", size: 2_400_000, modified_date: "2026-10-30T10:00:00", has_thumb: true, path: "" },
        { id: "s4", name: "notes.txt", type: "document", size: 1_200, modified_date: "2026-10-30T10:00:00", has_thumb: false, path: "" },
    ],
    "/Day 1": [{ id: "s5", name: "sunset.jpg", type: "photo", size: 3_100_000, modified_date: "2026-10-30T10:00:00", has_thumb: true, path: "/Day 1" }],
};
const WITH_ME = [
    { share_id: "sh_w1", role: "editor", owner: { username: "alice", name: "Alice" }, item: GOA, shared_at: "2026-11-01T10:00:00Z" },
    { share_id: "sh_w2", role: "viewer", owner: { username: "alice", name: "Alice" }, item: MENU, shared_at: "2026-10-31T10:00:00Z" },
];
const zipInfoFor = (prefix, name) => ({ folder_name: name, total_files: 3, total_size: 5_500_000, total_parts: 1, parts: [{ part_index: 1, name: `${name}.zip`, size: 5_500_000, files_count: 3, download_url: `${prefix}/zip?path=&part=1` }] });
// Public links: "goa" is the folder, "menu" a file without downloads, "old" has expired
const LINKS = {
    goa: { info: { item: GOA, owner_name: "Alice", allow_download: true, expires_at: null, downloads_left: null } },
    menu: { info: { item: MENU, owner_name: "Alice", allow_download: false, expires_at: null, downloads_left: null } },
    old: { status: 410, detail: "This link has expired." },
};
const STAND_IN = () => Buffer.from("TeleStore stand-in file\n".repeat(64));
const shareRoute = (req, res, url, body) => {
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const data = body ? JSON.parse(body) : {};
    // Public link: /share-links/{token}/… (records whether a sign-in was sent)
    if (parts[0] === "share-links") {
        requests.push({ method: req.method, path: url.pathname, body: url.search, auth: req.headers["x-auth-token"] || null });
        const link = LINKS[parts[1]];
        if (!link) return send(res, 404, { detail: "This link doesn't exist." });
        if (link.status) return send(res, link.status, { detail: link.detail });
        if (parts[2] === "info") return send(res, 200, link.info);
        if (parts[2] === "list") return send(res, 200, { path: url.searchParams.get("path") || "", items: link.info.item.type === "folder" ? GOA_FILES[url.searchParams.get("path") || ""] || [] : [link.info.item] });
        if (parts[2] === "zip-info") return link.info.allow_download ? send(res, 200, zipInfoFor(`/share-links/${parts[1]}`, link.info.item.name)) : send(res, 403, { detail: "The owner turned off downloads for this link." });
        if (parts[2] === "thumb") return send(res, 200, PIXEL, "image/png");
        return send(res, 200, STAND_IN(), "application/pdf");
    }
    if (req.method !== "GET") requests.push({ method: req.method, path: url.pathname, body });
    if (parts[1] === "with-me") return send(res, 200, { shares: WITH_ME });
    if (parts[1] === "mine") {
        const shares = Object.keys(SHARE_VIEWS).filter(isShared).map((id) => {
            const v = shareView(id);
            return { share_id: v.share_id, item: v.item, location: byId(id)?.file_path || "/Home", trashed: false, link: v.link, members: v.members.length, created_at: "2026-11-01T10:00:00Z" };
        });
        return send(res, 200, { shares });
    }
    // The owner's Share dialog: /shares/item/{id}/…
    if (parts[1] === "item") {
        const id = parts[2];
        if (!byId(id)) return send(res, 404, { detail: "Not found." });
        const v = SHARE_VIEWS[id] || (SHARE_VIEWS[id] = { share_id: `sh_${id}`, link: null, members: [] });
        if (parts[3] === "link" && parts[4] === "reset") {
            if (v.link) v.link = { ...v.link, token: `${v.link.token}-new`, downloads: 0 };
        }
        else if (parts[3] === "link") {
            const l = v.link || { enabled: false, token: `tok-${id}`, allow_download: true, expires_at: null, max_downloads: null, downloads: 0 };
            l.enabled = data.enabled !== false;
            if (data.allow_download !== undefined && data.allow_download !== null) l.allow_download = data.allow_download;
            if (data.clear_expiry) l.expires_at = null;
            else if (data.expires_at) l.expires_at = data.expires_at;
            if (data.clear_limit) l.max_downloads = null;
            else if (data.max_downloads) {
                l.max_downloads = data.max_downloads;
                l.downloads = 0;
            }
            v.link = l;
        }
        else if (parts[3] === "members" && req.method === "POST") {
            const who = ACCOUNTS[String(data.who || "").toLowerCase()];
            if (!who) return send(res, 404, { detail: "No TeleStore account has that username or email." });
            v.members = [...v.members.filter((m) => m.user_id !== who.user_id), { ...who, role: data.role || "viewer" }];
        }
        else if (parts[3] === "members" && req.method === "PATCH") v.members = v.members.map((m) => (m.user_id === parts[4] ? { ...m, role: data.role } : m));
        else if (parts[3] === "members" && req.method === "DELETE") v.members = v.members.filter((m) => m.user_id !== parts[4]);
        else if (req.method === "DELETE") {
            v.members = [];
            v.link = v.link ? { ...v.link, enabled: false } : null;
        }
        if (v.link) v.link = { ...v.link, state: linkState(v.link) };
        return send(res, 200, shareView(id));
    }
    // Inside a share you're a member of: /shares/{share_id}/…
    const share = WITH_ME.find((s) => s.share_id === parts[1]);
    if (!share) return send(res, 404, { detail: "This isn't shared with you." });
    const action = parts[2];
    if (action === "browse") {
        const p = url.searchParams.get("path") || "";
        const items = share.item.type === "folder" ? GOA_FILES[p] : [share.item];
        if (!items) return send(res, 404, { detail: "That folder isn't part of this share." });
        return send(res, 200, { share_id: share.share_id, role: share.role, owner: { name: share.owner.name }, root: share.item, path: p, items });
    }
    if (action === "zip-info") return send(res, 200, zipInfoFor(`/shares/${share.share_id}`, share.item.name));
    if (action === "thumb") return send(res, 200, PIXEL, "image/png");
    if (action === "dl") return send(res, 200, STAND_IN(), "application/pdf");
    if (share.role !== "editor") return send(res, 403, { detail: "You can only view this folder." });
    return send(res, 200, { success: true });
};

const listFiles = (url) => {
    const p = (url.searchParams.get("path") || "/Home").replace(/\/+$/, "") || "/Home";
    const under = url.searchParams.get("under");
    // Photos: the backup, or one album (a folder in it); the backup folder itself lists its albums
    const timeline = (f) => !f.photo_trashed && !f.archived;
    const all = p === "photos/favorites" ? photosWith((f) => f.photo_favorite && !f.photo_trashed)
        : p === "photos/locked" ? photosWith(() => true, true)
        : p === "photos/videos" ? photosWith((f) => timeline(f) && /\.(mp4|webm|mkv)$/i.test(f.file_name))
        // Recently added: newest added first (here: the reverse of the timeline)
        : p === "photos/recent" ? photosWith(timeline).reverse()
        : p === "photos/trash" ? photosWith((f) => f.photo_trashed)
        : p === "archive" ? photosWith((f) => f.archived && !f.photo_trashed)
        : p === "all" && url.searchParams.get("album") ? photosWith((f) => !f.photo_trashed && (ALBUMS.find((a) => a.id === url.searchParams.get("album"))?.file_ids || []).includes(f.id))
        : p === "all" && url.searchParams.get("device_folder") ? photosWith((f) => timeline(f) && f.device_folder === url.searchParams.get("device_folder"))
        : p === "all" && under?.startsWith("/Home/TeleStore Photos") ? photosWith((f) => timeline(f) && `${f.file_path}/`.startsWith(`${under}/`))
            : (FOLDERS[p] || []);
    const page = Number(url.searchParams.get("page") || 1);
    // No page size means "All" in the pagination menu
    const size = url.searchParams.has("page_size") ? Number(url.searchParams.get("page_size")) : all.length || 1;
    const items = all.slice((page - 1) * size, page * size).map(withMarks);
    const totalPages = Math.max(1, Math.ceil(all.length / size));
    return { files: items, pagination: { page, page_size: size, total_items: all.length, total_pages: totalPages, start_index: (page - 1) * size + 1, end_index: (page - 1) * size + items.length, has_next: page < totalPages, has_prev: page > 1 } };
};

const MEDIA = { ".mkv": ["sample.webm", "video/webm"], ".mp4": ["sample.webm", "video/webm"], ".webm": ["sample.webm", "video/webm"], ".flac": ["sample.ogg", "audio/ogg"], ".mp3": ["sample.ogg", "audio/ogg"], ".ogg": ["sample.ogg", "audio/ogg"] };

const serveMedia = (req, res, name) => {
    const [fixture, type] = MEDIA[path.extname(name).toLowerCase()];
    const data = fs.readFileSync(path.join(here, "fixtures", fixture));
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    if (!range) {
        res.writeHead(200, { "Content-Type": type, "Content-Length": data.length, "Accept-Ranges": "bytes" });
        return res.end(data);
    }
    const start = Number(range[1] || 0);
    const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
    res.writeHead(206, { "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${data.length}`, "Accept-Ranges": "bytes" });
    res.end(data.subarray(start, end + 1));
};

const mutation = (req, res, url, body) => {
    requests.push({ method: req.method, path: url.pathname, body });
    if (url.pathname === "/files/photos/batch") {
        const data = JSON.parse(body || "{}");
        if (!data.file_ids?.length) return send(res, 400, { detail: "Nothing selected" });
        data.file_ids.forEach((id) => setPhotoFlags(id, data));
        return send(res, 200, { changed: data.file_ids.length });
    }
    const photoMeta = /^\/files\/([^/]+)\/photo-meta$/.exec(url.pathname);
    if (photoMeta && PHOTOS.some((f) => f.id === photoMeta[1])) {
        const data = JSON.parse(body || "{}");
        setPhotoFlags(photoMeta[1], data);
        const f = flagsOf(photoMeta[1]);
        return send(res, 200, { favorite: Boolean(f.photo_favorite), trashed: Boolean(f.photo_trashed), archived: Boolean(f.archived) });
    }
    if (url.pathname === "/files/protection/unlock") {
        const data = JSON.parse(body || "{}");
        if (!data.file_id) return send(res, 422, { detail: "file_id is required" });
        if (data.password !== "right-pass") return send(res, 400, { detail: "Wrong password" });
        UNLOCK = data.file_id;
        return send(res, 200, { unlock_token: "tok-1", expires_in: 120 });
    }
    if (url.pathname === "/files/protect") {
        const data = JSON.parse(body || "{}");
        if (!data.protected) {
            // The pass works for the file it was asked for, once
            if (data.unlock_token !== "tok-1" || UNLOCK !== data.file_id) return send(res, 423, { detail: "Confirm with your password to remove the protection." });
            UNLOCK = null;
        }
        if (data.protected) PROTECTED.add(data.file_id);
        else PROTECTED.delete(data.file_id);
        return send(res, 200, { protected: Boolean(data.protected) });
    }
    if (url.pathname === "/files/color") {
        const data = JSON.parse(body || "{}");
        COLORS[data.file_id] = data.color || null;
        return send(res, 200, { color: data.color || null });
    }
    if (url.pathname === "/files/trash" || url.pathname === "/files/delete") {
        const data = JSON.parse(body || "{}");
        const reason = lockedReason(byId(data.file_id));
        if (reason) return send(res, 423, { detail: reason });
    }
    if (url.pathname === "/files/trash/empty") {
        const kept = FOLDERS["/trash"].filter((f) => PROTECTED.has(f.id)).length;
        return send(res, 200, { message: "Trash emptied", kept });
    }
    if (url.pathname === "/user/notifications/read") {
        const data = JSON.parse(body || "{}");
        NOTIFICATIONS.forEach((n) => { if (data.all || (data.ids || []).includes(n.id)) n.read = true; });
        return send(res, 200, { unread: notificationsJson().unread });
    }
    if (url.pathname === "/auth/devices/sign-out-others") {
        const count = DEVICES.filter((d) => !d.current).length;
        DEVICES.splice(0, DEVICES.length, ...DEVICES.filter((d) => d.current));
        return send(res, 200, { signed_out: count });
    }
    if (url.pathname.startsWith("/auth/devices/") && req.method === "DELETE") {
        const at = DEVICES.findIndex((d) => d.id === decodeURIComponent(url.pathname.split("/").pop()));
        if (at < 0) return send(res, 404, { detail: "That device is already signed out." });
        DEVICES.splice(at, 1);
        return send(res, 200, { message: "Signed out." });
    }
    if (url.pathname === "/auth/login") {
        return body.includes('"password":"wrong"') ? send(res, 401, { detail: "Incorrect username or password" }) : send(res, 200, { message: "Login successful", username: "admin", auth_token: "test-token" });
    }
    if (url.pathname === "/auth/forgot-password/request") {
        return send(res, 200, { message: "If that account has an email address, we've sent a 6-digit code to it." });
    }
    if (url.pathname === "/transfers/remote/instagram/preview") {
        return body.includes("/p/MISSING")
            ? send(res, 400, { detail: "This post is private or was removed." })
            : send(res, 200, { shortcode: "ABCdef12345", owner: "nasa", caption: "Earth from orbit", thumbnail: null, items: [{ index: 1, is_video: false }, { index: 2, is_video: true }] });
    }
    // Chunked uploads: 2-byte chunks sent as raw PUT bodies. The first time chunk 1 arrives the
    // server says "disk buffer full, try again in a second" (429). Continuing an upload after a
    // reload: init with resume_upload_id "up-old" says chunk 0 is already there.
    if (url.pathname === "/files/upload/init") {
        uploadState.sentOne = false;
        const resumed = body.includes('"resume_upload_id":"up-old"');
        return send(res, 200, { upload_id: resumed ? "up-old" : "up1", chunk_size: 2, part_max_size: 1950 * 1024 * 1024, received: resumed ? [0] : [], resumed });
    }
    const chunkPut = /^\/files\/upload\/chunk\/([^/]+)\/(\d+)$/.exec(url.pathname);
    if (chunkPut) {
        const index = Number(chunkPut[2]);
        if (index === 1 && !uploadState.sentOne) {
            uploadState.sentOne = true;
            res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
            return res.end(JSON.stringify({ detail: "Waiting for earlier parts", retry_after: 1 }));
        }
        return send(res, 200, { status: "ok", chunk_index: index });
    }
    if (url.pathname === "/files/upload/complete") {
        return send(res, 200, { status: "completed", file: { id: "new1", file_name: "notes.txt" } });
    }
    if (url.pathname === "/transfers/remote/media/preview") {
        if (body.includes("127.0.0.1"))
            return send(res, 400, { detail: "Links to private or local network addresses can't be downloaded." });
        if (body.includes("playlist"))
            return send(res, 200, { kind: "playlist", title: "Road trip", uploader: "Yash", site: "YoutubeTab", count: 3, thumbnail: null,
                entries: [{ index: 1, title: "Song one", duration: 201 }, { index: 2, title: "Song two", duration: 185 }, { index: 3, title: "Song three", duration: 3725 }] });
        if (body.includes("facebook.com"))
            return send(res, 200, { kind: "video", title: "How to Share With Just Friends", uploader: "Facebook", site: "Facebook", duration: 47, count: 1, thumbnail: null,
                options: { video: [{ value: "fmt:hd", label: "HD", size: 0 }, { value: "fmt:sd", label: "SD", size: 0 }], audio: [] },
                entries: [{ index: 1, title: "How to Share With Just Friends", duration: 47 }] });
        return send(res, 200, { kind: "video", title: "Never Gonna Give You Up", uploader: "Rick Astley", site: "Youtube", duration: 213, count: 1, thumbnail: null,
            options: {
                video: [2160, 1440, 1080, 720, 480, 360, 240, 144].map((h) => ({ value: String(h), height: h, fps: 25, hdr: false, size: h * 110_000 })),
                audio: [{ id: "140", codec: "AAC", abr: 130, size: 3_449_447 }, { id: "251", codec: "Opus", abr: 129, size: 3_433_755 }, { id: "249", codec: "Opus", abr: 46, size: 1_231_355 }],
            },
            entries: [{ index: 1, title: "Never Gonna Give You Up", duration: 213 }] });
    }
    if (url.pathname === "/transfers/remote/media/cookies" && req.method === "POST") {
        return send(res, 200, { version: "2026.10.21", builtin_version: "2026.10.21", updated: false, has_cookies: true, cookie_sites: ["youtube.com"], cookies_updated_at: "2026-10-22T10:00:00Z", youtube_sign_in: "signed_in", pot_helper: true });
    }
    if (url.pathname === "/transfers/remote/media/update") {
        return send(res, 200, { version: "2026.11.03", builtin_version: "2026.10.21", updated: true, has_cookies: false, cookie_sites: [], youtube_sign_in: null, pot_helper: true });
    }
    if (url.pathname === "/transfers/remote/media/syncs/sync_1/check") {
        return send(res, 200, { new: 3, sync: {} });
    }
    if (url.pathname === "/transfers/remote/media") {
        return send(res, 200, { success: true, message: "Downloading 2 video files.", count: 2, tasks: [] });
    }
    if (url.pathname === "/transfers/remote/instagram/session/browser") {
        return send(res, 200, { connected: true, username: "spare.account" });
    }
    if (url.pathname === "/transfers/remote/instagram") {
        return send(res, 200, { success: true, message: "Importing 2 items from @nasa.", count: 2, tasks: [] });
    }
    if (url.pathname === "/transfers/remote/retry-failed") {
        const group = GROUP_FILES[JSON.parse(body || "{}").group_id];
        if (!group) return send(res, 404, { detail: "Folder transfer not found." });
        const n = group.files.filter((t) => t.status === "failed").length;
        return send(res, 200, { success: true, retried_count: n, message: `Retrying ${n} failed file(s).` });
    }
    if (url.pathname === "/vault/unlock") {
        return send(res, 429, { detail: "Too many wrong attempts. Try again in 1 minute." }, "application/json");
    }
    const machine = /^\/worker\/machines\/([^/]+)\/(pause|resume)$/.exec(url.pathname);
    if (machine) {
        const m = MACHINES.find((x) => x.worker_id === decodeURIComponent(machine[1]));
        const stopNow = machine[2] === "pause" && JSON.parse(body || "{}").stop_now === true;
        const handedBack = stopNow ? m.running : 0;
        m.paused = machine[2] === "pause";
        if (stopNow) m.running = 0;
        return send(res, 200, m.paused ? { paused: true, handed_back: handedBack } : { paused: false });
    }
    if (url.pathname === "/system/settings" && req.method === "PUT") {
        SERVER = { ...SERVER, ...JSON.parse(body || "{}") };
        return send(res, 200, SERVER);
    }
    if (url.pathname === "/user" && req.method === "POST") {
        const data = JSON.parse(body || "{}");
        return send(res, 200, { id: "u9", username: data.username, email: data.email, active: true, can_upload: data.can_upload !== false, has_telegram: false, has_index_chat: false, user_type: "local", created_at: "2026-10-21" });
    }
    send(res, 200, { success: true });
};

resetShares();

http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
        if (url.pathname === "/__requests") {
            if (req.method === "DELETE") {
                requests.length = 0;
                resetPlaylists();
                resetNotifications();
                resetDevices();
                resetProtection();
                resetShares();
                PHOTO_FLAGS.clear();
                resetLocked();
                ALBUMS = freshAlbums();
                UNLOCK = null;
                SERVER = { archives_enabled: true, cloud_enabled: false };
                MACHINES = freshMachines();
            }
            return send(res, 200, requests);
        }
        if (url.pathname.startsWith("/shares/") || url.pathname.startsWith("/share-links/")) return shareRoute(req, res, url, body);
        if (url.pathname.startsWith("/photos/locked/")) return lockedRoute(req, res, url, body);
        if (url.pathname.startsWith("/photos/albums")) return albumsRoute(req, res, url, body);
        // Places map: two photos with a place (around Ahmedabad), none still being read
        if (url.pathname === "/photos/places") {
            const at = { ph1: [23.0225, 72.5714], ph3: [23.0301, 72.5802] };
            return send(res, 200, { places: PHOTOS.filter((p) => at[p.id]).map((p) => ({ ...p, latitude: at[p.id][0], longitude: at[p.id][1] })), reading: 0 });
        }
        if (url.pathname === "/files" && url.searchParams.get("path") === "photos/locked" && !LOCKED.unlocked) return send(res, 403, { detail: "Unlock your Locked folder first." });
        if (url.pathname.startsWith("/files/playlists")) {
            if (req.method !== "GET") requests.push({ method: req.method, path: url.pathname, body });
            return playlistRoute(req, res, url, body);
        }
        if (req.method !== "GET" && req.method !== "HEAD") return mutation(req, res, url, body);
        if (ROUTES[url.pathname]) return send(res, 200, ROUTES[url.pathname]);
        if (url.pathname === "/files") return send(res, 200, listFiles(url));
        if (url.pathname === "/user/notifications") return send(res, 200, notificationsJson());
        if (url.pathname === "/system/settings") return send(res, 200, SERVER);
        if (url.pathname === "/user/features") return send(res, 200, { archives: SERVER.archives_enabled, cloud: true, is_owner: true });
        if (url.pathname === "/worker/machines") return send(res, 200, { machines: MACHINES });
        const groupPage = /^\/transfers\/remote\/groups\/([^/]+)\/tasks$/.exec(url.pathname);
        if (groupPage) {
            requests.push({ method: req.method, path: url.pathname, body: url.search });
            const page = groupTasks(decodeURIComponent(groupPage[1]), url);
            return page ? send(res, 200, page) : send(res, 404, { detail: "Folder transfer not found." });
        }
        const photoInfo = /^\/files\/([^/]+)\/photo-info$/.exec(url.pathname);
        if (photoInfo) return PHOTO_INFO[photoInfo[1]] ? send(res, 200, PHOTO_INFO[photoInfo[1]]) : send(res, 422, { detail: "Not an image" });
        if (url.pathname === "/auth/devices") return send(res, 200, { devices: DEVICES });
        if (/^\/files\/(preview|thumbnail)\//.test(url.pathname)) {
            requests.push({ method: req.method, path: url.pathname, body: "" });
            return send(res, 200, PIXEL, "image/png");
        }
        // A 300 MB file: HEAD reports its size; the browser download gets a small stand-in body
        if (decodeURIComponent(url.pathname) === "/dl/huge-backup.zip") {
            requests.push({ method: req.method, path: url.pathname, body: url.search });
            if (req.method === "HEAD") {
                res.writeHead(200, { "Content-Length": 300 * 1024 * 1024, "Content-Type": "application/zip", "ETag": '"u9-300"' });
                return res.end();
            }
            return send(res, 200, Buffer.from("stand-in"), "application/zip");
        }
        const ext = path.extname(url.pathname).toLowerCase();
        if (MEDIA[ext] && !url.pathname.startsWith("/assets/")) return serveMedia(req, res, url.pathname);
        // Documents and archives: a small stand-in body (saving offline reads it)
        if (url.pathname.startsWith("/dl/") && /\.(pdf|txt|zip)$/i.test(decodeURIComponent(url.pathname))) {
            requests.push({ method: req.method, path: url.pathname, body: url.search });
            return send(res, 200, Buffer.from("TeleStore stand-in file\n".repeat(64)), "application/pdf");
        }
        const filePath = path.join(DIST, decodeURIComponent(url.pathname));
        if (filePath.startsWith(DIST) && url.pathname !== "/" && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".json": "application/json", ".woff2": "font/woff2", ".mjs": "text/javascript" };
            return send(res, 200, fs.readFileSync(filePath), types[ext] || "application/octet-stream");
        }
        if (url.pathname.startsWith("/assets/") || path.basename(url.pathname).includes(".")) return send(res, 404, { detail: "not found" });
        if ((req.headers.accept || "").includes("text/html") || url.pathname === "/") return send(res, 200, fs.readFileSync(path.join(DIST, "index.html")), "text/html");
        send(res, 200, {});
    });
}).listen(PORT, "127.0.0.1", () => console.log(`mock backend on http://127.0.0.1:${PORT}`));
