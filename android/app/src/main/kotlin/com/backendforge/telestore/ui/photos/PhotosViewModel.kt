package com.backendforge.telestore.ui.photos

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.backendforge.telestore.backup.BackupWorker
import com.backendforge.telestore.backup.PhoneMedia
import com.backendforge.telestore.core.ApiException
import com.backendforge.telestore.core.FileItem
import com.backendforge.telestore.core.LocalPhoto
import com.backendforge.telestore.core.Memory
import com.backendforge.telestore.core.PhotoDay
import com.backendforge.telestore.core.PhotoEntry
import com.backendforge.telestore.core.PhotoMerge
import com.backendforge.telestore.core.PhotosLayout
import com.backendforge.telestore.core.PhotosVisibility
import com.backendforge.telestore.core.SortBy
import com.backendforge.telestore.core.Timeline
import com.backendforge.telestore.data.AppContainer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** An album in "Add to album": its name, folder path, and newest photo (once loaded). */
data class AlbumChoice(val name: String, val path: String, val cover: FileItem?)

data class PhotosState(
    /** The backed-up photos loaded so far (server pages). */
    val items: List<FileItem> = emptyList(),
    /** Every photo and video on this phone (empty without the permission). */
    val local: List<LocalPhoto> = emptyList(),
    /** Phone and server together, newest first. */
    val entries: List<PhotoEntry> = emptyList(),
    val days: List<PhotoDay> = emptyList(),
    val memories: List<Memory> = emptyList(),
    val page: Int = 0,
    val hasNext: Boolean = true,
    val loading: Boolean = false,
    val error: String? = null,
    /** TeleStore may read the phone's photos. */
    val canReadPhone: Boolean = true,
    /** Photos and videos on this phone that are safely backed up ("Free up space" can remove them here). */
    val freeable: Int = 0,
    /** Entry ids ([PhotoEntry.id]): the server id, or "local:<key>" for a photo only on the phone. */
    val selected: Set<String> = emptySet(),
    /** Places under each day's heading, by [PhotoDay.date] ("" when unknown); filled in as days show. */
    val places: Map<java.time.LocalDate, String> = emptyMap(),
    /** Albums for "Add to album" (loaded when a selection starts). */
    val albums: List<AlbumChoice> = emptyList(),
    val message: String? = null,
) {
    val selecting: Boolean get() = selected.isNotEmpty()
}

/**
 * The Photos timeline: every photo and video on this phone and in the backup, newest taken first,
 * grouped by day. Server pages load as you scroll; the phone is read all at once.
 */
class PhotosViewModel(private val container: AppContainer) : ViewModel() {
    private val _state = MutableStateFlow(PhotosState())
    val state: StateFlow<PhotosState> = _state.asStateFlow()
    private var job: Job? = null
    private var scanJob: Job? = null
    private var mergeJob: Job? = null
    /** Bumped by refresh: a reply for an older load is dropped. */
    private var generation = 0
    /** The phone items the backup has done, so they get the cloud mark before their server copy loads. */
    private var backedUpKeys: Set<String> = emptySet()
    private var albumsJob: Job? = null
    private val dayPlaces = com.backendforge.telestore.photos.DayPlaces(container.context)
    /** Days whose places are being looked up, so each is asked once at a time. */
    private val placesAsked = HashSet<java.time.LocalDate>()

    init {
        loadMore()
        scanPhone()
        // A finished backup or upload shows up straight away
        viewModelScope.launch { container.transfers.store.uploaded.collect { refresh() } }
        // So does anything changed in the viewer (archived, trashed, added to an album, new date)
        viewModelScope.launch { container.photosChanged.collect { refresh() } }
        // Choosing other albums (or videos on/off) in Backup changes which phone photos show
        viewModelScope.launch {
            container.backup.settings.map { it.albums to it.includeVideos }.distinctUntilChanged().drop(1).collect { scanPhone() }
        }
        // So do the "content from other apps" switches on the Photos view page
        viewModelScope.launch {
            container.settings.photosView.map { it.copy(layout = PhotosLayout.DAY, stackSimilar = false) }.distinctUntilChanged().drop(1).collect { scanPhone() }
        }
        // Each photo the backup finishes gets its cloud mark
        viewModelScope.launch {
            container.backup.status.map { it.done to it.running }.distinctUntilChanged().drop(1).collect {
                backedUpKeys = withContext(Dispatchers.IO) { container.backup.backedUpKeys() }
                remerge()
            }
        }
    }

