package com.backendforge.telestore.photos

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.widget.Toast
import me.saket.telephoto.zoomable.zoomable
import me.saket.telephoto.zoomable.rememberZoomableState
import me.saket.telephoto.zoomable.rememberZoomableImageState
import me.saket.telephoto.zoomable.coil3.ZoomableAsyncImage
import me.saket.telephoto.zoomable.ZoomableContentLocation
import me.saket.telephoto.zoomable.ZoomSpec
import coil3.request.ImageRequest
import androidx.media3.common.VideoSize
import androidx.compose.ui.geometry.Size
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.foundation.layout.aspectRatio
import android.view.TextureView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.OptIn
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.VolumeOff
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.Cast
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.DeleteForever
import androidx.compose.material.icons.outlined.RestoreFromTrash
import androidx.compose.material.icons.outlined.ImageSearch
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.LockOpen
import androidx.compose.material.icons.outlined.MobileOff
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.PhotoAlbum
import androidx.compose.material.icons.outlined.Print
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Slideshow
import androidx.compose.material.icons.outlined.StarOutline
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.TextButton
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.print.PrintHelper
import coil3.compose.AsyncImage
import com.backendforge.telestore.player.PlayerMemory
import com.backendforge.telestore.core.ApiException
import com.backendforge.telestore.core.FileItem
import com.backendforge.telestore.core.PhotoCollection
import com.backendforge.telestore.core.PhotoHeadings
import com.backendforge.telestore.core.TeleStoreApi
import com.backendforge.telestore.data.AppContainer
import com.backendforge.telestore.data.FileCache
import com.backendforge.telestore.data.PhotoSource
import com.backendforge.telestore.ui.components.PrivateWhile
import com.backendforge.telestore.ui.components.pullDownOffset
import com.backendforge.telestore.ui.components.pullDownToClose
import com.backendforge.telestore.ui.components.rememberOpenElsewhere
import com.backendforge.telestore.ui.components.rememberPullDownState
import com.backendforge.telestore.ui.photos.LockGuardDialog
import com.backendforge.telestore.ui.photos.PhotosTheme
import com.backendforge.telestore.ui.photos.rememberLockGuard
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The photo and video viewer, laid out like Google Photos: "Nov 1 ›" with the time and place at
 * the top, star and ⋮; Share, Edit, Add to and Trash at the bottom. Tap to hide them; swipe
 * between photos and videos; pinch or double-tap to zoom; pull down to close; swipe up (or
 * About) for the details. A photo on this phone shows from there; one only in TeleStore from the
 * server.
 */
