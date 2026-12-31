// Dropping dragged items somewhere: a folder tile, the open folder, another tab or the sidebar.
import { toast } from "sonner";
import { api } from "@/lib/api";
import { planMove } from "../lib/explorerItems";
import { whyNotHere } from "../lib/explorerPlace";
import { TRASH_MOVE_MESSAGE } from "./batchActions";

const driveId = (item) => item.cloud_file_id || item.id;
const realFolder = (id) => (id === "my_drive" ? "root" : id);

/** The place a folder tile stands for, given the place it is shown in. */
export function placeOfFolder(folder, shownIn) {
    if (shownIn.isCloud)
        return { ...shownIn, folder: folder.name, folderId: driveId(folder), isTrash: false, isAnyTrash: Boolean(folder.trashed), blocked: folder.is_virtual ? "Items can't be moved into this folder." : null };
    const parent = (folder.file_path || shownIn.apiPath || "/Home").replace(/\/+$/, "");
    const apiPath = `${parent}/${folder.name}`.replace(/\/+/g, "/");
    return { ...shownIn, folder: folder.name, apiPath, isStarred: false, isInbox: false, isTrash: Boolean(folder.trashed), isAnyTrash: Boolean(folder.trashed), isVault: apiPath.startsWith("/Vault/") };
}

/** Why `items` can't be moved to `target`, or null. */
export function whyNotMove(items, source, target) {
    if (source.isAnyTrash || target.isTrash || items.some((it) => it.trashed)) return TRASH_MOVE_MESSAGE;
    if (target.blocked) return target.blocked;
    if (source.isCloud !== target.isCloud) return "Items can't be dragged between Google Drive and TeleStore. Copy and paste them instead.";
    if (source.isCloud && source.accountId !== target.accountId) return "Items can't be dragged between two Google Drive accounts.";
    if (source.isVault !== target.isVault) return source.isVault
        ? "To take items out of the vault, use “Move to Home” in their menu."
        : "To put items in the vault, use “Move to Private Vault” in their menu.";
    return whyNotHere(target);
}

export function createDropActions({ moveItem, onMoved }) {
    const report = (names, target, failed) => {
        if (names.length) toast.success(`Moved ${names.length === 1 ? `"${names[0]}"` : `${names.length} items`} to ${target.folder}`);
        if (failed.length) toast.error(failed.length === 1 && !names.length ? failed[0] : `${failed.length} item${failed.length === 1 ? "" : "s"} couldn't be moved: ${failed[0]}`);
        if (names.length) onMoved();
    };
    /** `quiet`: letting go over the folder the items are already in is not worth a message. */
    return async function dropItems(items, source, target, { quiet = false } = {}) {
        if (!items.length) return;
        const samePlace = source.apiPath === target.apiPath && source.folderId === target.folderId;
        if (samePlace && quiet) return;
        const reason = whyNotMove(items, source, target);
        if (reason) return void toast.error(reason);
        if (target.isCloud) {
            const folderId = realFolder(target.folderId);
            const moving = items.filter((it) => driveId(it) && driveId(it) !== folderId);
            if (!moving.length || realFolder(source.folderId) === folderId) return void toast.info(moving.length ? "Already in that folder" : "A folder can't be moved into itself");
            const loading = toast.loading(`Moving ${moving.length === 1 ? `"${moving[0].name}"` : `${moving.length} items`}…`);
            try {
                await api.transferCloudInternal(target.accountId, moving.map(driveId), folderId, "cut");
                report(moving.map((it) => it.name), target, []);
            }
            catch (err) {
                toast.error(err.message || "Couldn't move the items in Google Drive");
            }
            finally {
                toast.dismiss(loading);
            }
            return;
        }
        const { moves, skipped } = planMove(items, target.apiPath, { fallbackPath: source.apiPath });
        if (!moves.length) return void toast.info(skipped.some((s) => s.reason === "into-itself") ? "A folder can't be moved into itself" : "Already in that folder");
        const results = await Promise.allSettled(moves.map(({ item }) => moveItem(item, target.apiPath, item.file_path || source.apiPath)));
        report(moves.filter((_, i) => results[i].status === "fulfilled").map((m) => m.item.name), target, results.filter((r) => r.status === "rejected").map((r) => r.reason?.message || "unknown error"));
    };
}
