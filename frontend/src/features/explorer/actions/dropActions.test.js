import { beforeEach, describe, expect, it, vi } from "vitest";

const { toast, transferCloudInternal } = vi.hoisted(() => ({
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), loading: vi.fn(() => 1), dismiss: vi.fn() },
    transferCloudInternal: vi.fn(async () => ({})),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/api", () => ({ api: { transferCloudInternal } }));
import { createDropActions, placeOfFolder, whyNotMove } from "./dropActions";
import { describePlace, whyNotHere } from "../lib/explorerPlace";

const home = describePlace({ path: ["Home"], filter: "all" });
const movies = describePlace({ path: ["Home", "Movies"], filter: "all" });
const vault = describePlace({ path: ["Private Vault", "Tax"], filter: "vault" });
const drive = (id, account = "a1") => describePlace({ path: ["My Drive", id], filter: `cloud:${account}:${id}` });
const file = { id: "1", name: "a.txt", type: "file", file_path: "/Home" };

beforeEach(() => vi.clearAllMocks());

describe("what a place is", () => {
    it("gives each folder the path the server knows", () => {
        const api = (path, filter = null) => describePlace({ path, filter }).apiPath;
        expect(api(["Home"])).toBe("/Home");
        expect(api(["Home", "Movies", "Old"])).toBe("/Home/Movies/Old");
        expect(api(["Home", "Trash"])).toBe("/trash");
        expect(api(["Home", "Starred"])).toBe("/starred");
        expect(api(["Home", "Starred", "Work"])).toBe("/Home/Work");
        expect(api(["Home", "Telegram Inbox"])).toBe("/inbox");
        expect(api(["Private Vault"])).toBe("/Vault");
        expect(api(["Private Vault", "Tax"])).toBe("/Vault/Tax");
        expect(drive("work")).toMatchObject({ apiPath: "/cloud/a1", accountId: "a1", folderId: "work", isCloud: true });
    });
    it("knows where nothing can be added", () => {
        expect(whyNotHere(movies)).toBeNull();
        expect(whyNotHere(drive("work"))).toBeNull();
        for (const path of [["Home", "Trash"], ["Home", "Starred"], ["Home", "Telegram Inbox"]]) expect(whyNotHere(describePlace({ path, filter: null }))).toBeTruthy();
        expect(whyNotHere(drive("root"))).toBeTruthy();
    });
});

describe("where items may go", () => {
    it("not between the vault, Drive accounts, and normal folders", () => {
        expect(whyNotMove([file], home, movies)).toBeNull();
        expect(whyNotMove([file], home, vault)).toMatch(/vault/);
        expect(whyNotMove([file], vault, home)).toMatch(/vault/);
        expect(whyNotMove([file], vault, vault)).toBeNull();
        expect(whyNotMove([file], home, drive("work"))).toMatch(/Copy and paste/);
        expect(whyNotMove([file], drive("work"), drive("work", "a2"))).toMatch(/two Google Drive accounts/);
        expect(whyNotMove([{ ...file, trashed: true }], home, movies)).toMatch(/Trash/);
    });
});

describe("dropping", () => {
    const setup = (moveItem = vi.fn(async () => true)) => {
        const onMoved = vi.fn();
        return { moveItem, onMoved, drop: createDropActions({ moveItem, onMoved }) };
    };
    it("moves every item, and says how many", async () => {
        const { drop, moveItem, onMoved } = setup();
        await drop([file, { ...file, id: "2", name: "b.txt" }], home, movies);
        expect(moveItem.mock.calls.map((c) => [c[0].id, c[1]])).toEqual([["1", "/Home/Movies"], ["2", "/Home/Movies"]]);
        expect(toast.success).toHaveBeenCalledWith("Moved 2 items to Movies");
        expect(onMoved).toHaveBeenCalledOnce();
    });
    it("tells what failed", async () => {
        const { drop } = setup(vi.fn(async (it) => {
            if (it.id === "2") throw new Error("It is protected");
        }));
        await drop([file, { ...file, id: "2", name: "b.txt" }], home, movies);
        expect(toast.success).toHaveBeenCalledWith('Moved "a.txt" to Movies');
        expect(toast.error).toHaveBeenCalledWith("1 item couldn't be moved: It is protected");
    });
    it("never puts a folder inside itself, and is silent where the items already are", async () => {
        const { drop, moveItem } = setup();
        const folder = { id: "9", name: "Movies", type: "folder", file_path: "/Home" };
        await drop([folder], home, describePlace({ path: ["Home", "Movies", "Old"], filter: "all" }));
        expect(toast.info).toHaveBeenCalledWith("A folder can't be moved into itself");
        toast.info.mockClear();
        await drop([file], home, home, { quiet: true });
        expect(moveItem).not.toHaveBeenCalled();
        expect(toast.info).not.toHaveBeenCalled();
    });
    it("uses a folder tile's real parent, also when it is shown in Starred", () => {
        const starred = describePlace({ path: ["Home", "Starred"], filter: "starred" });
        const target = placeOfFolder({ id: "5", name: "Work", type: "folder", file_path: "/Home/Projects" }, starred);
        expect(target.apiPath).toBe("/Home/Projects/Work");
        expect(whyNotMove([file], starred, target)).toBeNull();
    });
    it("moves inside Google Drive in one request", async () => {
        const { drop } = setup();
        await drop([{ id: "x", name: "x", type: "file" }, { id: "y", name: "y", type: "file" }], drive("my_drive"), drive("work"));
        expect(transferCloudInternal).toHaveBeenCalledWith("a1", ["x", "y"], "work", "cut");
        await drop([{ id: "x", name: "x", type: "file" }], drive("work"), drive("work"));
        expect(toast.info).toHaveBeenCalledWith("Already in that folder");
    });
});