@Composable
fun PhotoViewerScreen(
    photos: List<PhotoSource>,
    startIndex: Int,
    container: AppContainer,
    onBack: () -> Unit,
    /** A downloaded copy on the phone, shown instead of fetching it again. */
    offlineCopy: (FileItem) -> Uri? = { null },
    /** The editor (crop and adjust a photo, trim a video); it saves a copy. Null: no editor (TeleStore's simple viewer). */
    onEdit: ((PhotoSource) -> Unit)? = {},
    /** TeleStore's simple viewer: "Open in TeleStore - Photos" (or "Get…") and what it does. */
    openInApp: Pair<String, () -> Unit>? = null,
    /**
     * TeleStore - Photos: ★ and Trash are Photos' own (like Google Photos), separate from Files'
     * Starred and Trash; deleting here leaves the file in Files. False in TeleStore's own viewer.
     */
    photosMode: Boolean = false,
    /** Opened from Photos' Trash: Restore and Delete forever instead of the usual actions. */
    fromCollection: PhotoCollection? = null,
) = PhotosTheme {
    // Trashed or deleted photos leave the viewer; star and archive changes show straight away
    var list by remember { mutableStateOf(photos) }
    if (list.isEmpty()) {
        LaunchedEffect(Unit) { onBack() }
        return@PhotosTheme
    }
    val api = container.api()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val opener = rememberOpenElsewhere(container)
    val pager = rememberPagerState(initialPage = startIndex.coerceIn(0, list.lastIndex)) { list.size }
    var zoomed by remember { mutableStateOf(false) }
    var chrome by remember { mutableStateOf(true) }
    var menu by remember { mutableStateOf(false) }
    var addTo by remember { mutableStateOf<PhotoSource?>(null) }
    var slideshow by remember { mutableStateOf(false) }
    // Swipe up (or About) shows when and where it was taken, the camera and the file
    var details by remember { mutableStateOf<PhotoSource?>(null) }
    val pull = rememberPullDownState(onBack, onPullUp = { if (!zoomed) details = list.getOrNull(pager.currentPage) })
    val current = list[pager.currentPage.coerceIn(0, list.lastIndex)]

    fun changed() = container.photosChanged.tryEmit(Unit)
    fun toast(text: String) = Toast.makeText(context, text, Toast.LENGTH_SHORT).show()
    fun replace(old: PhotoSource, new: PhotoSource?) {
        list = if (new == null) list.filter { it != old } else list.map { if (it == old) new else it }
    }
    fun serverAction(source: PhotoSource, action: suspend (FileItem) -> Unit) {
        val item = source.item ?: return toast("Back this up first: it's only on this phone.")
        scope.launch {
            try {
                action(item)
                changed()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                toast((e as? ApiException)?.message ?: "That didn't work. Try again.")
            }
        }
    }

    // Android asks "move to trash?" or "delete?" itself for photos on this phone
    var pendingRemoval by remember { mutableStateOf<Pair<PhotoSource, Boolean>?>(null) }
    val phoneRequest = rememberLauncherForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
        val (source, keepServerCopy) = pendingRemoval ?: return@rememberLauncherForActivityResult
        pendingRemoval = null
        if (result.resultCode == Activity.RESULT_OK) {
            // Deleted from the phone: still in TeleStore it stays, shown from there
            replace(source, if (keepServerCopy && source.item != null) source.copy(localUri = null) else null)
            changed()
        }
    }
    fun askPhone(source: PhotoSource, trash: Boolean) {
        val uri = source.localUri ?: return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return toast("Needs Android 11 or newer.")
        val request = if (trash) MediaStore.createTrashRequest(context.contentResolver, listOf(uri), true)
        else MediaStore.createDeleteRequest(context.contentResolver, listOf(uri))
        pendingRemoval = source to !trash
        phoneRequest.launch(IntentSenderRequest.Builder(request.intentSender).build())
    }

    fun trash(source: PhotoSource) {
        val item = source.item
        when {
            // Photos' Trash never touches the file, so protection doesn't apply there
            item?.isProtected == true && !photosMode -> toast("This photo is protected from deletion.")
            item != null -> scope.launch {
                try {
                    if (photosMode) api.setPhotoTrashed(item, true) else api.trash(item)
                    replace(source, null)
                    changed()
                    toast("Moved to Trash")
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    toast((e as? ApiException)?.message ?: "Couldn't move it to Trash.")
                }
            }
            else -> askPhone(source, trash = true)
        }
    }

    val inTrash = fromCollection == PhotoCollection.TRASH
    // The Locked folder: view, share or move out only, and no screenshots
    val inLocked = fromCollection == PhotoCollection.LOCKED
    PrivateWhile(inLocked)
    val lockGuard = rememberLockGuard(container) { toast(it) }
    fun moveToLocked(source: PhotoSource) = serverAction(source) { item ->
        api.lockedMove(listOf(item), locked = true)
        replace(source, null)
        toast("Moved to Locked folder")
    }
    var confirmForever by remember { mutableStateOf<PhotoSource?>(null) }

    /** ★: Photos' own Favourites in Photos, Files' Starred in TeleStore's viewer. Returns the updated item. */
    suspend fun favourite(item: FileItem, on: Boolean): FileItem =
        if (photosMode) {
            api.setPhotoFavorite(item, on)
            item.copy(photoFavorite = on)
        } else item.copy(starred = api.setStarred(item, on))

    fun share(source: PhotoSource) {
        val mime = FileCache.mimeOf(source.name)
        val local = source.localUri
        if (local != null) opener.shareMany(listOf(local), emptyList(), mime) else source.item?.let(opener::share)
    }

    /** Runs [use] with a content address for the photo (fetching a TeleStore-only one first). */
    fun withUri(source: PhotoSource, use: (Uri, String) -> Unit) {
        val local = source.localUri
        val mime = FileCache.mimeOf(source.name)
        when {
            local != null -> try { use(local, mime) } catch (_: ActivityNotFoundException) { toast("No app on this phone can do that.") }
            source.item != null -> opener.withLocalFile(source.item) { use(it.uri, it.mime) }
        }
    }

    // Slideshow: a new photo every 4 seconds until the last one (a tap stops it)
    LaunchedEffect(slideshow, pager.currentPage) {
        if (!slideshow) return@LaunchedEffect
        delay(4_000)
        if (pager.currentPage < list.lastIndex) pager.animateScrollToPage(pager.currentPage + 1) else slideshow = false
    }

    // The black fades as the photo is pulled down, showing it's about to close
    Box(Modifier.fillMaxSize().background(Color.Black.copy(alpha = 1f - 0.6f * pull.progress)).pullDownToClose(pull, enabled = !zoomed)) {
        HorizontalPager(
            state = pager, beyondViewportPageCount = 1,
            key = { list[it].item?.id ?: list[it].localUri.toString() },
            modifier = Modifier.fillMaxSize().pullDownOffset(pull),
        ) { page ->
            val source = list[page]
            val onTap = { if (slideshow) slideshow = false else chrome = !chrome }
            if (source.video && page != pager.currentPage) {
                // Only the video on screen has a player (each one reads ahead into memory); the
                // pages beside it show a still frame until swiped to
                VideoPoster(source, api)
            } else if (source.video) {
                VideoPage(
                    url = remember(source) { mediaUrl(source, api, offlineCopy) },
                    poster = remember(source) { posterOf(source, api) },
                    api = api,
                    active = page == pager.currentPage,
                    showControls = chrome && !slideshow,
                    onZoomChanged = { if (page == pager.currentPage) zoomed = it },
                    onTap = onTap,
                )
            } else {
                ZoomableImage(
                    url = remember(source) { mediaUrl(source, api, offlineCopy) },
                    // Shown (and zoomable) while the full photo loads: a phone photo's quick
                    // screen-sized copy, or a TeleStore one's thumbnail from the grid
                    placeholder = remember(source) { source.localUri?.toString() ?: posterOf(source, api) },
                    active = page == pager.currentPage,
                    onZoomChanged = { if (page == pager.currentPage) zoomed = it },
                    onTap = onTap,
                )
            }
        }

        val shown = chrome && !slideshow && pull.offset == 0f
        // Top: back, "Nov 1 ›" over "6:35 PM • place", star and ⋮
        AnimatedVisibility(visible = shown, enter = fadeIn(), exit = fadeOut(), modifier = Modifier.align(Alignment.TopCenter)) {
            Row(
                Modifier.fillMaxWidth().background(Brush.verticalGradient(listOf(Color(0xCC000000), Color.Transparent)))
                    .statusBarsPadding().padding(start = 4.dp, end = 4.dp, top = 8.dp, bottom = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = Color.White) }
                Column(
                    Modifier.weight(1f).clickable { details = current }.padding(vertical = 2.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(PhotoHeadings.viewerDay(current.takenAtMillis) ?: current.name, color = Color.White, style = MaterialTheme.typography.titleLarge.copy(fontSize = 20.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = "Details", tint = Color.White, modifier = Modifier.size(22.dp))
                    }
                    val line = PhotoHeadings.viewerLine(current.takenAtMillis, current.place)
                    if (line.isNotEmpty()) Text(line, color = Color(0xFFD6D6DC), style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                openInApp?.let { (label, open) ->
                    IconButton(onClick = open) { Icon(Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = label, tint = Color.White) }
                }
                val starred = current.item?.let { if (photosMode) it.photoFavorite else it.starred } == true
                // Someone else's shared photo: view, share and download only; Trash: restore first
                if (current.item?.fromShare != true && !inTrash && !inLocked) IconButton(onClick = {
                    serverAction(current) { item -> replace(current, current.copy(item = favourite(item, !starred))) }
                }) {
                    Icon(if (starred) Icons.Filled.Star else Icons.Outlined.StarOutline, contentDescription = if (starred) "Remove from Favourites" else "Add to Favourites", tint = Color.White)
                }
                Box {
                    IconButton(onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, contentDescription = "More", tint = Color.White) }
                    ViewerMenu(
                        expanded = menu,
                        source = current,
                        onDismiss = { menu = false },
                        locked = inLocked,
                        onAbout = { details = current },
                        onLens = { withUri(current) { uri, mime -> lens(context, uri, mime) } },
                        // Photos only (TeleStore's own viewer has the vault instead); backed-up photos
                        onLock = if (photosMode && current.item != null && current.item.fromShare != true && !inTrash) {
                            { lockGuard.run { moveToLocked(current) } }
                        } else null,
                        onArchive = {
                            serverAction(current) { item ->
                                api.setArchived(item, !item.archived)
                                replace(current, current.copy(item = item.copy(archived = !item.archived)))
                                toast(if (item.archived) "Back in Photos" else "Moved to Archive")
                            }
                        },
                        onUseAs = {
                            withUri(current) { uri, mime ->
                                context.startActivity(
                                    Intent.createChooser(
                                        Intent(Intent.ACTION_ATTACH_DATA).setDataAndType(uri, mime).putExtra("mimeType", mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
                                        "Use as",
                                    ),
                                )
                            }
                        },
                        onSlideshow = { slideshow = true },
                        onCast = { cast(context) },
                        onDeleteFromDevice = { askPhone(current, trash = false) },
                        onPrint = { withUri(current) { uri, _ -> print(context, current.name, uri) } },
                    )
                }
            }
        }

        // Bottom: Share, Edit, Add to, Trash
        AnimatedVisibility(visible = shown, enter = fadeIn(), exit = fadeOut(), modifier = Modifier.align(Alignment.BottomCenter)) {
            Row(
                Modifier.fillMaxWidth().background(Brush.verticalGradient(listOf(Color.Transparent, Color(0xCC000000))))
                    .navigationBarsPadding().padding(top = 16.dp, bottom = 8.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
            ) {
                if (inTrash) {
                    BarAction(Icons.Outlined.RestoreFromTrash, "Restore") {
                        serverAction(current) { item ->
                            api.setPhotoTrashed(item, false)
                            replace(current, null)
                            toast("Restored")
                        }
                    }
                    BarAction(Icons.Outlined.DeleteForever, "Delete") { confirmForever = current }
                } else BarAction(Icons.Outlined.Share, "Share") { share(current) }
                if (inLocked) BarAction(Icons.Outlined.LockOpen, "Move out") {
                    serverAction(current) { item ->
                        api.lockedMove(listOf(item), locked = false)
                        replace(current, null)
                        toast("Moved out of Locked folder")
                    }
                } else if (current.item?.fromShare != true && !inTrash) {
                    onEdit?.let { edit -> BarAction(Icons.Outlined.Tune, "Edit") { edit(current) } }
                    BarAction(Icons.Filled.Add, "Add to") { if (current.item != null) addTo = current else toast("Back this up first: it's only on this phone.") }
                    BarAction(Icons.Outlined.Delete, "Trash") { trash(current) }
                }
            }
        }
    }

    details?.let { source ->
        PhotoDetailsSheet(
            source = source, api = api, onDismiss = { details = null },
            onChanged = { item ->
                val updated = source.copy(
                    item = item,
                    place = item.place ?: source.place,
                    takenAtMillis = com.backendforge.telestore.core.PhotoMerge.millisOf(item) ?: source.takenAtMillis,
                )
                replace(source, updated)
                details = updated
                changed()
            },
        )
    }
    confirmForever?.let { source ->
        AlertDialog(
            onDismissRequest = { confirmForever = null },
            title = { Text("Delete forever from Photos?") },
            text = { Text("It leaves Photos for good. Its file stays in Files.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmForever = null
                    serverAction(source) { item ->
                        api.photosBatch(listOf(item), removed = true)
                        replace(source, null)
                        toast("Deleted from Photos")
                    }
                }) { Text("Delete forever", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirmForever = null }) { Text("Cancel") } },
        )
    }
    LockGuardDialog(lockGuard, container)
    addTo?.let { source ->
        AddToSheet(
            container = container,
            starred = source.item?.let { if (photosMode) it.photoFavorite else it.starred } == true,
            onFavourite = {
                addTo = null
                serverAction(source) { item ->
                    val now = if (photosMode) item.photoFavorite else item.starred
                    replace(source, source.copy(item = favourite(item, !now)))
                }
            },
            onAlbum = { name, id ->
                addTo = null
                serverAction(source) { item ->
                    // An album is a list: the photo stays where it is (and in its other albums)
                    toast(if (api.addToAlbum(id, listOf(item)) > 0) "Added to $name" else "Already in $name")
                }
            },
            onDismiss = { addTo = null },
        )
    }
}

/**
 * The ⋮ menu (Google Photos' order): About and Google Lens, then Archive, Move to Locked folder,
 * Use as, Slideshow, Cast, Delete from device, Print. In the Locked folder: About and Slideshow.
 */
@Composable
private fun ViewerMenu(
    expanded: Boolean,
    source: PhotoSource,
    locked: Boolean,
    onDismiss: () -> Unit,
    onAbout: () -> Unit,
    onLens: () -> Unit,
    onLock: (() -> Unit)?,
    onArchive: () -> Unit,
    onUseAs: () -> Unit,
    onSlideshow: () -> Unit,
    onCast: () -> Unit,
    onDeleteFromDevice: () -> Unit,
    onPrint: () -> Unit,
) {
    fun pick(action: () -> Unit) = { onDismiss(); action() }
    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss, containerColor = Color.Black) {
        MenuRow(Icons.Outlined.Info, "About", pick(onAbout))
        if (locked) {
            MenuRow(Icons.Outlined.Slideshow, "Slideshow", pick(onSlideshow))
        } else {
            if (!source.video) MenuRow(Icons.Outlined.ImageSearch, "Google Lens", pick(onLens))
            HorizontalDivider(color = Color(0xFF46464F))
            // Archive is the owner's: not for someone else's shared photo
            if (source.item != null && !source.item.fromShare) {
                if (source.item.archived) MenuRow(Icons.Outlined.Unarchive, "Unarchive", pick(onArchive))
                else MenuRow(Icons.Outlined.Archive, "Archive", pick(onArchive))
            }
            onLock?.let { MenuRow(Icons.Outlined.Lock, "Move to Locked folder", pick(it)) }
            if (!source.video) MenuRow(Icons.AutoMirrored.Outlined.OpenInNew, "Use as", pick(onUseAs))
            MenuRow(Icons.Outlined.Slideshow, "Slideshow", pick(onSlideshow))
            MenuRow(Icons.Outlined.Cast, "Cast", pick(onCast))
            // Only a phone copy that is safe in TeleStore (Trash covers the rest)
            if (source.localUri != null && source.backedUp) MenuRow(Icons.Outlined.MobileOff, "Delete from device", pick(onDeleteFromDevice))
            if (!source.video) MenuRow(Icons.Outlined.Print, "Print", pick(onPrint))
        }
    }
}