    /** Reloads from the newest; what's on screen stays until the new list arrives. */
    fun refresh() {
        job?.cancel()
        generation++
        placesAsked.clear()
        _state.update { it.copy(page = 0, hasNext = true, loading = false, error = null, selected = emptySet()) }
        loadMore()
        scanPhone()
    }

    fun loadMore() {
        val s = _state.value
        if (s.loading || !s.hasNext) return
        val gen = generation
        _state.update { it.copy(loading = true, error = null) }
        job = viewModelScope.launch {
            try {
                // Only the phone backup folder (and its album folders), not every photo in the account
                val page = container.api().listFiles(
                    path = "all", page = s.page + 1, pageSize = 200, sortBy = SortBy.TAKEN, ascending = false,
                    mediaOnly = true, under = container.backup.settings.value.destination,
                )
                if (gen != generation) return@launch
                _state.update {
                    // Page 1 replaces the list (a refresh); later pages add to it, never twice the same photo
                    val items = (if (s.page == 0) page.files else it.items + page.files).distinctBy { f -> f.id }
                    it.copy(
                        items = items,
                        memories = if (s.page == 0) Timeline.memories(items) else it.memories,
                        page = s.page + 1, hasNext = page.pagination?.hasNext ?: false, loading = false,
                    )
                }
                remerge()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (gen == generation) {
                    _state.update { it.copy(loading = false, error = (e as? ApiException)?.message ?: "Couldn't load your backed-up photos.") }
                    // The phone's photos still show
                    remerge()
                }
            }
        }
    }

    /** Reads the phone's photos and videos again (on load, refresh, and when the screen comes back). */
    fun scanPhone() {
        scanJob?.cancel()
        scanJob = viewModelScope.launch {
            val context = container.context
            val (canRead, local, keys) = withContext(Dispatchers.IO) {
                if (!PhoneMedia.canRead(context)) Triple(false, emptyList<LocalPhoto>(), emptySet<String>())
                else {
                    val all = PhoneMedia.scan(context).map { p ->
                        LocalPhoto(
                            key = p.key, name = p.name, size = p.size, takenAtMillis = p.takenAt, video = p.video,
                            uri = p.uri.toString(), bucketId = p.bucketId, bucket = p.bucket, durationMs = p.durationMs,
                        )
                    }
                    // The albums chosen in Backup, plus other apps' albums as "Photos view" allows
                    val settings = container.backup.settings.value
                    val keys = container.backup.backedUpKeys()
                    Triple(true, PhotosVisibility.visible(all, settings.albums, settings.includeVideos, container.settings.photosView.value, keys), keys)
                }
            }
            backedUpKeys = keys
            _state.update { it.copy(local = local, canReadPhone = canRead) }
            remerge()
        }
    }

    /** Puts the phone and server lists together again, off the main thread; the newest call wins. */
    private fun remerge() {
        mergeJob?.cancel()
        mergeJob = viewModelScope.launch {
            val s = _state.value
            val keys = backedUpKeys
            val (entries, days) = withContext(Dispatchers.Default) {
                // After a failed page all phone photos show: retrying re-sorts them anyway
                val merged = PhotoMerge.merge(s.items, s.local, keys, serverHasMore = s.hasNext && s.error == null)
                merged to PhotoMerge.days(merged)
            }
            val freeable = s.local.count { it.key in keys }
            _state.update {
                val ids = entries.mapTo(HashSet()) { e -> e.id }
                it.copy(entries = entries, days = days, freeable = freeable, selected = it.selected.filterTo(HashSet()) { id -> id in ids })
            }
            shareDurations(entries)
        }
    }

