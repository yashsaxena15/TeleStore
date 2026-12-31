// Addresses for a photo or video in Photos: the copy saved offline in this browser when there is
// one, else the server's stream (the same rule as the explorer's openItem).
import { getApiBaseUrl } from "@/lib/api";
import { offlineUrlSync } from "@/features/offline/offlineStore";
import { downloadManager } from "@/features/transfers/downloadManager";

export function mediaUrl(item) {
    const local = offlineUrlSync(item.id);
    if (local) return local;
    const token = typeof window !== "undefined" ? localStorage.getItem("auth_token") : null;
    const params = new URLSearchParams();
    if (token) params.set("token", token);
    params.set("inline", "1");
    if (item.id) params.set("file_id", item.id);
    if (item.file_path) params.set("path", item.file_path);
    return `${getApiBaseUrl() || ""}/dl/${encodeURIComponent(item.name)}?${params}`;
}

/** Downloads [item] (one file); it shows in Transfers. */
export function downloadItem(item) {
    downloadManager.addDownload(`${getApiBaseUrl() || ""}/dl/${encodeURIComponent(item.name)}?${new URLSearchParams({ file_id: item.id })}`, item.name, item);
}