@Composable
private fun MenuRow(icon: ImageVector, label: String, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(label, color = Color.White, style = MaterialTheme.typography.bodyLarge.copy(fontSize = 18.sp)) },
        leadingIcon = { Icon(icon, contentDescription = null, tint = Color.White) },
        onClick = onClick,
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
    )
}

/** An action at the bottom: icon over its name. */
@Composable
private fun BarAction(icon: ImageVector, label: String, onClick: () -> Unit) {
    Column(
        Modifier.width(84.dp).clickable(onClick = onClick).padding(vertical = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(icon, contentDescription = null, tint = Color.White, modifier = Modifier.size(26.dp))
        Text(label, color = Color.White, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 6.dp))
    }
}

/** "Add to": Favourites, or one of your albums ([onAlbum] gets its name and id). */
@kotlin.OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddToSheet(container: AppContainer, starred: Boolean, onFavourite: () -> Unit, onAlbum: (String, String) -> Unit, onDismiss: () -> Unit) {
    var albums by remember { mutableStateOf<List<com.backendforge.telestore.core.PhotoAlbum>?>(null) }
    LaunchedEffect(Unit) {
        albums = try {
            container.api().photoAlbums().albums
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            emptyList()
        }
    }
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = MaterialTheme.colorScheme.surfaceContainer) {
        LazyColumn(Modifier.fillMaxWidth(), contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = 24.dp)) {
            item { Text("Add to", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(start = 24.dp, bottom = 8.dp)) }
            item { SheetLine(if (starred) Icons.Filled.Star else Icons.Outlined.StarOutline, if (starred) "Remove from Favourites" else "Favourites", onFavourite) }
            item { Text("Albums", style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(start = 24.dp, top = 12.dp, bottom = 4.dp)) }
            val list = albums
            if (list == null) item { Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp)) } }
            else items(list, key = { it.id }) { album -> SheetLine(Icons.Outlined.PhotoAlbum, album.name) { onAlbum(album.name, album.id) } }
        }
    }
}

