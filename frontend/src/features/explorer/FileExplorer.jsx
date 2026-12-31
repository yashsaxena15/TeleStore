import { useState, useEffect, useMemo, useRef, lazy, Suspense } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { useFiles } from "@/features/explorer/hooks/useFiles";
import { useFileOperations } from "@/features/explorer/hooks/useFileOperations";
import { toast } from "sonner";
import { Sidebar } from "@/components/layout/Sidebar";
import { MobileNav } from "@/components/layout/MobileNav";
import { Dock } from "@/components/layout/dock/Dock";
import { CommandPalette } from "@/components/layout/CommandPalette";
import { ErrorBoundary } from "@/components/feedback/ErrorBoundary";
import authService from "@/features/auth/authService";
import { hasSavedLogins, savedLogin } from "@/features/telegram/telegramLogins";
import { TopBar } from "@/components/layout/TopBar";
import { FileGrid } from "./FileGrid";
import { FilePagination } from "./FilePagination";
import { DeleteDialog } from "@/features/explorer/dialogs/DeleteDialog";
import { NewFolderDialog } from "@/features/explorer/dialogs/NewFolderDialog";
import { api } from "@/lib/api";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, } from "@/components/ui/alert-dialog";
import logger from "@/lib/logger";
import { SectionStatus } from "./SectionStatus";
import { getSection } from "./lib/explorerItems";
import { useIsMobile } from "@/hooks/use-mobile";
import { settingsUrl } from "@/features/settings/settingsTabs";
import { useFeatures } from "@/features/settings/useFeatures";
import { explorerUrl, pathFromUrl, segmentsFromFilePath, viewFromPathname } from "./lib/explorerRoutes";
import { countByType, filterAndSortItems, mapCloudItems } from "./lib/itemFilters";
import { describePlace, sectionOfPath, whyNotHere } from "./lib/explorerPlace";
import { getDrag, isItemDrag } from "./lib/dragStore";
import { createDropActions, placeOfFolder } from "./actions/dropActions";
import { createUploadActions } from "./actions/uploadActions";
import { TabBar } from "@/features/tabs/TabBar";
import { forgetTabs, useTabs } from "@/features/tabs/useTabs";
import { filesOf, HOME, MAX_TABS, placeOf, viewOf } from "@/features/tabs/tabsModel";
import { createClipboardActions } from "./actions/clipboardActions";
import { createBatchActions } from "./actions/batchActions";
import { useVaultSession } from "./hooks/useVaultSession";
import { createItemActions } from "./actions/itemActions";
import { useExplorerHistory } from "./hooks/useExplorerHistory";
import { followTarget, useMarkNotificationsRead, useNotificationPoller } from "@/features/notifications/useNotifications";
import { loadOffline, offlineSupported, syncOfflineFolders } from "@/features/offline/offlineStore";
import { NEW_ITEM_GROUPS } from "@/components/layout/shellActions";
import { Info, Link2 } from "lucide-react";

// Pages fade in (same feel as before, without a motion library)
// Leeches, video and Instagram downloads and Google Drive use the server's bandwidth: the owner allows them per user
const CLOUD_OFF = "Cloud features are turned off for your account. Ask the owner to allow them (Settings › Users).";
const PAGE_CLASS = "flex-1 flex flex-col h-full min-h-0 overflow-hidden animate-in fade-in slide-in-from-bottom-2 duration-300";

