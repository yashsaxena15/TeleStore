// What a Files location is (a normal folder, Trash, the vault, a Drive folder…), worked out from
// its path and section. Used for the folder on screen and for the folders open in other tabs.

const VIRTUAL_DRIVE = ["root", "google_drive", "trash", "starred", "shared_with_me"];
const SECTIONS = { "Telegram Inbox": "inbox", Starred: "starred", Trash: "trash", "Private Vault": "vault", Vault: "vault" };

/** The sidebar section a folder path belongs to. */
export const sectionOfPath = (path) => (SECTIONS[path[0]] === "vault" ? "vault" : SECTIONS[path[path.length - 1]] || "all");

const cleanPath = (segments) => {
    // Inside a folder opened from Starred, "Starred" is not part of the real path
    const cleaned = segments.filter((seg, i) => !(seg === "Starred" && i === 1 && segments.length > 2));
    return `/${cleaned.join("/")}`;
};

export function describePlace({ path, filter }) {
    const section = filter || sectionOfPath(path);
    const folder = path[path.length - 1] || "Home";
    const isCloud = section.startsWith("cloud:");
    const [, accountId = "", folderId = "root"] = isCloud ? section.split(":") : [];
    const isTrash = section === "trash" || folder === "Trash";
    const isStarred = section === "starred" || folder === "Starred";
    const isInbox = section === "inbox" || folder === "Telegram Inbox";
    const isVault = section === "vault" || folder === "Private Vault" || path[0] === "Private Vault" || path[0] === "Vault";
    const apiPath = isTrash ? "/trash"
        : isStarred && folder === "Starred" ? "/starred"
            : isInbox && folder === "Telegram Inbox" ? "/inbox"
                : isVault ? ["/Vault", ...path.slice(1)].join("/")
                    : isCloud ? `/cloud/${accountId}`
                        : cleanPath(path);
    return {
        folder, apiPath, isCloud, isStarred, isInbox, isVault, isTrash,
        accountId: isCloud ? accountId : "",
        folderId: isCloud ? folderId || "root" : "root",
        isAnyTrash: isTrash || (isCloud && folderId === "trash"),
    };
}

/** Why nothing can be added to a place (uploads, new folders, dropped items), or null when it can. */
export function whyNotHere(place) {
    if (place.isInbox) return "Telegram Inbox only holds files that arrive from Telegram. Open Home or a folder to add files.";
    if (place.isAnyTrash) return "You can't add files to Trash. Open Home or a folder first.";
    if (place.apiPath === "/starred" || place.folder === "Starred") return "Starred only lists starred items. Open Home or a folder to add files.";
    if (place.isCloud && VIRTUAL_DRIVE.includes(place.folderId)) return "Open My Drive, or a folder inside it, to add files.";
    return null;
}