@Composable
private fun SheetLine(icon: ImageVector, label: String, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 24.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, contentDescription = null)
        Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(start = 20.dp))
    }
}

/** Google Lens on the photo: the Lens app, else the Google app's Lens; neither, a note. */
private fun lens(context: Context, uri: Uri, mime: String) {
    val send = Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    for (app in listOf("com.google.ar.lens", "com.google.android.googlequicksearchbox")) {
        try {
            context.startActivity(Intent(send).setPackage(app))
            return
        } catch (_: ActivityNotFoundException) {
        }
    }
    Toast.makeText(context, "Google Lens isn't on this phone.", Toast.LENGTH_SHORT).show()
}

/** Screen mirroring to a TV or other screen (Android's own cast). */
private fun cast(context: Context) {
    val intents = listOf(Intent("android.settings.CAST_SETTINGS"), Intent(android.provider.Settings.ACTION_DISPLAY_SETTINGS))
    for (intent in intents) {
        try {
            context.startActivity(intent)
            Toast.makeText(context, "Choose a screen to show your photos on", Toast.LENGTH_SHORT).show()
            return
        } catch (_: ActivityNotFoundException) {
        }
    }
    Toast.makeText(context, "This phone can't cast.", Toast.LENGTH_SHORT).show()
}

/** Android's print dialog for the photo. */
private fun print(context: Context, name: String, uri: Uri) {
    try {
        PrintHelper(context).apply { scaleMode = PrintHelper.SCALE_MODE_FIT }.printBitmap(name, uri)
    } catch (_: Exception) {
        Toast.makeText(context, "Couldn't print this photo.", Toast.LENGTH_SHORT).show()
    }
}