    /** Server ids whose video length this app already sent (once each per run). */
    private val durationsSent = HashSet<String>()

    /**
     * Older backups have no video length on the server. When the phone still has the video, its
     * length is sent (20 at a time), so the website and other phones show "0:38" too.
     */
    private fun shareDurations(entries: List<PhotoEntry>) {
        val todo = entries.filter { e ->
            val server = e.server
            e.video && server != null && server.duration == null && (e.local?.durationMs ?: 0) > 0 && server.id !in durationsSent
        }.take(20)
        if (todo.isEmpty()) return
        todo.forEach { durationsSent += it.server!!.id }
        viewModelScope.launch {
            todo.forEach { e -> runCatching { container.api().setDuration(e.server!!, e.local!!.durationMs / 1000.0) } }
        }
    }

    /** Looks up where the day's phone photos were taken, once per day (called as its heading shows). */
    fun loadPlaces(day: PhotoDay) {
        val date = day.date ?: return
        if (date in _state.value.places || !placesAsked.add(date)) return
        val uris = day.entries.mapNotNull { e -> e.local?.takeIf { !it.video }?.uri }
        if (uris.isEmpty()) return
        viewModelScope.launch {
            val found = runCatching { dayPlaces.forDay(uris) }.getOrDefault("")
            // A day with no place stays asked until a refresh (then its photos are read again)
            if (found.isNotEmpty()) _state.update { it.copy(places = it.places + (date to found)) }
        }
    }

