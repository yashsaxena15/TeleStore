package com.backendforge.telestore.ui.photos

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.DeleteForever
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.LockOpen
import androidx.compose.material.icons.outlined.RemoveCircleOutline
import androidx.compose.material.icons.outlined.RestoreFromTrash
import androidx.compose.material.icons.outlined.StarOutline
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.BottomAppBar
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.backendforge.telestore.core.ApiException
import com.backendforge.telestore.core.FileItem
import com.backendforge.telestore.core.FileKind
import com.backendforge.telestore.core.PhotoAction
import com.backendforge.telestore.core.PhotoCollection
import com.backendforge.telestore.core.PhotoLibrary
import com.backendforge.telestore.core.Timeline
import com.backendforge.telestore.core.photos
import com.backendforge.telestore.data.AppContainer
import com.backendforge.telestore.data.PhotoSource
import com.backendforge.telestore.ui.components.FileThumbnail
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** An album, Favourites, Archive, Trash, Videos, Recently added or the Locked folder: its photos and videos, newest first, page by page. */
class PhotoCollectionViewModel(
    private val container: AppContainer,
    val collection: PhotoCollection,
    private val albumPath: String?,
) : ViewModel() {
    data class State(
        val items: List<FileItem> = emptyList(),
        val loading: Boolean = true,
        val loadingMore: Boolean = false,
        val hasMore: Boolean = false,
        val error: String? = null,
        val selected: Set<String> = emptySet(),
        val message: String? = null,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()
    private var page = 0

    init {
        refresh()
    }

    fun refresh() {
        page = 0
        _state.update { it.copy(loading = true, error = null) }
        load(replace = true)
    }

    fun loadMore() {
        val s = _state.value
        if (s.loading || s.loadingMore || !s.hasMore) return
        _state.update { it.copy(loadingMore = true) }
        load(replace = false)
    }

    private fun load(replace: Boolean) = viewModelScope.launch {
        val listing = collection.request(albumPath)
        try {
            val next = container.api().listFiles(
                path = listing.path, page = page + 1, pageSize = PAGE, sortBy = listing.sort, ascending = false,
                mediaOnly = listing.mediaOnly, under = listing.under, album = listing.album, deviceFolder = listing.deviceFolder,
            )
            page += 1
            val files = next.files.filter { !it.isFolder }
            _state.update {
                it.copy(
                    items = if (replace) files else it.items + files.filter { f -> it.items.none { e -> e.id == f.id } },
                    loading = false, loadingMore = false, hasMore = next.files.size >= PAGE,
                )
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            _state.update { it.copy(loading = false, loadingMore = false, error = (e as? ApiException)?.message ?: "Couldn't load these photos.") }
        }
    }

    fun toggle(item: FileItem) = _state.update {
        it.copy(selected = if (item.id in it.selected) it.selected - item.id else it.selected + item.id)
    }

    fun clearSelection() = _state.update { it.copy(selected = emptySet()) }
    fun dismissMessage() = _state.update { it.copy(message = null) }

    /** The album shown (one you made), or null: a phone folder's album fills itself. */
    val albumId: String? = PhotoLibrary.albumId(albumPath)

    /** Takes the selection out of the album only: the photos stay in Photos. */
    fun removeSelectedFromAlbum() {
        val id = albumId ?: return
        val items = _state.value.items.filter { it.id in _state.value.selected }
        if (items.isEmpty()) return
        viewModelScope.launch {
            try {
                container.api().removeFromAlbum(id, items)
                val gone = items.map { it.id }.toSet()
                _state.update { s ->
                    s.copy(
                        items = s.items.filter { it.id !in gone }, selected = emptySet(),
                        message = "Removed ${if (items.size == 1) "1 item" else "${items.size} items"} from the album. Still in Photos.",
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = (e as? ApiException)?.message ?: "Couldn't remove them from the album.") }
            }
        }
    }

    fun renameAlbum(name: String, onDone: (String) -> Unit) {
        val id = albumId ?: return
        viewModelScope.launch {
            try {
                container.api().renameAlbum(id, name)
                onDone(name.trim())
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = (e as? ApiException)?.message ?: "Couldn't rename the album.") }
            }
        }
    }

    /** The album goes; its photos stay in Photos. */
    fun deleteAlbum(onDone: () -> Unit) {
        val id = albumId ?: return
        viewModelScope.launch {
            try {
                container.api().deleteAlbum(id)
                onDone()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = (e as? ApiException)?.message ?: "Couldn't delete the album.") }
            }
        }
    }

    /** [action] on the selection (or [items]); those that no longer belong here leave the grid. */
    fun apply(action: PhotoAction, items: List<FileItem> = _state.value.items.filter { it.id in _state.value.selected }) {
        if (items.isEmpty()) return
        viewModelScope.launch {
            try {
                container.api().photos(action, items)
                val gone = if (collection.leaves(action)) items.map { it.id }.toSet() else emptySet()
                _state.update { s ->
                    s.copy(
                        items = s.items.filter { it.id !in gone }.map { item ->
                            if (items.none { it.id == item.id }) item else when (action) {
                                PhotoAction.FAVORITE -> item.copy(photoFavorite = true)
                                PhotoAction.UNFAVORITE -> item.copy(photoFavorite = false)
                                else -> item
                            }
                        },
                        selected = emptySet(),
                        message = if (items.size == 1) action.done else "${action.done}: ${items.size} items",
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = (e as? ApiException)?.message ?: "That didn't work. Try again.") }
            }
        }
    }

    /** Trash: everything in it leaves Photos for good (its files stay in Files). */
    fun emptyTrash() = viewModelScope.launch {
        // Every page first: the whole Trash, not only what has been scrolled to
        while (_state.value.hasMore) {
            val before = _state.value.items.size
            _state.update { it.copy(loadingMore = true) }
            load(replace = false).join()
            if (_state.value.items.size == before) break
        }
        apply(PhotoAction.DELETE_FOREVER, _state.value.items)
    }

    private companion object {
        const val PAGE = 150
    }
}