/** The phone's copy first, then a downloaded one, then the server. */
private fun mediaUrl(source: PhotoSource, api: TeleStoreApi, offlineCopy: (FileItem) -> Uri?): String =
    source.localUri?.toString()
        ?: source.item?.let { offlineCopy(it)?.toString() ?: api.media.file(it).toString() }
        ?: ""

/** The grid's picture of it: the thumbnail (or the server's preview), already cached from the grid. */
private fun posterOf(source: PhotoSource, api: TeleStoreApi): String? =
    source.item?.let { api.media.thumbnail(it) ?: api.media.preview(it) }?.toString()

/** A video's still frame (its thumbnail, or a frame of the phone's copy) with a play mark. */
@Composable
private fun VideoPoster(source: PhotoSource, api: TeleStoreApi) {
    val model: Any? = remember(source) { source.localUri ?: posterOf(source, api) }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        if (model != null) AsyncImage(model = model, contentDescription = null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize())
        Icon(Icons.Filled.PlayArrow, contentDescription = null, tint = Color.White, modifier = Modifier.size(56.dp))
    }
}

/** "0:38", "12:05", "1:02:03". */
private fun clock(ms: Long): String {
    val s = (ms / 1000).coerceAtLeast(0)
    return if (s >= 3600) "%d:%02d:%02d".format(s / 3600, s / 60 % 60, s % 60) else "%d:%02d".format(s / 60, s % 60)
}