    /** "New album" from +: a folder in the backup folder (where the albums are); [onMade] gets its path. */
    fun newAlbum(name: String, onMade: (String) -> Unit) {
        val clean = name.trim().replace('/', '-')
        if (clean.isEmpty()) return
        val path = container.backup.settings.value.destination.trimEnd('/') + "/" + clean
        viewModelScope.launch {
            try {
                container.api().createFolderPath(path)
                _state.update { it.copy(message = "Album \"$clean\" created") }
                onMade(path)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = (e as? ApiException)?.message ?: "Couldn't create the album.") }
            }
        }
    }

    /** "Upload from phone" from +: the picked photos go to Uploads in the backup folder, so they show here. */
    fun uploadFromPhone(uris: List<android.net.Uri>) {
        if (uris.isEmpty()) return
        val folder = container.backup.settings.value.destination.trimEnd('/') + "/Uploads"
        viewModelScope.launch {
            try {
                container.api().createFolderPath(folder)
                val files = withContext(Dispatchers.IO) { uris.map { com.backendforge.telestore.transfers.describe(container.context, it) } }
                val skipped = container.transfers.upload(files, folder)
                val queued = files.size - skipped.size
                _state.update {
                    it.copy(message = if (queued > 0) "Uploading $queued item${if (queued != 1) "s" else ""}. See Transfers." else "Couldn't read the picked items.")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = (e as? ApiException)?.message ?: "Couldn't start the upload.") }
            }
        }
    }

    /** Pinch: Month → Day → Comfortable (bigger photos), and back. Remembered like the Photos view page. */
    fun zoom(bigger: Boolean) {
        val view = container.settings.photosView.value
        val next = if (bigger) view.layout.bigger() else view.layout.smaller()
        if (next != view.layout) container.settings.setPhotosView(view.copy(layout = next))
    }

    fun toggle(entry: PhotoEntry) = _state.update {
        it.copy(selected = if (entry.id in it.selected) it.selected - entry.id else it.selected + entry.id)
    }

    /** A stack of similar photos is picked (or dropped) as one. */
    fun toggleStack(entries: List<PhotoEntry>) = _state.update {
        val ids = entries.map { e -> e.id }.toSet()
        it.copy(selected = if (it.selected.containsAll(ids)) it.selected - ids else it.selected + ids)
    }

    fun toggleDay(day: PhotoDay) = _state.update {
        val ids = day.entries.map { e -> e.id }.toSet()
        it.copy(selected = if (it.selected.containsAll(ids)) it.selected - ids else it.selected + ids)
    }

    fun clearSelection() = _state.update { it.copy(selected = emptySet()) }
    fun dismissMessage() = _state.update { it.copy(message = null) }

    private fun selectedEntries() = _state.value.entries.filter { it.id in _state.value.selected }

    /** The selected photos that are in TeleStore: the server actions only apply to them. */
    private fun selectedItems() = selectedEntries().mapNotNull { it.server }

    fun downloadSelected() {
        val items = selectedItems()
        items.forEach { container.transfers.download(it) }
        _state.update { it.copy(selected = emptySet(), message = "Downloading ${items.size} item${if (items.size != 1) "s" else ""}. See Transfers.") }
    }

    /** The albums (folders in the backup folder) with their newest photo, for "Add to album". */
    fun loadAlbums() {
        if (albumsJob?.isActive == true) return
        albumsJob = viewModelScope.launch {
            try {
                val dest = container.backup.settings.value.destination
                val folders = container.api().listFiles(path = dest, pageSize = 200).files.filter { it.isFolder }
                val base = folders.map { AlbumChoice(it.name, com.backendforge.telestore.core.FolderPaths.childPath(it), null) }
                _state.update { it.copy(albums = base) }
                // Covers one by one (a dozen at most), each showing as it arrives
                base.take(12).forEach { album ->
                    val cover = runCatching {
                        container.api().listFiles(path = "all", pageSize = 1, sortBy = SortBy.TAKEN, ascending = false, mediaOnly = true, under = album.path).files.firstOrNull()
                    }.getOrNull() ?: return@forEach
                    _state.update { s -> s.copy(albums = s.albums.map { if (it.path == album.path) it.copy(cover = cover) else it }) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // No albums yet: the sheet still offers "New album"
            }
        }
    }

    /**
     * Moves the selected photos that are in TeleStore into the album (a move, not a copy: the
     * albums are inside the backup folder, so a copy would show twice in Photos).
     */
    fun addSelectedToAlbum(path: String, name: String) {
        val entries = selectedEntries()
        val items = entries.mapNotNull { it.server }.filter { it.path.trimEnd('/') != path.trimEnd('/') }
        val notInTeleStore = entries.count { it.server == null }
        _state.update { it.copy(selected = emptySet()) }
        viewModelScope.launch {
            var moved = 0
            var error: String? = null
            for (item in items) {
                try {
                    container.api().move(item, path)
                    moved++
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    error = error ?: (e as? ApiException)?.message ?: e.message
                }
            }
            _state.update {
                it.copy(
                    message = buildString {
                        append(if (moved > 0) "Added $moved to $name" else if (error == null) "Already in $name" else "Couldn't add to $name: $error")
                        if (notInTeleStore > 0) append(". $notInTeleStore not backed up yet: back them up first")
                    },
                )
            }
            if (moved > 0) refresh()
        }
    }

    /** What sharing the selection sends: the phone's own copies, and TeleStore files for the rest. */
    fun selectionToShare(): Pair<List<android.net.Uri>, List<FileItem>> {
        val entries = selectedEntries()
        val phone = entries.mapNotNull { e -> e.local?.let { android.net.Uri.parse(it.uri) } }
        val server = entries.filter { it.local == null }.mapNotNull { it.server }
        return phone to server
    }

    /** The selected photos whose phone copy is safely backed up ("Delete from device"). */
    fun selectionFreeable(): List<android.net.Uri> =
        selectedEntries().filter { it.backedUp }.mapNotNull { e -> e.local?.let { android.net.Uri.parse(it.uri) } }

    /** The day menu's "Download all": every photo of the day that is in TeleStore. */
    fun downloadDay(day: PhotoDay) {
        val items = day.entries.mapNotNull { it.server }
        items.forEach { container.transfers.download(it) }
        _state.update { it.copy(message = "Downloading ${items.size} item${if (items.size != 1) "s" else ""}. See Transfers.") }
    }

    /** Photos' own Favourites (Files' Starred stays as it is). */
    fun starSelected() {
        val items = selectedItems()
        if (items.isEmpty()) return
        _state.update { it.copy(selected = emptySet()) }
        viewModelScope.launch {
            try {
                container.api().photosBatch(items, favorite = true)
                val ids = items.map { it.id }.toSet()
                _state.update {
                    it.copy(
                        items = it.items.map { f -> if (f.id in ids) f.copy(photoFavorite = true) else f },
                        message = if (items.size == 1) "Added to Favourites" else "Added ${items.size} items to Favourites",
                    )
                }
                remerge()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = (e as? ApiException)?.message ?: "Couldn't add them to Favourites.") }
            }
        }
    }

    /**
     * Photos' own Trash, like Google Photos: they leave the timeline for 30 days, then Photos for
     * good; the files stay in Files (so protection from deletion doesn't apply).
     */
    fun trashSelected() {
        val items = selectedItems()
        if (items.isEmpty()) return
        _state.update { it.copy(selected = emptySet()) }
        viewModelScope.launch {
            try {
                container.api().photosBatch(items, trashed = true)
                val gone = items.map { it.id }.toSet()
                _state.update {
                    it.copy(
                        items = it.items.filterNot { f -> f.id in gone },
                        message = if (items.size == 1) "Moved to Trash" else "Moved ${items.size} items to Trash",
                    )
                }
                remerge()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = (e as? ApiException)?.message ?: "Couldn't move them to Trash.") }
            }
        }
    }

    /** Photos' Locked folder: they leave the timeline (and Files and search) until its PIN opens them. */
    fun lockSelected() {
        val items = selectedItems()
        if (items.isEmpty()) return
        _state.update { it.copy(selected = emptySet()) }
        viewModelScope.launch {
            try {
                container.api().lockedMove(items, locked = true)
                val gone = items.map { it.id }.toSet()
                _state.update {
                    it.copy(
                        items = it.items.filterNot { f -> f.id in gone },
                        message = if (items.size == 1) "Moved to Locked folder" else "Moved ${items.size} items to Locked folder",
                    )
                }
                remerge()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = (e as? ApiException)?.message ?: "Couldn't move them to the Locked folder.") }
            }
        }
    }

    /**
     * Runs the backup now for selected photos that are only on the phone. False when backup is
     * off: the caller opens Backup settings instead (nothing is turned on from here).
     */
    fun backUpSelected(): Boolean {
        val settings = container.backup.settings.value
        if (!settings.enabled) return false
        val phoneOnly = selectedEntries().mapNotNull { e -> e.local?.takeIf { e.phoneOnly } }
        // Only the albums chosen in Backup settings are backed up (none chosen yet = the camera)
        val outside = if (settings.albums.isEmpty()) 0 else phoneOnly.count { it.bucketId !in settings.albums }
        BackupWorker.runNow(container.context, settings)
        _state.update {
            it.copy(
                selected = emptySet(),
                message = if (outside > 0) "Backing up now. $outside of them are in albums that aren't backed up: choose them in Backup settings."
                else "Backing up now",
            )
        }
        return true
    }

    private fun bulk(verb: String, removeOnSuccess: Boolean = false, action: suspend (FileItem) -> Any) {
        val items = selectedItems()
        _state.update { it.copy(selected = emptySet()) }
        viewModelScope.launch {
            val ok = mutableListOf<String>()
            var error: String? = null
            for (item in items) {
                try {
                    action(item)
                    ok += item.id
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    error = error ?: (e as? ApiException)?.message ?: e.message
                }
            }
            _state.update {
                val left = if (removeOnSuccess) it.items.filterNot { f -> f.id in ok } else it.items
                it.copy(
                    items = left,
                    message = if (error == null) "$verb ${ok.size} item${if (ok.size != 1) "s" else ""}" else "${ok.size} done, ${items.size - ok.size} failed: $error",
                )
            }
            remerge()
        }
    }
}