/** A row of the grid: a day's heading, or one photo. */
private sealed interface GridRow {
    data class Day(val key: String, val label: String) : GridRow
    data class Photo(val item: FileItem) : GridRow
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
fun PhotoCollectionScreen(
    vm: PhotoCollectionViewModel,
    container: AppContainer,
    title: String,
    onBack: () -> Unit,
    /** The viewer, with this grid's photos and where to start. */
    onOpenPhotos: (List<PhotoSource>, Int) -> Unit,
    /** Buttons at the right of the top bar (the Locked folder's Lock). */
    topActions: @Composable RowScope.() -> Unit = {},
) = PhotosTheme {
    val state by vm.state.collectAsStateWithLifecycle()
    val api = container.api()
    val collection = vm.collection
    val snackbar = remember { SnackbarHostState() }
    val grid = rememberLazyGridState()
    var confirmEmpty by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    var shownTitle by remember { mutableStateOf(title) }
    var albumMenu by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    var confirmDeleteAlbum by remember { mutableStateOf(false) }
    val selecting = state.selected.isNotEmpty()
    val scope = rememberCoroutineScope()
    val lockGuard = rememberLockGuard(container) { scope.launch { snackbar.showSnackbar(it) } }

    LaunchedEffect(state.message) {
        state.message?.let { snackbar.showSnackbar(it); vm.dismissMessage() }
    }
    // The next page when the end comes near
    LaunchedEffect(grid) {
        snapshotFlow { grid.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0 }.collect { last ->
            if (last >= grid.layoutInfo.totalItemsCount - 30) vm.loadMore()
        }
    }

    val rows = remember(state.items) {
        if (!collection.byDay) return@remember state.items.map<FileItem, GridRow> { GridRow.Photo(it) }
        Timeline.days(state.items).flatMapIndexed { i, day -> listOf<GridRow>(GridRow.Day("day-$i-${day.date}", day.label)) + day.items.map { GridRow.Photo(it) } }
    }

    Scaffold(
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            TopAppBar(
                navigationIcon = {
                    if (selecting) IconButton(onClick = vm::clearSelection) { Icon(Icons.Filled.Close, contentDescription = "Clear selection") }
                    else IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") }
                },
                title = {
                    if (selecting) Text("${state.selected.size} selected")
                    else Column {
                        Text(shownTitle, maxLines = 1)
                        if (!state.loading) Text(
                            "${state.items.size}${if (state.hasMore) "+" else ""} item${if (state.items.size == 1) "" else "s"}",
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                actions = {
                    if (!selecting) topActions()
                    if (!selecting && vm.albumId != null) Box {
                        IconButton(onClick = { albumMenu = true }) { Icon(Icons.Filled.MoreVert, contentDescription = "Album options") }
                        DropdownMenu(expanded = albumMenu, onDismissRequest = { albumMenu = false }) {
                            DropdownMenuItem(text = { Text("Rename album") }, onClick = { albumMenu = false; renaming = true })
                            DropdownMenuItem(text = { Text("Delete album") }, onClick = { albumMenu = false; confirmDeleteAlbum = true })
                        }
                    }
                    if (!selecting && collection == PhotoCollection.TRASH && state.items.isNotEmpty()) {
                        TextButton(onClick = { confirmEmpty = true }) { Text("Empty trash") }
                    }
                },
            )
        },
        bottomBar = {
            if (selecting) BottomAppBar {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                    if (vm.albumId != null) Column(
                        Modifier.clip(RoundedCornerShape(12.dp)).clickable(onClick = vm::removeSelectedFromAlbum).padding(horizontal = 10.dp, vertical = 4.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Icon(Icons.Outlined.RemoveCircleOutline, contentDescription = null)
                        Text("Remove", style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(top = 4.dp))
                    }
                    collection.actions.forEach { action ->
                        SelectionAction(action) {
                            when (action) {
                                PhotoAction.DELETE_FOREVER -> confirmDelete = true
                                PhotoAction.LOCK -> lockGuard.run { vm.apply(action) }
                                else -> vm.apply(action)
                            }
                        }
                    }
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            when {
                state.loading -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                state.error != null && state.items.isEmpty() -> Column(Modifier.align(Alignment.Center), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(state.error ?: "", color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = vm::refresh) { Text("Try again") }
                }
                state.items.isEmpty() -> Text(
                    when (collection) {
                        PhotoCollection.FAVORITES -> "Tap ☆ on a photo to add it to Favourites."
                        PhotoCollection.ARCHIVE -> "Archived photos stay out of your timeline."
                        PhotoCollection.TRASH -> "Nothing in Trash."
                        PhotoCollection.ALBUM -> "This album is empty."
                        PhotoCollection.VIDEOS -> "No videos yet."
                        PhotoCollection.RECENT -> "Nothing added yet."
                        PhotoCollection.LOCKED -> "Nothing here yet. Use \"Move to Locked folder\" on a photo to hide it here."
                    },
                    color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.align(Alignment.Center).padding(32.dp),
                )
                else -> LazyVerticalGrid(
                    columns = GridCells.Adaptive(minSize = 92.dp),
                    state = grid,
                    contentPadding = PaddingValues(bottom = 24.dp),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    if (collection == PhotoCollection.TRASH) item(span = { GridItemSpan(maxLineSpan) }) {
                        Surface(shape = RoundedCornerShape(12.dp), color = MaterialTheme.colorScheme.surfaceContainer, modifier = Modifier.padding(12.dp)) {
                            Text(
                                "Items in Trash leave Photos after ${PhotoCollection.TRASH_DAYS} days. Their files stay in Files.",
                                style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(12.dp),
                            )
                        }
                    }
                    items(rows, key = { row -> if (row is GridRow.Photo) row.item.id else (row as GridRow.Day).key }, span = { row ->
                        GridItemSpan(if (row is GridRow.Day) maxLineSpan else 1)
                    }) { row ->
                        when (row) {
                            is GridRow.Day -> Text(
                                row.label, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(start = 12.dp, top = 16.dp, bottom = 8.dp),
                            )
                            is GridRow.Photo -> PhotoTile(
                                item = row.item, api = api, selected = row.item.id in state.selected,
                                onClick = {
                                    if (selecting) vm.toggle(row.item) else {
                                        val items = state.items
                                        onOpenPhotos(items.map { PhotoSource(it) }, items.indexOfFirst { it.id == row.item.id }.coerceAtLeast(0))
                                    }
                                },
                                onLongClick = { vm.toggle(row.item) },
                            )
                        }
                    }
                    if (state.loadingMore) item(span = { GridItemSpan(maxLineSpan) }) {
                        Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp)) }
                    }
                }
            }
        }
    }

    LockGuardDialog(lockGuard, container)
    if (confirmEmpty) AlertDialog(
        onDismissRequest = { confirmEmpty = false },
        title = { Text("Empty trash?") },
        text = { Text("Everything in Trash leaves Photos for good. Their files stay in Files.") },
        confirmButton = { TextButton(onClick = { confirmEmpty = false; vm.emptyTrash() }) { Text("Empty trash", color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(onClick = { confirmEmpty = false }) { Text("Cancel") } },
    )
    if (renaming) {
        var name by remember { mutableStateOf(shownTitle) }
        AlertDialog(
            onDismissRequest = { renaming = false },
            title = { Text("Rename album") },
            text = { OutlinedTextField(value = name, onValueChange = { name = it }, singleLine = true, label = { Text("Album name") }) },
            confirmButton = {
                TextButton(enabled = name.isNotBlank(), onClick = { renaming = false; vm.renameAlbum(name) { shownTitle = it } }) { Text("Rename") }
            },
            dismissButton = { TextButton(onClick = { renaming = false }) { Text("Cancel") } },
        )
    }
    if (confirmDeleteAlbum) AlertDialog(
        onDismissRequest = { confirmDeleteAlbum = false },
        title = { Text("Delete album?") },
        text = { Text("\"$shownTitle\" goes. Its photos and videos stay in Photos and in your other albums.") },
        confirmButton = { TextButton(onClick = { confirmDeleteAlbum = false; vm.deleteAlbum(onBack) }) { Text("Delete album", color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(onClick = { confirmDeleteAlbum = false }) { Text("Cancel") } },
    )
    if (confirmDelete) AlertDialog(
        onDismissRequest = { confirmDelete = false },
        title = { Text("Delete forever from Photos?") },
        text = { Text("${state.selected.size} item(s) leave Photos for good. Their files stay in Files.") },
        confirmButton = { TextButton(onClick = { confirmDelete = false; vm.apply(PhotoAction.DELETE_FOREVER) }) { Text("Delete forever", color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
    )
}

/** A selection's action at the bottom: its icon over its name. */
@Composable
private fun SelectionAction(action: PhotoAction, onClick: () -> Unit) {
    val icon = when (action) {
        PhotoAction.FAVORITE -> Icons.Outlined.StarOutline
        PhotoAction.UNFAVORITE -> Icons.Filled.Star
        PhotoAction.ARCHIVE -> Icons.Outlined.Archive
        PhotoAction.UNARCHIVE -> Icons.Outlined.Unarchive
        PhotoAction.TRASH -> Icons.Outlined.Delete
        PhotoAction.RESTORE -> Icons.Outlined.RestoreFromTrash
        PhotoAction.DELETE_FOREVER -> Icons.Outlined.DeleteForever
        PhotoAction.LOCK -> Icons.Outlined.Lock
        PhotoAction.UNLOCK -> Icons.Outlined.LockOpen
    }
    val tint = if (action == PhotoAction.DELETE_FOREVER) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface
    val label = when (action) {
        PhotoAction.TRASH -> "Trash"
        PhotoAction.UNFAVORITE -> "Unfavourite"
        else -> action.label
    }
    Column(
        Modifier.clip(RoundedCornerShape(12.dp)).clickable(onClick = onClick).padding(horizontal = 10.dp, vertical = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(icon, contentDescription = null, tint = tint)
        Text(label, color = tint, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(top = 4.dp))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PhotoTile(item: FileItem, api: com.backendforge.telestore.core.TeleStoreApi, selected: Boolean, onClick: () -> Unit, onLongClick: () -> Unit) {
    Box(Modifier.aspectRatio(1f).combinedClickable(onClick = onClick, onLongClick = onLongClick)) {
        FileThumbnail(item = item, api = api, modifier = Modifier.fillMaxSize().padding(if (selected) 10.dp else 0.dp), shapeRadius = if (selected) 10.dp else 0.dp)
        if (item.kind == FileKind.VIDEO) Icon(
            Icons.Filled.PlayArrow, contentDescription = "Video", tint = Color.White,
            modifier = Modifier.align(Alignment.TopEnd).padding(4.dp).size(18.dp).background(Color(0x66000000), CircleShape),
        )
        if (selected) Icon(
            Icons.Filled.CheckCircle, contentDescription = "Selected", tint = MaterialTheme.colorScheme.primary,
            modifier = Modifier.align(Alignment.TopStart).padding(4.dp).size(22.dp).background(Color.White, CircleShape),
        )
    }
}