/**
 * A video in the viewer: it plays while it's the page shown, with Google Photos' controls (play or
 * pause, "0:02 / 0:38", sound, and the bar to move through it) while the bars are shown.
 */
@OptIn(UnstableApi::class)
@Composable
private fun VideoPage(url: String, poster: String?, api: TeleStoreApi, active: Boolean, showControls: Boolean, onZoomChanged: (Boolean) -> Unit, onTap: () -> Unit) {
    val context = LocalContext.current
    val player = remember(url) {
        ExoPlayer.Builder(context)
            .setMediaSourceFactory(DefaultMediaSourceFactory(DefaultDataSource.Factory(context, com.backendforge.telestore.telegram.DirectOrHttpDataSource.Factory(
                (context.applicationContext as com.backendforge.telestore.TeleStoreApplication).container.telegramFiles, OkHttpDataSource.Factory(api.http)))))
            .setLoadControl(PlayerMemory.video())
            .build()
            .apply {
                setMediaItem(MediaItem.fromUri(url))
                prepare()
            }
    }
    DisposableEffect(player) { onDispose { player.release() } }
    LaunchedEffect(active) {
        player.playWhenReady = active
        if (!active) player.seekTo(0)
    }
    var playing by remember { mutableStateOf(false) }
    var position by remember { mutableLongStateOf(0L) }
    var duration by remember { mutableLongStateOf(0L) }
    var muted by remember { mutableStateOf(false) }
    var dragging by remember { mutableFloatStateOf(-1f) }
    // The video's own size (for its shape and zoom) and whether its first frame is on screen
    var videoSize by remember { mutableStateOf<Size?>(null) }
    var firstFrame by remember { mutableStateOf(false) }
    DisposableEffect(player) {
        val listener = object : Player.Listener {
            override fun onVideoSizeChanged(size: VideoSize) {
                if (size.width > 0 && size.height > 0) {
                    videoSize = Size(size.width * size.pixelWidthHeightRatio, size.height.toFloat())
                }
            }
            override fun onRenderedFirstFrame() { firstFrame = true }
        }
        player.addListener(listener)
        onDispose { player.removeListener(listener) }
    }
    val zoom = rememberZoomableState(zoomSpec = ZoomSpec(maxZoomFactor = 4f))
    // Until the video says its size, its still frame's: so the first pinch zooms straight away
    var posterSize by remember { mutableStateOf<Size?>(null) }
    LaunchedEffect(videoSize, posterSize) { zoom.setContentLocation(ZoomableContentLocation.scaledInsideAndCenterAligned(videoSize ?: posterSize)) }
    LaunchedEffect(active) { if (!active) zoom.resetZoom(withAnimation = false) }
    val zoomed = (zoom.zoomFraction ?: 0f) > 0.01f
    LaunchedEffect(zoomed, active) { if (active) onZoomChanged(zoomed) }
    LaunchedEffect(player) {
        while (true) {
            playing = player.isPlaying
            position = player.currentPosition
            duration = player.duration.takeIf { it > 0 } ?: 0L
            if (player.playbackState == Player.STATE_ENDED) player.playWhenReady = false
            delay(250)
        }
    }

    Box(Modifier.fillMaxSize()) {
        // Pinch or double-tap zooms the playing video, smoothly, like a photo. A TextureView (not
        // PlayerView's SurfaceView) so the zoom applies to the picture.
        Box(Modifier.fillMaxSize().zoomable(zoom, onClick = { onTap() }), contentAlignment = Alignment.Center) {
            val shape = videoSize?.let { Modifier.aspectRatio(it.width / it.height) } ?: Modifier.fillMaxSize()
            AndroidView(
                factory = { TextureView(it).also(player::setVideoTextureView) },
                update = { player.setVideoTextureView(it) },
                modifier = shape,
            )
            // Its still frame until the first frame plays (no spinner, like Google Photos)
            if (!firstFrame && poster != null) {
                AsyncImage(
                    model = poster, contentDescription = null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize(),
                    onSuccess = { posterSize = it.painter.intrinsicSize },
                )
            }
        }
        if (active && !firstFrame) SlowLoadingLine(Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 4.dp))
        AnimatedVisibility(
            visible = showControls, enter = fadeIn(), exit = fadeOut(),
            modifier = Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 92.dp),
        ) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = {
                        if (player.playbackState == Player.STATE_ENDED) player.seekTo(0)
                        // After an error it loads again, where it was
                        if (player.playerError != null) {
                            player.prepare()
                            player.playWhenReady = true
                        } else {
                            player.playWhenReady = !player.playWhenReady
                        }
                    }) {
                        Icon(if (playing) Icons.Filled.Pause else Icons.Filled.PlayArrow, contentDescription = if (playing) "Pause" else "Play", tint = Color.White, modifier = Modifier.size(30.dp))
                    }
                    Spacer(Modifier.weight(1f))
                    Text("${clock(position)} / ${clock(duration)}", color = Color.White, style = MaterialTheme.typography.bodyLarge)
                    Spacer(Modifier.weight(1f))
                    IconButton(onClick = { muted = !muted; player.volume = if (muted) 0f else 1f }) {
                        Icon(if (muted) Icons.AutoMirrored.Filled.VolumeOff else Icons.AutoMirrored.Filled.VolumeUp, contentDescription = if (muted) "Sound on" else "Mute", tint = Color.White, modifier = Modifier.size(28.dp))
                    }
                }
                Slider(
                    value = if (dragging >= 0f) dragging else if (duration > 0) position.toFloat() / duration else 0f,
                    onValueChange = { dragging = it },
                    onValueChangeFinished = {
                        if (duration > 0 && dragging >= 0f) player.seekTo((dragging * duration).toLong())
                        dragging = -1f
                    },
                    colors = SliderDefaults.colors(thumbColor = Color.White, activeTrackColor = Color.White, inactiveTrackColor = Color(0xFF9E9E9E)),
                    modifier = Modifier.fillMaxWidth().height(36.dp),
                )
            }
        }
    }
}