// Page panels are split into their own chunks and load when first shown
// Pages and dialogs that are not needed on first load arrive when they are opened
const Transfers = lazy(() => import("@/features/transfers/Transfers"));
const ConnectCloudModal = lazy(() => import("@/features/cloud/ConnectCloudModal").then((m) => ({ default: m.ConnectCloudModal })));
const FolderDownloadDialog = lazy(() => import("@/features/explorer/dialogs/FolderDownloadDialog").then((m) => ({ default: m.FolderDownloadDialog })));
const LogoutDialog = lazy(() => import("@/features/telegram/LogoutDialog").then((m) => ({ default: m.LogoutDialog })));
const WebDAVMountDialog = lazy(() => import("@/features/cloud/WebDAVMountDialog").then((m) => ({ default: m.WebDAVMountDialog })));
const VaultModal = lazy(() => import("@/features/vault/VaultModal").then((m) => ({ default: m.VaultModal })));
const RemoteDownloadDialog = lazy(() => import("@/features/cloud/RemoteDownloadDialog").then((m) => ({ default: m.RemoteDownloadDialog })));
const MediaDownloadDialog = lazy(() => import("@/features/cloud/MediaDownloadDialog").then((m) => ({ default: m.MediaDownloadDialog })));
const InstagramImportDialog = lazy(() => import("@/features/cloud/InstagramImportDialog").then((m) => ({ default: m.InstagramImportDialog })));
// Mounts a lazy dialog only while it is open
const WhenOpen = ({ open, children }) => (open ? <Suspense fallback={null}>{children}</Suspense> : null);
const SettingsContent = lazy(() => import("@/features/settings/SettingsContent").then((m) => ({ default: m.SettingsContent })));
const PlaylistsPage = lazy(() => import("@/features/playlists/PlaylistsPage").then((m) => ({ default: m.PlaylistsPage })));
const AddToPlaylistDialog = lazy(() => import("@/features/playlists/AddToPlaylistDialog").then((m) => ({ default: m.AddToPlaylistDialog })));
const PhotosPage = lazy(() => import("@/features/photos/PhotosPage").then((m) => ({ default: m.PhotosPage })));
const OfflinePage = lazy(() => import("@/features/offline/OfflinePage").then((m) => ({ default: m.OfflinePage })));
const SharedWithMePage = lazy(() => import("@/features/sharing/SharedWithMePage").then((m) => ({ default: m.SharedWithMePage })));
const SharedByMePage = lazy(() => import("@/features/sharing/SharedByMePage").then((m) => ({ default: m.SharedByMePage })));
const ShareDialog = lazy(() => import("@/features/sharing/ShareDialog").then((m) => ({ default: m.ShareDialog })));
const StorageAnalyticsContent = lazy(() => import("@/features/storage/StorageAnalyticsContent").then((m) => ({ default: m.StorageAnalyticsContent })));
const PanelLoading = () => (<div className="flex flex-1 items-center justify-center p-10 text-sm text-muted-foreground">Loading…</div>);
export const FileExplorer = () => {
    const navigate = useNavigate(); // Add navigate hook
    const tabs = useTabs();
    const [currentPath, setCurrentPath] = useState(() => {
        // The open tab's folder; a page like Settings, or the plain address, falls back to the last folder
        const { pathname, state } = tabs.location;
        if (state.explorer)
            return state.explorer.path;
        if (pathname !== "/" && viewFromPathname(pathname) === "files")
            return pathFromUrl(pathname);
        const savedPath = localStorage.getItem('fileExplorerPath');
        if (savedPath) {
            try {
                const parsedPath = JSON.parse(savedPath);
                if (Array.isArray(parsedPath)) {
                    return parsedPath;
                }
            }
            catch (e) {
                logger.error('Failed to parse saved path', e);
            }
        }
        return ["Home"];
    });
    const queryClient = useQueryClient();
    const isMobile = useIsMobile();
    // Details pane: remembered on desktop; on phones it is a sheet opened per item
    const [detailsPinned, setDetailsPinned] = useState(() => {
        try {
            return localStorage.getItem("telestore.detailsPane") === "1";
        }
        catch {
            return false;
        }
    });
    const [detailsSheetOpen, setDetailsSheetOpen] = useState(false);
    const detailsOpen = isMobile ? detailsSheetOpen : detailsPinned;
    const setDetailsOpen = (open) => {
        if (isMobile) {
            setDetailsSheetOpen(open);
            return;
        }
        setDetailsPinned(open);
        try {
            localStorage.setItem("telestore.detailsPane", open ? "1" : "0");
        }
        catch {
            // storage unavailable; the pane still toggles for this session
        }
    };
    const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
        try {
            return localStorage.getItem("telestore.sidebarCollapsed") === "1";
        }
        catch {
            return false;
        }
    });
    useEffect(() => {
        try {
            localStorage.setItem("telestore.sidebarCollapsed", sidebarCollapsed ? "1" : "0");
        }
        catch {
            // Storage blocked (private mode): collapse state just isn't remembered
        }
    }, [sidebarCollapsed]);
    const [paletteOpen, setPaletteOpen] = useState(false);
    const [connectDriveOpen, setConnectDriveOpen] = useState(false);
    // Upload requests from the New menu / command palette; FileGrid opens the file picker for each new nonce
    const [uploadRequest, setUploadRequest] = useState(null);
    const [emptyTrashDialogOpen, setEmptyTrashDialogOpen] = useState(false); // State to confirm empty trash
    const [isEmptyingTrash, setIsEmptyingTrash] = useState(false);
    const [searchQuery, setSearchQuery] = useState("");
    const [viewMode, setViewMode] = useState("grid");
    const [selectedFilter, setSelectedFilter] = useState(tabs.location.state.explorer?.filter || "all");
    const [newFolderDialogOpen, setNewFolderDialogOpen] = useState(false);
    const [deleteDialog, setDeleteDialog] = useState(null);
    const [renamingItem, setRenamingItem] = useState(null);
    const [folderDownloadInfo, setFolderDownloadInfo] = useState(null);
    const [showWebDAVDialog, setShowWebDAVDialog] = useState(false);
    const [logoutOpen, setLogoutOpen] = useState(false);
    const logOut = () => Promise.resolve(authService.logout()).catch(() => { }).finally(() => {
        navigate("/login");
        // After this page is gone, so it can't save them again
        setTimeout(forgetTabs);
    });
    // With a Telegram sign-in saved in this browser, "Log out" first asks whether to keep it
    const askLogOut = async () => {
        if (!hasSavedLogins()) return logOut();
        const user = await authService.getCurrentUser().catch(() => null);
        if (user && !savedLogin(user.telegramUserId)) return logOut();
        setLogoutOpen(true);
    };
    const [showVaultModal, setShowVaultModal] = useState(false);
    const [userEmail, setUserEmail] = useState("");
    const [username, setUsername] = useState("");
    const [remoteDownloadOpen, setRemoteDownloadOpen] = useState(false);
    const [instagramOpen, setInstagramOpen] = useState(false);
    const [mediaOpen, setMediaOpen] = useState(false);
    // The signed-in user's email (vault setup) and username (WebDAV details)
    useEffect(() => {
        api.fetchUserProfile().then(p => {
            if (p && p.email)
                setUserEmail(p.email);
            if (p && p.username)
                setUsername(p.username);
        }).catch(() => { });
    }, []);
    // Listen for showWebDAVMount custom events
    useEffect(() => {
        const handleOpenWebDAV = () => setShowWebDAVDialog(true);
        window.addEventListener('showWebDAVMount', handleOpenWebDAV);
        return () => window.removeEventListener('showWebDAVMount', handleOpenWebDAV);
    }, []);
    // Save currentPath to localStorage whenever it changes
    useEffect(() => {
        localStorage.setItem('fileExplorerPath', JSON.stringify(currentPath));
    }, [currentPath]);
    // Log when the component mounts
    useEffect(() => {
        logger.info("FileExplorer component mounted", { currentPath, location: window.location.pathname });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- log once on mount
    }, []);
    // Refresh files when component mounts and user is at Home path
    useEffect(() => {
        if (currentPath.length === 1 && currentPath[0] === "Home") {
            // Trigger a refresh to ensure default folders are visible
            refetch();
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh once on mount
    }, []);
    // Where we are: a normal folder, Trash, the vault, a Drive folder…
    const place = describePlace({ path: currentPath, filter: selectedFilter });
    const { folder: currentFolder, apiPath: currentApiPath, isCloud: isCloudMode, accountId: cloudAccountId, folderId: cloudFolderId, isTrash: isTrashMode, isAnyTrash: isEffectiveTrashMode, isInbox: isInboxMode, isVault: isVaultMode } = place;
    const [cloudBreadcrumbs, setCloudBreadcrumbs] = useState(tabs.location.state.explorer?.crumbs || [
        { id: "root", name: "Google Drive" }
    ]);
    const { view, showFiles } = useExplorerHistory({ location: tabs.location, onNavigated: tabs.sync, currentPath, selectedFilter, cloudBreadcrumbs, setCurrentPath, setSelectedFilter, setCloudBreadcrumbs });
    const { isVaultUnlocked, setIsVaultUnlocked, autoLockMinutes: vaultAutoLockMinutes } = useVaultSession({ isVaultMode, onAutoLocked: () => handleFilterChangeRef.current?.("all") });
    // Sort state
    const [sortField, setSortField] = useState("name");
    const [sortOrder, setSortOrder] = useState("asc");
    const [foldersFirst, setFoldersFirst] = useState(true);
    // Pagination state
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(50);
    // Filter state
    const [typeFilter, setTypeFilter] = useState("all");
    const [sizeFilter, setSizeFilter] = useState("all");
    const [dateFilter, setDateFilter] = useState("all");
    // Reset page to 1 when navigating folders or changing search/filters; a tab shown again keeps its page
    const listKey = JSON.stringify([currentApiPath, searchQuery, typeFilter, sizeFilter, dateFilter]);
    const shownAgain = useRef(null);
    useEffect(() => {
        if (shownAgain.current !== listKey)
            setPage(1);
        shownAgain.current = null;
    }, [listKey]);
    const isAllPages = pageSize === -1;
    const { files, pagination, isLoading: isFilesLoading, isFetching: isFilesFetching, isPlaceholder, refetch: refetchFiles } = useFiles(isCloudMode ? undefined : currentApiPath, isAllPages ? undefined : page, isAllPages ? undefined : pageSize, sortField, sortOrder, tabs.active.id);
    const { cloud: canCloud } = useFeatures();
    // Cloud Accounts Query
    const cloudAccountsQuery = useQuery({
        queryKey: ['cloudAccounts'],
        queryFn: api.fetchCloudAccounts,
        staleTime: 60000,
    });
    const accountName = cloudAccountsQuery.data?.accounts?.find((a) => a.id === cloudAccountId)?.account_name;
    // Cloud Files Query
    const cloudQuery = useQuery({
        queryKey: ['cloudFiles', cloudAccountId, cloudFolderId, page, pageSize, sortField, sortOrder, searchQuery],
        queryFn: async () => {
            return await api.fetchCloudFiles(cloudAccountId, cloudFolderId, pageSize === -1 ? 200 : pageSize, undefined, searchQuery || undefined, sortField, sortOrder);
        },
        enabled: isCloudMode && Boolean(cloudAccountId),
    });
    const isLoading = isCloudMode ? cloudQuery.isLoading : isFilesLoading;
    const isFetching = isCloudMode ? cloudQuery.isFetching : isFilesFetching;
    const refetch = isCloudMode ? () => cloudQuery.refetch() : refetchFiles;
    useEffect(() => {
        if (isCloudMode && cloudFolderId === "root") {
            // Known before the folder itself has loaded
            const accName = cloudQuery.data?.account_name || accountName || "Google Drive";
            setCloudBreadcrumbs([{ id: "root", name: accName }]);
            setCurrentPath([accName]);
        }
    }, [isCloudMode, cloudAccountId, cloudFolderId, cloudQuery.data?.account_name, accountName]);
    const cloudItems = useMemo(() => {
        return isCloudMode ? mapCloudItems(cloudQuery.data, cloudAccountId) : [];
    }, [isCloudMode, cloudQuery.data, cloudAccountId]);
    const effectivePagination = useMemo(() => {
        if (isCloudMode) {
            const total = cloudItems.length;
            return {
                page: 1,
                page_size: total,
                total_items: total,
                total_pages: 1,
                has_next: Boolean(cloudQuery.data?.nextPageToken),
                has_prev: false,
                start_index: total > 0 ? 1 : 0,
                end_index: total,
            };
        }
        if (pagination)
            return pagination;
        if (files && files.length > 0) {
            return {
                page: 1,
                page_size: files.length,
                total_items: files.length,
                total_pages: 1,
                has_next: false,
                has_prev: false,
                start_index: 1,
                end_index: files.length,
            };
        }
        return undefined;
    }, [isCloudMode, cloudItems, cloudQuery.data, pagination, files]);
    const { clipboard, cutItems, copyItem, cutItem, clearClipboard, hasClipboard, isClipboardPasted, pasteItem, moveItem } = useFileOperations();
    // Base items in current folder/section
    const baseItems = useMemo(() => {
        if (isCloudMode)
            return cloudItems;
        if (!Array.isArray(files))
            return [];
        if (currentFolder === "Home" && selectedFilter === "all") {
            return files.filter((f) => f.type === "folder" || f.file_path === "/Home" || f.file_path === "/");
        }
        return files;
    }, [isCloudMode, cloudItems, files, currentFolder, selectedFilter]);
    // Compute category counts for quick filter chips
    const typeCounts = useMemo(() => {
        return countByType(baseItems);
    }, [baseItems]);
    // Filtered and sorted items
    const filteredItems = useMemo(() => {
        return filterAndSortItems(baseItems, { searchQuery, typeFilter, sizeFilter, dateFilter, sortField, sortOrder, foldersFirst });
    }, [baseItems, searchQuery, typeFilter, sizeFilter, dateFilter, sortField, sortOrder, foldersFirst]);
    const getFolderPathSegments = (folder) => {
        const parent = (folder.file_path || "/Home").trim();
        // Vault check
        if (parent === "/Vault" || parent === "Vault") {
            return ["Private Vault", folder.name];
        }
        if (parent.startsWith("/Vault/") || parent.startsWith("Vault/")) {
            const sub = parent.replace(/^\/?Vault\/?/, "").split("/").filter(Boolean);
            return ["Private Vault", ...sub, folder.name];
        }
        // Telegram Inbox check
        if (parent === "/Telegram Inbox" || parent === "Telegram Inbox") {
            return ["Home", "Telegram Inbox", folder.name];
        }
        if (parent.startsWith("/Telegram Inbox/") || parent.startsWith("Telegram Inbox/")) {
            const sub = parent.replace(/^\/?Telegram Inbox\/?/, "").split("/").filter(Boolean);
            return ["Home", "Telegram Inbox", ...sub, folder.name];
        }
        // Root Home check
        if (parent === "/" || parent === "/Home" || parent === "Home" || parent === "") {
            return ["Home", folder.name];
        }
        // Nested under Home (e.g. "/Home/My Drive/Multimedia")
        const cleaned = parent.replace(/^\/?Home\/?/, "").split("/").filter(Boolean);
        return ["Home", ...cleaned, folder.name];
    };
    const handleNavigate = (folderName, folderItem) => {
        if (isCloudMode) {
            const item = folderItem || cloudItems.find(f => f.name === folderName);
            if (item && item.type === "folder") {
                const nextCrumbs = [...cloudBreadcrumbs, { id: item.id, name: item.name }];
                setCloudBreadcrumbs(nextCrumbs);
                setCurrentPath(nextCrumbs.map(b => b.name));
                setSelectedFilter(`cloud:${cloudAccountId}:${item.id}`);
                setPage(1);
                setSearchQuery("");
                setTypeFilter("all");
                setSizeFilter("all");
                setDateFilter("all");
                return;
            }
        }
        // Locate the folder item either passed directly or from the current files list
        const item = folderItem || files.find(f => f.type === "folder" && f.name === folderName);
        if (item && item.type === "folder") {
            const newPath = getFolderPathSegments(item);
            setCurrentPath(newPath);
            // Clear search query & filters so child items aren't filtered out
            setSearchQuery("");
            setTypeFilter("all");
            setSizeFilter("all");
            setDateFilter("all");
            if (newPath[0] === "Private Vault" || newPath[0] === "Vault") {
                setSelectedFilter("vault");
            }
            else if (newPath.length >= 2 && newPath[1] === "Telegram Inbox") {
                setSelectedFilter("inbox");
            }
            else {
                setSelectedFilter("all");
            }
            return;
        }
        // Fallback if item wasn't in current files list
        setCurrentPath([...currentPath, folderName]);
        if (!isVaultMode) {
            setSelectedFilter("all");
        }
    };
    const handleBreadcrumbClick = (index) => {
        if (isCloudMode) {
            const nextCrumbs = cloudBreadcrumbs.slice(0, index + 1);
            const target = nextCrumbs[nextCrumbs.length - 1];
            setCloudBreadcrumbs(nextCrumbs);
            setCurrentPath(nextCrumbs.map(b => b.name));
            setSelectedFilter(`cloud:${cloudAccountId}:${target ? target.id : "root"}`);
            setPage(1);
            setSearchQuery("");
            return;
        }
        if (index === 0) {
            if (isVaultMode) {
                setCurrentPath(["Private Vault"]);
            }
            else {
                // Same as Home in the sidebar: leave Trash, Starred or Inbox too. Changing only the
                // folder left the filter behind, and the address and the view kept undoing each other.
                handleFilterChange("all");
            }
        }
        else {
            setCurrentPath(currentPath.slice(0, index + 1));
        }
    };
    const { handleCopy, handleCut, handlePaste } = createClipboardActions({ isInboxMode, isEffectiveTrashMode, isCloudMode, currentApiPath, currentPath, currentFolder, cloudAccountId, cloudFolderId, refetch, clipboard, copyItem, cutItem, clearClipboard, pasteItem });
    const handleVaultUnlocked = () => {
        setIsVaultUnlocked(true);
        setSelectedFilter("vault");
        // A tab that was already inside the vault stays in its folder
        if (!isVaultMode)
            setCurrentPath(["Private Vault"]);
        queryClient.invalidateQueries({ queryKey: ["files"] });
    };
    const handleLockVault = async () => {
        try {
            await api.lockVault();
        }
        finally {
            setIsVaultUnlocked(false);
            handleFilterChange("all");
            toast.success("Vault Locked");
        }
    };
    const handleMoveToVault = async (item) => {
        if (!item?.id)
            return;
        try {
            await api.moveIntoVault(item.id);
            toast.success(`Moved "${item.name}" to Private Vault`);
            refetch();
        }
        catch (err) {
            toast.error(err.message || "Failed to move item to Vault");
        }
    };
    const handleMoveToHome = async (item) => {
        if (!item?.id)
            return;
        try {
            await api.moveOutOfVault(item.id);
            toast.success(`Moved "${item.name}" to Home`);
            refetch();
        }
        catch (err) {
            toast.error(err.message || "Failed to move item out of Vault");
        }
    };
    // Long-lived listeners below call the latest handleFilterChange through this ref,
    // so they never use values (e.g. cloud accounts) captured on an earlier render.
    const handleFilterChangeRef = useRef(null);
    const handleFilterChange = (filter) => {
        if (filter.startsWith("cloud:")) {
            const parts = filter.split(":");
            const accId = parts[1] || "";
            const fId = parts[2] || "root";
            const acc = cloudAccountsQuery.data?.accounts?.find(a => a.id === accId);
            const accName = acc?.account_name || "Google Drive";
            setCloudBreadcrumbs([{ id: fId, name: accName }]);
            setCurrentPath([accName]);
            setSelectedFilter(filter);
            setTypeFilter("all");
            setSizeFilter("all");
            setDateFilter("all");
            setSortField("name");
            setSortOrder("asc");
            setFoldersFirst(true);
            setPage(1);
            return;
        }
        if (filter === "vault") {
            if (!isVaultUnlocked) {
                setShowVaultModal(true);
                return;
            }
            setCurrentPath(["Private Vault"]);
            setSelectedFilter("vault");
            setTypeFilter("all");
            setSizeFilter("all");
            setDateFilter("all");
            setSortField("name");
            setSortOrder("asc");
            setFoldersFirst(true);
            return;
        }
        // Map filter to folder name
        const folderMap = {
            all: "Home",
            inbox: "Telegram Inbox",
            starred: "Starred",
            trash: "Trash",
        };
        const folderName = folderMap[filter] || "Home";
        // For virtual folders, we need to include the full path
        if (folderName !== "Home") {
            setCurrentPath(["Home", folderName]);
        }
        else {
            setCurrentPath([folderName]);
        }
        setSelectedFilter(filter);
        // Reset filters on section change
        setTypeFilter("all");
        setSizeFilter("all");
        setDateFilter("all");
        // Set intelligent default sort for each section
        if (filter === "inbox") {
            setSortField("date");
            setSortOrder("desc"); // Newest forwarded files first
            setFoldersFirst(false);
        }
        else if (filter === "trash") {
            setSortField("date");
            setSortOrder("desc"); // Recently trashed files first
            setFoldersFirst(true);
        }
        else if (filter === "starred") {
            setSortField("date");
            setSortOrder("desc");
            setFoldersFirst(true);
        }
        else {
            setSortField("name");
            setSortOrder("asc");
            setFoldersFirst(true);
        }
    };
    handleFilterChangeRef.current = handleFilterChange;
    const batchActions = createBatchActions({ isCloudMode, cloudAccountId, currentApiPath, isTrashMode: isEffectiveTrashMode, refetch, moveItem });
    const { handleNewFolder, handleDelete, handleRename, handleDownloadFolderPart, handleDownloadAllFolderParts, handleDownload, confirmRename, confirmDelete, handleToggleStar, handleRestoreItem, handleEmptyTrash } = createItemActions({ cloudAccountId, cloudFolderId, currentApiPath, currentFolder, currentPath, deleteDialog, isCloudMode, isEffectiveTrashMode, isInboxMode, isTrashMode, refetch, renamingItem, setDeleteDialog, setEmptyTrashDialogOpen, setFolderDownloadInfo, setIsEmptyingTrash, setNewFolderDialogOpen, setRenamingItem });
    // Dropping dragged items on a folder, the open folder, another tab or the sidebar
    const dropItems = createDropActions({
        moveItem,
        onMoved: () => {
            queryClient.invalidateQueries({ queryKey: ["files"] });
            queryClient.invalidateQueries({ queryKey: ["cloudFiles"] });
        },
    });
    const handleSidebarDrop = (filter) => {
        const drag = getDrag();
        if (drag)
            dropItems(drag.items, drag.source, describePlace({ path: { all: ["Home"], vault: ["Private Vault"], inbox: ["Home", "Telegram Inbox"], starred: ["Home", "Starred"], trash: ["Home", "Trash"] }[filter] || ["Home"], filter }));
    };

    // Tabs: what one looks like is kept when another is shown, and put back afterwards
    const lookRef = useRef(null);
    const [tabLook, setTabLook] = useState(null);
    const snapshotTab = () => ({
        files: { path: currentPath, filter: selectedFilter, crumbs: cloudBreadcrumbs },
        ui: { searchQuery, viewMode, typeFilter, sizeFilter, dateFilter, sortField, sortOrder, foldersFirst, page, pageSize, listKey, ...(view === "files" ? lookRef.current?.() : {}) },
    });
    const showTab = (tab) => {
        if (!tab)
            return;
        const files = filesOf(placeOf(tab)) || tab.files || { path: ["Home"], filter: "all" };
        const ui = tab.ui || {};
        shownAgain.current = ui.listKey || null;
        setCurrentPath(files.path);
        setSelectedFilter(files.filter || sectionOfPath(files.path));
        if (files.crumbs)
            setCloudBreadcrumbs(files.crumbs);
        setSearchQuery(ui.searchQuery || "");
        setViewMode(ui.viewMode || viewMode);
        setTypeFilter(ui.typeFilter || "all");
        setSizeFilter(ui.sizeFilter || "all");
        setDateFilter(ui.dateFilter || "all");
        setSortField(ui.sortField || "name");
        setSortOrder(ui.sortOrder || "asc");
        setFoldersFirst(ui.foldersFirst ?? true);
        setPage(ui.page || 1);
        setPageSize(ui.pageSize || pageSize);
        setRenamingItem(null);
        setDeleteDialog(null);
        setTabLook({ selected: ui.selected, scrollTop: ui.scrollTop });
        // Something may have changed in this folder while another tab was open
        queryClient.invalidateQueries({ queryKey: ["files"], refetchType: "none" });
        queryClient.invalidateQueries({ queryKey: ["cloudFiles"], refetchType: "none" });
        if (files.path[0] === "Private Vault" && viewOf(placeOf(tab)) === "files" && !isVaultUnlocked)
            setShowVaultModal(true);
    };
    const selectTab = (id) => id !== tabs.active.id && showTab(tabs.select(id, snapshotTab()));
    const openTab = () => (tabs.full ? toast.info(`${MAX_TABS} tabs are open. Close one to open another.`) : showTab(tabs.open(HOME, snapshotTab())));
    const closeTab = (id) => showTab(tabs.close(id));
    const openFolderInTab = (folder) => {
        if (tabs.full)
            return void toast.info(`${MAX_TABS} tabs are open. Close one to open another.`);
        if (isCloudMode) {
            const crumbs = [...cloudBreadcrumbs, { id: folder.id, name: folder.name }];
            return tabs.openBehind({ url: "/", explorer: { path: crumbs.map((c) => c.name), filter: `cloud:${cloudAccountId}:${folder.id}`, crumbs } });
        }
        const path = getFolderPathSegments(folder);
        tabs.openBehind({ url: explorerUrl(path), explorer: { path, filter: path[1] === "Telegram Inbox" ? "inbox" : sectionOfPath(path), crumbs: null } });
    };
    const dropOnTab = (e, id) => {
        const files = filesOf(placeOf(tabs.tabs.find((t) => t.id === id)));
        if (!files)
            return void toast.error("That tab isn't a folder. Drop the items on a tab that shows one.");
        const target = describePlace(files);
        const drag = getDrag();
        if (drag && isItemDrag(e))
            return void dropItems(drag.items, drag.source, target);
        const reason = whyNotHere(target);
        if (reason)
            return void toast.error(reason);
        const none = () => { };
        createUploadActions({ cloudAccountId: target.accountId, cloudFolderId: target.folderId, currentApiPath: target.apiPath, currentFolder: target.folder, currentPath: files.path, dragCounter: { current: 0 }, isCloudMode: target.isCloud, onRefresh: () => queryClient.invalidateQueries({ queryKey: ["cloudFiles"] }), setDraggedItem: none, setIsDragActive: none, setShowIndexChatDialog: none, setShowTelegramVerificationDialog: none, setUploadProgressMap: none, setUploadingFiles: none, uploadProgressMap: {} }).handleFileDrop(e);
    };
    // Alt+T and Alt+W: browsers keep Ctrl+T and Ctrl+W for their own tabs
    const tabKeys = useRef(null);
    tabKeys.current = { KeyT: openTab, KeyW: () => tabs.tabs.length > 1 && closeTab(tabs.active.id) };
    useEffect(() => {
        const onKey = (e) => {
            const run = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat && tabKeys.current[e.code];
            if (!run || isMobile || e.target.closest?.("input, textarea, [contenteditable=true]") || document.querySelector('[role="dialog"], [role="alertdialog"]'))
                return;
            e.preventDefault();
            run();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [isMobile]);
    // A locked vault leaves no file names behind in other tabs
    const wasUnlocked = useRef(false);
    useEffect(() => {
        if (wasUnlocked.current && !isVaultUnlocked)
            queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[0] === "files" && String(queryKey[1]).startsWith("/Vault") });
        wasUnlocked.current = isVaultUnlocked;
    }, [isVaultUnlocked, queryClient]);
    const cancelDelete = () => {
        setDeleteDialog(null);
    };
    // Determine the selected filter based on the current path
    useEffect(() => {
        if (selectedFilter.startsWith("cloud:"))
            return;
        const filter = sectionOfPath(currentPath);
        // Only update if it's different to prevent infinite loops
        if (selectedFilter !== filter)
            setSelectedFilter(filter);
    }, [currentPath, selectedFilter]);
    // Opens Files at a stored folder path (Storage "Show in folder", other pages' links)
    const openFolderPath = (folderPath) => {
        const target = segmentsFromFilePath(folderPath);
        setCurrentPath(target);
        setSelectedFilter(target[0] === "Private Vault" ? "vault" : (target.length >= 2 && target[1] === "Telegram Inbox" ? "inbox" : "all"));
        setTypeFilter("all");
        setSizeFilter("all");
        setDateFilter("all");
        setSearchQuery("");
        showFiles();
    };
    const openFolderPathRef = useRef(null);
    openFolderPathRef.current = openFolderPath;
    useEffect(() => {
        const handleCategoryChange = (e) => {
            const detail = e.detail || {};
            if (detail.folderPath) {
                openFolderPathRef.current(detail.folderPath);
            }
            else if (detail.filter || detail.typeFilter) {
                handleFilterChangeRef.current(detail.filter || "all");
                if (detail.typeFilter)
                    setTypeFilter(detail.typeFilter);
                showFiles();
            }
        };
        window.addEventListener('changeCategory', handleCategoryChange);
        return () => window.removeEventListener('changeCategory', handleCategoryChange);
    }, [showFiles]);
    // The page comes from the address alone (see useExplorerHistory); Profile and Users are Settings tabs
    const activeView = view;
    // The browser tab shows Photos' and Music's own logos in those pages
    useEffect(() => {
        const link = document.querySelector('link[rel="icon"]');
        if (!link) return;
        link.href = view === "photos" ? "/photos-logo.svg" : view === "playlists" ? "/music-logo.svg" : "/logo-symbol.svg";
    }, [view]);
    const handleNavigateView = (target, filter) => {
        if (target === 'profile' || target === 'settings' || target === 'users') {
            // For settings the second argument is the tab to open
            navigate(settingsUrl(target === 'settings' ? filter : target));
        }
        else if (target === 'storage') {
            navigate('/storage');
        }
        else if (target === 'photos') {
            navigate('/photos');
        }
        else if (target === 'playlists') {
            navigate('/playlists');
        }
        else if (target === 'transfers' || target === 'downloads') {
            navigate('/transfers');
        }
        else if (target === 'offline') {
            navigate('/offline');
        }
        else if (target === 'shared-with-me' || target === 'shared-by-me') {
            navigate(`/${target}`);
        }
        else {
            if (filter)
                handleFilterChange(filter);
            showFiles();
        }
    };
    // Notifications: one poller for the bell; a clicked browser pop-up marks its notification read and follows it
    const markNotificationsRead = useMarkNotificationsRead();
    useNotificationPoller((n) => {
        markNotificationsRead([n.id]);
        followTarget(n.target, handleNavigateView);
    });
    // Saved offline folders catch up with the server when the app opens
    useEffect(() => {
        if (offlineSupported())
            loadOffline().then(() => syncOfflineFolders()).catch(() => { });
    }, []);
    const newItemBlockedReason = () => whyNotHere(place);
    // Where server downloads (Instagram, video) save by default: the place that is open now
    const saveDefaultDestination = () => {
        const realDriveFolder = !["root", "google_drive", "starred", "trash", "shared_with_me"].includes(cloudFolderId);
        if (isCloudMode && cloudAccountId && realDriveFolder)
            return { kind: "gdrive", accountId: cloudAccountId, folderId: cloudFolderId, folderName: cloudBreadcrumbs[cloudBreadcrumbs.length - 1]?.name || "My Drive" };
        if (isVaultMode)
            return { kind: "vault", path: "/Vault" };
        return { kind: "home", path: currentApiPath.startsWith("/Home") ? currentApiPath : "/Home" };
    };
    // Actions from the New menu, the phone + button, the account menu and the command palette
    const runShellAction = (id) => {
        switch (id) {
            case "upload-files":
            case "upload-folder":
            case "new-folder": {
                const reason = activeView === "files" ? newItemBlockedReason() : null;
                if (reason) {
                    toast.error(reason);
                    return;
                }
                if (activeView !== "files")
                    handleNavigateView("files");
                if (id === "new-folder")
                    setNewFolderDialogOpen(true);
                else
                    setUploadRequest({ kind: id === "upload-folder" ? "folder" : "files", nonce: Date.now() });
                return;
            }
            case "remote-leech":
                if (!canCloud) return toast.error(CLOUD_OFF);
                setRemoteDownloadOpen(true);
                return;
            case "instagram-import":
                if (!canCloud) return toast.error(CLOUD_OFF);
                setInstagramOpen(true);
                return;
            case "media-download":
                if (!canCloud) return toast.error(CLOUD_OFF);
                setMediaOpen(true);
                return;
            case "connect-drive":
                if (!canCloud) return toast.error(CLOUD_OFF);
                setConnectDriveOpen(true);
                return;
            case "webdav":
                setShowWebDAVDialog(true);
                return;
            case "refresh":
                if (activeView !== "files")
                    handleNavigateView("files");
                refetch();
                return;
            case "logout":
                askLogOut();
                return;
            default:
                logger.warn("Unknown shell action", id);
        }
    };
    // The current folder's ▾ menu in the path (like Google Drive's): add here, its link, its details
    const copyFolderLink = () => navigator.clipboard?.writeText(window.location.href)
        .then(() => toast.success("Link to this folder copied"), () => toast.error("Couldn't copy the link"));
    const canAddHere = activeView === "files" && !newItemBlockedReason();
    const folderMenu = [
        ...(canAddHere ? NEW_ITEM_GROUPS[0].items.map(({ id, label, icon }) => ({ id, label, icon, onSelect: () => runShellAction(id) })) : []),
        ...(canAddHere ? [{ separator: true }] : []),
        { id: "copy-link", label: "Copy link to this folder", icon: Link2, onSelect: copyFolderLink },
        { id: "details", label: detailsOpen ? "Hide details" : "Folder details", icon: Info, onSelect: () => setDetailsOpen(!detailsOpen) },
    ];

    return (<div className="flex h-full w-full bg-background text-foreground select-none min-h-0 overflow-hidden">
      <Sidebar selectedFilter={selectedFilter} activeView={activeView} onNavigateView={handleNavigateView} onDrop={handleSidebarDrop} onAction={runShellAction} onOpenPalette={() => setPaletteOpen(true)} isCollapsed={sidebarCollapsed} onToggleCollapse={() => setSidebarCollapsed(prev => !prev)} isVaultUnlocked={isVaultUnlocked}/>

      <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
      <TabBar tabs={tabs.tabs} activeId={tabs.active.id} canBack={tabs.canBack} canForward={tabs.canForward} full={tabs.full} onBack={tabs.back} onForward={tabs.forward} onSelect={selectTab} onClose={closeTab} onNew={openTab} onMove={tabs.move} onDropOn={dropOnTab}/>
      <ErrorBoundary name="This page" key={activeView === "files" ? "files" : `${tabs.active.id}:${activeView}`}>
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {view === "settings" ? (<div key="settings" className={PAGE_CLASS}>
            <Suspense fallback={<PanelLoading />}>
              <SettingsContent onOpenDrive={(accountId) => handleNavigateView("files", `cloud:${accountId}:root`)} onOpenVault={() => handleNavigateView("files", "vault")} onLogout={() => runShellAction("logout")}/>
            </Suspense>
          </div>) : view === "storage" ? (<div key="storage" className={PAGE_CLASS}>
            <Suspense fallback={<PanelLoading />}>
              <StorageAnalyticsContent onOpenTrash={() => handleNavigateView("files", "trash")} onOpenCategory={(categoryKey) => {
                handleFilterChange("all");
                setTypeFilter(categoryKey);
                showFiles();
            }} onShowInFolder={openFolderPath}/>
            </Suspense>
          </div>) : view === "playlists" ? (<div key="playlists" className={PAGE_CLASS}>
            <Suspense fallback={<PanelLoading />}>
              <PlaylistsPage />
            </Suspense>
          </div>) : view === "offline" ? (<div key="offline" className={PAGE_CLASS}>
            <Suspense fallback={<PanelLoading />}>
              <OfflinePage onShowInFolder={openFolderPath}/>
            </Suspense>
          </div>) : view === "shared-with-me" ? (<div key="shared-with-me" className={PAGE_CLASS}>
            <Suspense fallback={<PanelLoading />}>
              <SharedWithMePage />
            </Suspense>
          </div>) : view === "shared-by-me" ? (<div key="shared-by-me" className={PAGE_CLASS}>
            <Suspense fallback={<PanelLoading />}>
              <SharedByMePage />
            </Suspense>
          </div>) : view === "photos" ? (<div key="photos" className={PAGE_CLASS}>
            <Suspense fallback={<PanelLoading />}>
              <PhotosPage />
            </Suspense>
          </div>) : view === "transfers" ? (<div key="transfers" className={PAGE_CLASS}>
            <Suspense fallback={<PanelLoading />}>
              <Transfers onNewTransfer={runShellAction}/>
            </Suspense>
          </div>) : (<div className="flex-1 flex flex-col min-h-0 overflow-hidden">
            <TopBar currentPath={currentPath} searchQuery={searchQuery} viewMode={viewMode} onSearchChange={setSearchQuery} onViewModeChange={setViewMode} onBreadcrumbClick={handleBreadcrumbClick} sortField={sortField} sortOrder={sortOrder} foldersFirst={foldersFirst} onSortChange={(field, order) => {
                setSortField(field);
                setSortOrder(order);
                setPage(1);
            }} onFoldersFirstChange={setFoldersFirst} typeFilter={typeFilter} onTypeFilterChange={setTypeFilter} sizeFilter={sizeFilter} onSizeFilterChange={setSizeFilter} dateFilter={dateFilter} onDateFilterChange={setDateFilter} onResetFilters={() => {
                setTypeFilter("all");
                setSizeFilter("all");
                setDateFilter("all");
                setSearchQuery("");
                setPage(1);
            }} typeCounts={typeCounts} totalCount={effectivePagination?.total_items ?? baseItems.length} filteredCount={filteredItems.length} isInboxMode={isInboxMode} detailsOpen={detailsOpen} onDetailsToggle={() => setDetailsOpen(!detailsOpen)} folderMenu={folderMenu}/>

            <SectionStatus section={getSection({ isTrash: isEffectiveTrashMode, isVault: isVaultMode, isInbox: isInboxMode, isCloud: isCloudMode })} itemCount={filteredItems.length} driveName={cloudQuery.data?.account_name} driveEmail={cloudQuery.data?.account_email} onEmptyTrash={() => setEmptyTrashDialogOpen(true)} onLockVault={handleLockVault} vaultAutoLockMinutes={vaultAutoLockMinutes}/>

            <FileGrid items={filteredItems} viewMode={viewMode} onNavigate={handleNavigate} itemCount={filteredItems.length} onCopy={handleCopy} onCut={handleCut} onPaste={hasClipboard && !isClipboardPasted() ? handlePaste : undefined} onDelete={handleDelete} onRename={handleRename} isVaultMode={isVaultMode} onMoveToVault={handleMoveToVault} onMoveToHome={handleMoveToHome} onMove={(items, source, folder) => dropItems(items, source, placeOfFolder(folder, place))} onDropHere={(items, source) => dropItems(items, source, place, { quiet: true })} place={place} tabId={tabs.active.id} tabLook={tabLook} onLookRestored={() => setTabLook(null)} lookRef={lookRef} isReady={!isLoading && (isCloudMode || !isPlaceholder)} onOpenInTab={isMobile || isEffectiveTrashMode ? undefined : openFolderInTab} onDownload={handleDownload} renamingItem={renamingItem} onRenameConfirm={confirmRename} onRenameCancel={() => setRenamingItem(null)} currentFolder={currentFolder} currentPath={currentPath} currentApiPath={currentApiPath} onNewFolder={() => setNewFolderDialogOpen(true)} isLoading={isLoading} cutItem={clipboard?.operation === "cut" && !isClipboardPasted() ? clipboard.item : null} cutItems={clipboard?.operation === "cut" && !isClipboardPasted() ? cutItems : []} hasClipboard={hasClipboard} isClipboardPasted={isClipboardPasted()} onRefresh={refetch} isTrashMode={isEffectiveTrashMode} onRestoreItem={handleRestoreItem} onToggleStar={handleToggleStar} isCloudMode={isCloudMode} cloudAccountId={cloudAccountId} cloudFolderId={cloudFolderId} isInboxMode={isInboxMode} uploadRequest={uploadRequest} onUploadRequestHandled={() => setUploadRequest(null)} detailsOpen={detailsOpen} onDetailsOpenChange={setDetailsOpen} onBatch={batchActions}/>

            {/* Pagination Controls */}
            <FilePagination pagination={effectivePagination} currentPage={page} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={(newSize) => {
                setPageSize(newSize);
                setPage(1);
            }} isLoading={isFetching}/>

          </div>)}
      </div>
      </ErrorBoundary>
      <ErrorBoundary name="Dock" fallback="silent">
        <Dock />
      </ErrorBoundary>
      <MobileNav selectedFilter={selectedFilter} activeView={activeView} onNavigateView={handleNavigateView} onAction={runShellAction}/>
      </div>

      <Suspense fallback={null}><AddToPlaylistDialog /></Suspense>
      <Suspense fallback={null}><ShareDialog /></Suspense>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} onNavigateView={handleNavigateView} onAction={runShellAction}/>
      <WhenOpen open={connectDriveOpen}><ConnectCloudModal open={connectDriveOpen} onOpenChange={setConnectDriveOpen} onSuccess={() => window.dispatchEvent(new Event("cloudAccountsChanged"))}/></WhenOpen>

      <DeleteDialog open={!!deleteDialog} itemName={deleteDialog?.item.name || ""} itemType={deleteDialog?.item.type || "file"} onConfirm={confirmDelete} onCancel={cancelDelete} isTrashMode={isEffectiveTrashMode} isCloudMode={isCloudMode}/>

      {/* Empty Trash Confirmation Dialog */}
      <AlertDialog open={emptyTrashDialogOpen} onOpenChange={setEmptyTrashDialogOpen}>
        <AlertDialogContent className="bg-background/95 backdrop-blur-md border border-border rounded-xl shadow-2xl max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle>Empty Trash?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to permanently delete all items in the Trash? This will delete all files and messages from Telegram channels permanently. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isEmptyingTrash} onClick={() => setEmptyTrashDialogOpen(false)}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction disabled={isEmptyingTrash} onClick={(e) => {
            e.preventDefault();
            handleEmptyTrash();
        }} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              {isEmptyingTrash ? "Emptying..." : "Empty Trash"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <NewFolderDialog open={newFolderDialogOpen} currentPath={currentApiPath} // Pass the full path, not just the folder name
     onClose={() => setNewFolderDialogOpen(false)} onConfirm={handleNewFolder}/>

      <WhenOpen open={!!folderDownloadInfo}><FolderDownloadDialog open={!!folderDownloadInfo} info={folderDownloadInfo} onClose={() => setFolderDownloadInfo(null)} onDownloadPart={handleDownloadFolderPart} onDownloadAll={handleDownloadAllFolderParts}/></WhenOpen>

      <WhenOpen open={logoutOpen}><LogoutDialog open={logoutOpen} onClose={() => setLogoutOpen(false)} onLogout={logOut}/></WhenOpen>
      <WhenOpen open={showWebDAVDialog}><WebDAVMountDialog open={showWebDAVDialog} onOpenChange={setShowWebDAVDialog} username={username || undefined}/></WhenOpen>

      <WhenOpen open={showVaultModal}><VaultModal isOpen={showVaultModal} onClose={() => setShowVaultModal(false)} onSuccess={handleVaultUnlocked} userEmail={userEmail}/></WhenOpen>

      <WhenOpen open={remoteDownloadOpen}><RemoteDownloadDialog isOpen={remoteDownloadOpen} onClose={() => setRemoteDownloadOpen(false)} defaultPath={currentApiPath}/></WhenOpen>

      <WhenOpen open={mediaOpen}><MediaDownloadDialog open={mediaOpen} onOpenChange={setMediaOpen} userEmail={userEmail} defaultDestination={saveDefaultDestination()}/></WhenOpen>

      <WhenOpen open={instagramOpen}><InstagramImportDialog open={instagramOpen} onOpenChange={setInstagramOpen} userEmail={userEmail} defaultDestination={saveDefaultDestination()}/></WhenOpen>
    </div>);
};
