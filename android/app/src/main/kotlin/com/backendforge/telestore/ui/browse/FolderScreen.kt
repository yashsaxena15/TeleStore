package com.backendforge.telestore.ui.browse

import com.backendforge.telestore.ui.components.CompressDialog
import androidx.compose.material.icons.filled.FolderZip
import com.backendforge.telestore.ui.components.rememberHaptics
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.PlaylistAdd
import com.backendforge.telestore.ui.playlists.PlaylistStore
import androidx.compose.material.icons.automirrored.filled.Sort
import androidx.compose.material.icons.filled.Checklist
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.CreateNewFolder
import com.backendforge.telestore.ui.components.PathBar
import com.backendforge.telestore.ui.components.PathAction
import androidx.compose.material.icons.filled.Link
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.DeleteForever
import androidx.compose.material.icons.filled.DeleteSweep
import androidx.compose.material.icons.filled.DriveFileMove
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Restore
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.SelectAll
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.StarOutline
import androidx.compose.material3.Button
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material.icons.filled.Upload
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DividerDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.backendforge.telestore.core.FileItem
import com.backendforge.telestore.core.FolderPaths
import com.backendforge.telestore.core.ProtectedDelete
import com.backendforge.telestore.core.TeleStoreApi
import com.backendforge.telestore.ui.components.ConfirmDialog
import com.backendforge.telestore.ui.components.FileGridCard
import com.backendforge.telestore.ui.components.FileInfoSheet
import com.backendforge.telestore.ui.components.FileRow
import com.backendforge.telestore.ui.components.FolderColorDialog
import com.backendforge.telestore.ui.components.FolderPickerSheet
import com.backendforge.telestore.ui.components.ItemActionSheet
import com.backendforge.telestore.ui.components.NewFolderDialog
import com.backendforge.telestore.ui.components.RenameDialog
import com.backendforge.telestore.ui.components.SortViewSheet
import com.backendforge.telestore.ui.components.AppTopBar
import com.backendforge.telestore.ui.components.FabClearance
import androidx.compose.material.icons.automirrored.filled.ViewList
import androidx.compose.material.icons.filled.GridView
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem

private enum class FolderPickerMode { MOVE, COPY }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FolderScreen(
    vm: FolderViewModel,
    api: TeleStoreApi,
    onNavigateFolder: (String) -> Unit,
    /** A breadcrumb was tapped; null opens the folder like any other folder. */
    onNavigateCrumb: ((targetPath: String) -> Unit)? = null,
    onOpenSearch: () -> Unit,
    /** Plays or shows a file; false means there's no viewer for it (its Info opens instead). */
    onOpenFile: (item: FileItem, siblings: List<FileItem>) -> Boolean = { _, _ -> false },
    /** Picks files on the phone and uploads them into this folder; null hides the button. */
    onUpload: ((folderPath: String) -> Unit)? = null,
    onDownload: ((FileItem) -> Unit)? = null,
    /** Downloads the selected files and folders (folders as they are) into the downloads location. */
    onDownloadMany: ((List<FileItem>) -> Unit)? = null,
    offlineIds: Set<String> = emptySet(),
    /** Folders kept offline (their paths). */
    offlineFolders: Set<String> = emptySet(),
    /** Makes a file or folder available offline, or removes its copy; null hides it. */
    onToggleOffline: ((FileItem) -> Unit)? = null,
    onCopyToDrive: ((FileItem) -> Unit)? = null,
    /** Sends the file to another app (WhatsApp, Gmail…). */
    onShare: ((FileItem) -> Unit)? = null,
    /** Opens the file in another app on the phone. */
    onOpenWith: ((FileItem) -> Unit)? = null,
    /** Music and videos: opens "Add to playlist" for them. */
    onAddToPlaylist: ((List<FileItem>) -> Unit)? = null,
    /** Compress to ZIP is offered (the owner can turn it off). */
    canArchive: Boolean = true,
    /** Shows a back arrow (a folder opened from somewhere); null on the Files tab itself. */
    onBack: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val state by vm.state.collectAsStateWithLifecycle()
    var compressItems by remember { mutableStateOf<List<FileItem>?>(null) }
    var sharingItem by remember { mutableStateOf<FileItem?>(null) }
    val haptics = rememberHaptics()
    val snackbarHostState = remember { SnackbarHostState() }

    BackHandler(enabled = state.isSelectionMode) {
        vm.clearSelection()
    }

    var showSortSheet by remember { mutableStateOf(false) }
    var showMoreMenu by remember { mutableStateOf(false) }
    var actionItem by remember { mutableStateOf<FileItem?>(null) }
    var infoItem by remember { mutableStateOf<FileItem?>(null) }
    var renameItem by remember { mutableStateOf<FileItem?>(null) }
    var showNewFolderDialog by remember { mutableStateOf(false) }
    var showEmptyTrashDialog by remember { mutableStateOf(false) }
    var deleteForeverItems by remember { mutableStateOf<List<FileItem>?>(null) }
    var colorItem by remember { mutableStateOf<FileItem?>(null) }
    var folderPickerTarget by remember { mutableStateOf<Pair<List<FileItem>, FolderPickerMode>?>(null) }

    LaunchedEffect(state.snackbarMessage) {
        state.snackbarMessage?.let {
            snackbarHostState.showSnackbar(it)
            vm.dismissSnackbar()
        }
    }

    val listState = rememberLazyListState()
    val gridState = rememberLazyGridState()

    // Paging trigger for list
    val shouldLoadMoreList by remember {
        derivedStateOf {
            val total = listState.layoutInfo.totalItemsCount
            val last = listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0
            total > 0 && last >= total - 5
        }
    }
    LaunchedEffect(shouldLoadMoreList) {
        if (shouldLoadMoreList && !state.isGrid) vm.loadMore()
    }

    // Paging trigger for grid
    val shouldLoadMoreGrid by remember {
        derivedStateOf {
            val total = gridState.layoutInfo.totalItemsCount
            val last = gridState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0
            total > 0 && last >= total - 6
        }
    }
    LaunchedEffect(shouldLoadMoreGrid) {
        if (shouldLoadMoreGrid && state.isGrid) vm.loadMore()
    }

    Scaffold(
        modifier = modifier,
        snackbarHost = { SnackbarHost(snackbarHostState) },
        floatingActionButton = {
            if (onUpload != null && !state.isSpecial && !state.isSelectionMode) {
                ExtendedFloatingActionButton(
                    onClick = { onUpload(state.path) },
                    icon = { Icon(Icons.Default.Upload, contentDescription = null) },
                    text = { Text("Upload") },
                )
            }
        },
        topBar = {
            if (state.isSelectionMode) {
                AppTopBar(
                    title = "${state.selectedIds.size} selected",
                    onBack = vm::clearSelection,
                    backIcon = Icons.Default.Close,
                    backLabel = "Close selection",
                ) {
                    if (onDownloadMany != null && !state.isTrash && state.selectedItems.isNotEmpty()) {
                        IconButton(onClick = {
                            onDownloadMany(state.selectedItems)
                            vm.clearSelection()
                        }) {
                            Icon(Icons.Default.Download, contentDescription = "Download")
                        }
                    }
                    IconButton(onClick = vm::selectAll) {
                        Icon(Icons.Default.SelectAll, contentDescription = "Select all")
                    }
                }
            } else {
                AppTopBar(title = state.title, onBack = onBack) {
                    IconButton(onClick = onOpenSearch) {
                        Icon(Icons.Default.Search, contentDescription = "Search")
                    }
                    // List or grid, remembered for every folder
                    IconButton(onClick = { haptics.tick(); vm.setViewMode(!state.isGrid) }) {
                        if (state.isGrid) {
                            Icon(Icons.AutoMirrored.Filled.ViewList, contentDescription = "Show as list")
                        } else {
                            Icon(Icons.Default.GridView, contentDescription = "Show as grid")
                        }
                    }
                    IconButton(onClick = { showSortSheet = true }) {
                        Icon(Icons.AutoMirrored.Filled.Sort, contentDescription = "Sort and view")
                    }
                    val canMakeFolder = !state.isTrash && !state.isSpecial
                    val canEmptyTrash = state.isTrash && state.items.isNotEmpty()
                    val canSelect = state.items.isNotEmpty()
                    if (canMakeFolder || canEmptyTrash || canSelect) {
                        Box {
                            IconButton(onClick = { showMoreMenu = true }) {
                                Icon(Icons.Default.MoreVert, contentDescription = "More options")
                            }
                            DropdownMenu(expanded = showMoreMenu, onDismissRequest = { showMoreMenu = false }) {
                                if (canMakeFolder) {
                                    DropdownMenuItem(
                                        text = { Text("New folder") },
                                        leadingIcon = { Icon(Icons.Default.CreateNewFolder, contentDescription = null) },
                                        onClick = { showMoreMenu = false; showNewFolderDialog = true },
                                    )
                                }
                                if (canSelect) {
                                    DropdownMenuItem(
                                        text = { Text("Select items") },
                                        leadingIcon = { Icon(Icons.Default.Checklist, contentDescription = null) },
                                        onClick = { showMoreMenu = false; vm.enterSelectionMode(state.items.first()) },
                                    )
                                }
                                if (canEmptyTrash) {
                                    DropdownMenuItem(
                                        text = { Text("Empty trash") },
                                        leadingIcon = { Icon(Icons.Default.DeleteSweep, contentDescription = null) },
                                        onClick = { showMoreMenu = false; showEmptyTrashDialog = true },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        },
        bottomBar = {
            if (state.isSelectionMode) {
                val selected = state.selectedItems
                // Protected items can't be deleted: Delete / Trash look off and say why when tapped
                val protectedCount = selected.count { it.isProtected }
                val deleteAlpha = if (protectedCount > 0) 0.38f else 1f
                NavigationBar {
                    if (state.isTrash) {
                        NavigationBarItem(
                            selected = false,
                            onClick = { vm.restoreItems(selected) },
                            icon = { Icon(Icons.Default.Restore, contentDescription = null) },
                            label = { Text("Restore") },
                            enabled = selected.isNotEmpty(),
                        )
                        NavigationBarItem(
                            selected = false,
                            onClick = {
                                if (protectedCount > 0) {
                                    vm.showMessage(ProtectedDelete.selectionBlockedMessage(protectedCount))
                                } else {
                                    deleteForeverItems = selected
                                }
                            },
                            icon = { Icon(Icons.Default.DeleteForever, contentDescription = null, modifier = Modifier.alpha(deleteAlpha)) },
                            label = { Text("Delete", modifier = Modifier.alpha(deleteAlpha)) },
                            enabled = selected.isNotEmpty(),
                        )
                    } else if (state.isInbox) {
                        val allStarred = selected.isNotEmpty() && selected.all { it.starred }
                        NavigationBarItem(
                            selected = false,
                            onClick = { folderPickerTarget = selected to FolderPickerMode.MOVE },
                            icon = { Icon(Icons.Default.DriveFileMove, contentDescription = null) },
                            label = { Text("Move") },
                            enabled = selected.isNotEmpty(),
                        )
                        NavigationBarItem(
                            selected = false,
                            onClick = { vm.starItems(selected, !allStarred) },
                            icon = {
                                Icon(
                                    if (allStarred) Icons.Default.StarOutline else Icons.Default.Star,
                                    contentDescription = null
                                )
                            },
                            label = { Text(if (allStarred) "Unstar" else "Star") },
                            enabled = selected.isNotEmpty(),
                        )
                        NavigationBarItem(
                            selected = false,
                            onClick = {
                                if (protectedCount > 0) {
                                    vm.showMessage(ProtectedDelete.selectionBlockedMessage(protectedCount))
                                } else {
                                    vm.trashItems(selected)
                                }
                            },
                            icon = { Icon(Icons.Default.Delete, contentDescription = null, modifier = Modifier.alpha(deleteAlpha)) },
                            label = { Text("Trash", modifier = Modifier.alpha(deleteAlpha)) },
                            enabled = selected.isNotEmpty(),
                        )
                    } else {
                        val allStarred = selected.isNotEmpty() && selected.all { it.starred }
                        NavigationBarItem(
                            selected = false,
                            onClick = { folderPickerTarget = selected to FolderPickerMode.MOVE },
                            icon = { Icon(Icons.Default.DriveFileMove, contentDescription = null) },
                            label = { Text("Move") },
                            enabled = selected.isNotEmpty(),
                        )
                        NavigationBarItem(
                            selected = false,
                            onClick = { folderPickerTarget = selected to FolderPickerMode.COPY },
                            icon = { Icon(Icons.Default.ContentCopy, contentDescription = null) },
                            label = { Text("Copy") },
                            enabled = selected.isNotEmpty(),
                        )
                        // Only music and videos selected: a playlist is more useful than a ZIP
                        if (onAddToPlaylist != null && selected.isNotEmpty() && selected.all(PlaylistStore::canAdd)) {
                            NavigationBarItem(
                                selected = false,
                                onClick = { onAddToPlaylist(selected) },
                                icon = { Icon(Icons.AutoMirrored.Filled.PlaylistAdd, contentDescription = null) },
                                label = { Text("Playlist") },
                            )
                        } else if (canArchive) {
                            NavigationBarItem(
                                selected = false,
                                onClick = { compressItems = selected },
                                icon = { Icon(Icons.Default.FolderZip, contentDescription = null) },
                                label = { Text("ZIP") },
                                enabled = selected.isNotEmpty(),
                            )
                        }
                        NavigationBarItem(
                            selected = false,
                            onClick = { vm.starItems(selected, !allStarred) },
                            icon = {
                                Icon(
                                    if (allStarred) Icons.Default.StarOutline else Icons.Default.Star,
                                    contentDescription = null
                                )
                            },
                            label = { Text(if (allStarred) "Unstar" else "Star") },
                            enabled = selected.isNotEmpty(),
                        )
                        NavigationBarItem(
                            selected = false,
                            onClick = {
                                if (protectedCount > 0) {
                                    vm.showMessage(ProtectedDelete.selectionBlockedMessage(protectedCount))
                                } else {
                                    vm.trashItems(selected)
                                }
                            },
                            icon = { Icon(Icons.Default.Delete, contentDescription = null, modifier = Modifier.alpha(deleteAlpha)) },
                            label = { Text("Trash", modifier = Modifier.alpha(deleteAlpha)) },
                            enabled = selected.isNotEmpty(),
                        )
                    }
                }
            }
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            // Breadcrumbs row
            if (!state.isSpecial) {
                val crumbs = remember(state.path) { FolderPaths.crumbs(state.path) }
                if (crumbs.size > 1) {
                    val clipboard = LocalClipboardManager.current
                    // The current folder's ▾ menu, like Google Drive's
                    val folderActions = buildList {
                        if (!state.isTrash) add(PathAction("New folder", Icons.Default.CreateNewFolder) { showNewFolderDialog = true })
                        if (onUpload != null && !state.isTrash) add(PathAction("Upload here", Icons.Default.Upload) { onUpload(state.path) })
                        if (state.items.isNotEmpty()) add(PathAction("Select items", Icons.Default.Checklist) { vm.enterSelectionMode(state.items.first()) })
                        add(PathAction("Copy link to this folder", Icons.Default.Link, divider = isNotEmpty()) {
                            clipboard.setText(AnnotatedString(FolderPaths.webLink(api.baseUrl, state.path)))
                            vm.showMessage("Link to this folder copied")
                        })
                    }
                    PathBar(
                        crumbs = crumbs,
                        onOpen = { path -> if (onNavigateCrumb != null) onNavigateCrumb(path) else onNavigateFolder(path) },
                        actions = folderActions,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 2.dp),
                    )
                    HorizontalDivider(
                        color = DividerDefaults.color.copy(alpha = 0.5f),
                    )
                }
            }

            PullToRefreshBox(
                isRefreshing = state.refreshing,
                onRefresh = { haptics.confirm(); vm.refresh() },
                modifier = Modifier.fillMaxSize(),
            ) {
                when {
                    state.loading && state.items.isEmpty() -> {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator()
                        }
                    }

                    state.error != null && state.items.isEmpty() -> {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                modifier = Modifier.padding(24.dp),
                            ) {
                                Text(
                                    text = state.error ?: "Failed to load",
                                    color = MaterialTheme.colorScheme.error,
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                Spacer(modifier = Modifier.height(12.dp))
                                Button(onClick = vm::refresh) {
                                    Icon(Icons.Default.Refresh, contentDescription = null)
                                    Spacer(modifier = Modifier.size(8.dp))
                                    Text("Try again")
                                }
                            }
                        }
                    }

                    !state.loading && state.items.isEmpty() -> {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            val emptyText = when {
                                state.isTrash -> "Trash is empty"
                                state.isStarred -> "No starred items"
                                state.isInbox -> "Telegram inbox is empty"
                                state.isRecent -> "No recent files"
                                else -> "This folder is empty"
                            }
                            Text(
                                text = emptyText,
                                style = MaterialTheme.typography.bodyLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }

                    else -> {
                        if (!state.isGrid) {
                            LazyColumn(
                                state = listState,
                                // The last row scrolls clear of the Upload button
                                contentPadding = PaddingValues(top = 4.dp, bottom = FabClearance),
                                modifier = Modifier.fillMaxSize(),
                            ) {
                                items(state.items, key = { it.id }) { item ->
                                    FileRow(
                                        item = item,
                                        api = api,
                                        isSelectionMode = state.isSelectionMode,
                                        isSelected = item.id in state.selectedIds,
                                        onToggleSelect = { vm.toggleSelection(item) },
                                        onClick = {
                                            if (state.isTrash) {
                                                infoItem = item
                                            } else if (item.isFolder) {
                                                onNavigateFolder(FolderPaths.childPath(item))
                                            } else if (!onOpenFile(item, state.items)) {
                                                infoItem = item
                                            }
                                        },
                                        onLongClick = {
                                            if (!state.isSelectionMode) {
                                                vm.enterSelectionMode(item)
                                            } else {
                                                vm.toggleSelection(item)
                                            }
                                        },
                                        onOpenActions = { actionItem = item },
                                        offline = item.id in offlineIds,
                                    )
                                }
                                if (state.loadingMore) {
                                    item {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(16.dp),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            CircularProgressIndicator(modifier = Modifier.size(24.dp))
                                        }
                                    }
                                }
                            }
                        } else {
                            LazyVerticalGrid(
                                columns = GridCells.Adaptive(minSize = 160.dp),
                                state = gridState,
                                contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 8.dp, bottom = FabClearance),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.fillMaxSize(),
                            ) {
                                items(state.items, key = { it.id }) { item ->
                                    FileGridCard(
                                        item = item,
                                        api = api,
                                        isSelectionMode = state.isSelectionMode,
                                        isSelected = item.id in state.selectedIds,
                                        onToggleSelect = { vm.toggleSelection(item) },
                                        onClick = {
                                            if (state.isTrash) {
                                                infoItem = item
                                            } else if (item.isFolder) {
                                                onNavigateFolder(FolderPaths.childPath(item))
                                            } else if (!onOpenFile(item, state.items)) {
                                                infoItem = item
                                            }
                                        },
                                        onLongClick = {
                                            if (!state.isSelectionMode) {
                                                vm.enterSelectionMode(item)
                                            } else {
                                                vm.toggleSelection(item)
                                            }
                                        },
                                        onOpenActions = { actionItem = item },
                                    )
                                }
                                if (state.loadingMore) {
                                    item(span = { GridItemSpan(maxLineSpan) }) {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(16.dp),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            CircularProgressIndicator(modifier = Modifier.size(24.dp))
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // ── Dialogs & Sheets ────────────────────────────────────────────────────────

    if (showSortSheet) {
        SortViewSheet(
            sortBy = state.sortBy,
            ascending = state.ascending,
            isGrid = state.isGrid,
            onSortChange = vm::setSort,
            onViewModeChange = vm::setViewMode,
            onDismiss = { showSortSheet = false },
        )
    }

    actionItem?.let { target ->
        ItemActionSheet(
            item = target,
            api = api,
            isTrash = state.isTrash,
            isInbox = state.isInbox,
            onOpenFolder = if (target.isFolder) {
                { folder -> onNavigateFolder(FolderPaths.childPath(folder)) }
            } else null,
            onInfo = { infoItem = it },
            onRename = { renameItem = it },
            onMove = { folderPickerTarget = listOf(it) to FolderPickerMode.MOVE },
            onCopy = { folderPickerTarget = listOf(it) to FolderPickerMode.COPY },
            onToggleStar = { vm.toggleStar(it) },
            onTrash = { vm.trashItems(listOf(it)) },
            onRestore = { vm.restoreItems(listOf(it)) },
            onDeleteForever = { deleteForeverItems = listOf(it) },
            onDownload = onDownload,
            onMoveToVault = { vm.moveToVault(it) },
            onCopyToDrive = onCopyToDrive,
            onShare = onShare,
            onShareWithPeople = if (state.isInbox || state.isTrash) null else ({ sharingItem = it }),
            onOpenWith = onOpenWith,
            onCompress = if (canArchive) { { compressItems = listOf(it) } } else null,
            onAddToPlaylist = onAddToPlaylist?.let { add -> { item: FileItem -> add(listOf(item)) } },
            isOffline = if (target.isFolder) FolderPaths.childPath(target) in offlineFolders else target.id in offlineIds,
            onToggleOffline = onToggleOffline,
            // Removing protection asks for the password (or an emailed code) in its own dialog
            onToggleProtected = { vm.setProtected(it, !it.protected) },
            onFolderColor = { colorItem = it },
            onDismiss = { actionItem = null },
        )
    }

    sharingItem?.let { target ->
        var changed by remember(target.id) { mutableStateOf(false) }
        com.backendforge.telestore.ui.sharing.ShareSheet(
            api = api,
            itemId = target.id,
            itemName = target.name,
            onChanged = { changed = true },
            onDismiss = {
                sharingItem = null
                // The "Shared" marker follows
                if (changed) vm.refresh()
            },
        )
    }

    compressItems?.let { items ->
        CompressDialog(
            items = items,
            onDismiss = { compressItems = null },
            onConfirm = { name ->
                compressItems = null
                vm.compress(items, name)
            },
        )
    }

    infoItem?.let { target ->
        FileInfoSheet(
            item = target,
            api = api,
            onDismiss = { infoItem = null },
        )
    }

    renameItem?.let { target ->
        RenameDialog(
            initialName = target.name,
            isFolder = target.isFolder,
            onDismiss = { renameItem = null },
            onConfirm = { newName ->
                renameItem = null
                vm.rename(target, newName)
            },
        )
    }

    if (showNewFolderDialog) {
        NewFolderDialog(
            onDismiss = { showNewFolderDialog = false },
            onConfirm = { name ->
                showNewFolderDialog = false
                vm.createFolder(name)
            },
        )
    }

    if (showEmptyTrashDialog) {
        ConfirmDialog(
            title = "Empty trash?",
            message = "All items in the trash will be permanently deleted, except protected ones. This action cannot be undone.",
            confirmText = "Empty trash",
            isDestructive = true,
            onDismiss = { showEmptyTrashDialog = false },
            onConfirm = {
                showEmptyTrashDialog = false
                vm.emptyTrash()
            },
        )
    }

    colorItem?.let { target ->
        FolderColorDialog(
            folder = target,
            onPick = { color ->
                colorItem = null
                vm.setFolderColor(target, color)
            },
            onDismiss = { colorItem = null },
        )
    }

    deleteForeverItems?.let { targets ->
        val title = if (targets.size == 1) "Delete '${targets.first().name}' forever?" else "Delete ${targets.size} items forever?"
        ConfirmDialog(
            title = title,
            message = "This action cannot be undone.",
            confirmText = "Delete forever",
            isDestructive = true,
            onDismiss = { deleteForeverItems = null },
            onConfirm = {
                deleteForeverItems = null
                vm.deleteForeverItems(targets)
            },
        )
    }

    folderPickerTarget?.let { (targets, mode) ->
        val title = if (mode == FolderPickerMode.MOVE) "Move to folder" else "Copy to folder"
        val label = if (mode == FolderPickerMode.MOVE) "Move here" else "Copy here"
        FolderPickerSheet(
            title = title,
            confirmActionLabel = label,
            sourceItems = targets,
            api = api,
            onSelectFolder = { dest ->
                folderPickerTarget = null
                if (mode == FolderPickerMode.MOVE) {
                    vm.moveItems(targets, dest)
                } else {
                    vm.copyItems(targets, dest)
                }
            },
            onDismiss = { folderPickerTarget = null },
        )
    }
}