/**
 * A photo, zoomed like Google Photos (Telephoto): smooth pinch and double-tap zoom, a sharp image
 * when zoomed in (big photos load in tiles), and a pan that hands over to the next photo at the
 * edge. While the full photo loads, the grid's thumbnail shows in its place (no spinner); a thin
 * line only appears if it takes more than a second.
 *
 * The thumbnail zooms too: Telephoto only zooms once the full photo is in, so the first pinch on
 * a photo still loading used to do nothing. The thumbnail shares the photo's zoom, so a zoom
 * started on it carries on, sharper, when the full photo arrives.
 */
@Composable
private fun ZoomableImage(url: String, placeholder: String?, active: Boolean, onZoomChanged: (Boolean) -> Unit, onTap: () -> Unit) {
    val zoom = rememberZoomableState(zoomSpec = ZoomSpec(maxZoomFactor = 6f))
    // The thumbnail's size, for where it sits on screen until the full photo takes over
    var placeholderSize by remember { mutableStateOf<Size?>(null) }
    val state = rememberZoomableImageState(zoom)
    var failed by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val request = remember(url) {
        ImageRequest.Builder(context).data(url)
            .listener(onError = { _, _ -> failed = true }, onSuccess = { _, _ -> failed = false })
            .build()
    }

    // Swiping to another photo resets this one
    LaunchedEffect(active) { if (!active) zoom.resetZoom(withAnimation = false) }
    val zoomed = (zoom.zoomFraction ?: 0f) > 0.01f
    LaunchedEffect(zoomed, active) { if (active) onZoomChanged(zoomed) }

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        val loaded = state.isImageDisplayed
        // The thumbnail (already on the phone from the grid) until the full photo is in, zoomable
        if (placeholder != null && !loaded) {
            LaunchedEffect(placeholderSize) {
                placeholderSize?.let { zoom.setContentLocation(ZoomableContentLocation.scaledInsideAndCenterAligned(it)) }
            }
            Box(
                Modifier.fillMaxSize()
                    .zoomable(zoom, onClick = { onTap() })
                    // Telephoto stops drawing the zoom itself once it starts loading the full
                    // photo in tiles; the thumbnail then follows the zoom here
                    .then(if (zoom.autoApplyTransformations) Modifier else Modifier.graphicsLayer {
                        val t = zoom.contentTransformation
                        scaleX = t.scale.scaleX
                        scaleY = t.scale.scaleY
                        translationX = t.offset.x
                        translationY = t.offset.y
                        transformOrigin = t.transformOrigin
                    }),
            ) {
                AsyncImage(
                    model = placeholder, contentDescription = null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize(),
                    onSuccess = { placeholderSize = it.painter.intrinsicSize },
                )
            }
        }
        ZoomableAsyncImage(
            model = request,
            contentDescription = null,
            state = state,
            contentScale = ContentScale.Fit,
            onClick = { onTap() },
            modifier = Modifier.fillMaxSize(),
        )
        if (failed) Text("Couldn't load this photo.", color = Color.White)
        else if (!loaded) SlowLoadingLine(Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = 4.dp))
    }
}

/** A thin line at the bottom, only once loading has taken more than a second. */
@Composable
private fun SlowLoadingLine(modifier: Modifier = Modifier) {
    var slow by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(1_000)
        slow = true
    }
    AnimatedVisibility(visible = slow, enter = fadeIn(), exit = fadeOut(), modifier = modifier) {
        LinearProgressIndicator(modifier = Modifier.fillMaxWidth().height(2.dp), color = Color.White, trackColor = Color.Transparent)
    }
}
