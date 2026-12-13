package com.backendforge.telestore.ui

import kotlinx.coroutines.delay
import androidx.lifecycle.repeatOnLifecycle
import com.backendforge.telestore.ui.components.formatBytes
import com.backendforge.telestore.core.OfflineSync
import com.backendforge.telestore.transfers.OfflineFiles
import com.backendforge.telestore.notify.Checks
import com.backendforge.telestore.ui.notify.OfflineScreen
import com.backendforge.telestore.ui.notify.NotificationsScreen
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.ui.graphics.TransformOrigin
import com.backendforge.telestore.ui.viewers.DocumentScreen
import com.backendforge.telestore.ui.viewers.ArchiveScreen
import com.backendforge.telestore.ui.components.PrivateWhile
import com.backendforge.telestore.ui.components.rememberOpenElsewhere
import android.net.Uri
import com.backendforge.telestore.data.CrashReporter
import com.backendforge.telestore.ui.settings.AccountScreen
import com.backendforge.telestore.ui.settings.DownloadsScreen
import com.backendforge.telestore.ui.settings.UsersScreen
import androidx.compose.runtime.DisposableEffect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.backendforge.telestore.player.VideoHost
import com.backendforge.telestore.ui.playlists.PlaylistsScreen
import com.backendforge.telestore.ui.playlists.PlaylistScreen
import com.backendforge.telestore.ui.playlists.AddToPlaylistSheet
import com.backendforge.telestore.player.VideoMiniPlayer
import com.backendforge.telestore.core.CloudAccount
import com.backendforge.telestore.ui.drive.CopyToDriveSheet
import com.backendforge.telestore.ui.drive.DriveAccountsScreen
import com.backendforge.telestore.ui.drive.DriveBrowserScreen
import com.backendforge.telestore.ui.drive.WebDavScreen
import com.backendforge.telestore.ui.vault.VaultScreen
import com.backendforge.telestore.ui.vault.VaultViewModel
import com.backendforge.telestore.ui.links.AddLinkScreen
import com.backendforge.telestore.ui.links.CloudOffScreen
import com.backendforge.telestore.ui.links.AddLinkViewModel
import com.backendforge.telestore.ui.photos.AlbumsScreen
import com.backendforge.telestore.ui.photos.CollectionsScreen
import com.backendforge.telestore.ui.photos.DeviceFoldersScreen
import com.backendforge.telestore.ui.photos.LockedFolderScreen
import com.backendforge.telestore.ui.photos.LockedViewModel
import com.backendforge.telestore.ui.photos.PhoneFolderScreen
import com.backendforge.telestore.ui.photos.BackupScreen
import com.backendforge.telestore.ui.photos.PhotosScreen
import com.backendforge.telestore.ui.photos.PhotosTheme
import com.backendforge.telestore.ui.photos.PhotosViewScreen
import com.backendforge.telestore.ui.photos.CustomizeAppsScreen
import com.backendforge.telestore.ui.photos.PhotosViewModel
import com.backendforge.telestore.ui.photos.PhotoCollectionScreen
import com.backendforge.telestore.ui.photos.PhotoCollectionViewModel
import com.backendforge.telestore.core.PhotoCollection
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.PhotoLibrary
import androidx.compose.material.icons.filled.Collections
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import com.backendforge.telestore.data.AppKind
import com.backendforge.telestore.ui.home.HomeScreen
import com.backendforge.telestore.ui.home.HomeShortcut
import com.backendforge.telestore.ui.home.HomeViewModel
import com.backendforge.telestore.ui.home.KindScreen
import com.backendforge.telestore.ui.home.KindViewModel
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import com.backendforge.telestore.core.AppRelease
import com.backendforge.telestore.data.AppVersion
import com.backendforge.telestore.data.openInBrowser
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.ui.platform.LocalConfiguration
import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import com.backendforge.telestore.core.ApiException
import com.backendforge.telestore.transfers.describe
import com.backendforge.telestore.ui.components.FolderPickerSheet
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.remember
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.backendforge.telestore.core.FileItem
import com.backendforge.telestore.core.FileKind
import com.backendforge.telestore.core.PlayQueue
import com.backendforge.telestore.photos.PhotoViewerScreen
import com.backendforge.telestore.player.MiniPlayer
import com.backendforge.telestore.player.NowPlayingScreen
import com.backendforge.telestore.player.VideoScreen
import com.backendforge.telestore.player.findActivity
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.SwapVert
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.navigation
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.backendforge.telestore.core.FolderPaths
import com.backendforge.telestore.core.TeleStoreApi
import com.backendforge.telestore.data.AppContainer
import com.backendforge.telestore.data.Session
import com.backendforge.telestore.ui.browse.FolderScreen
import com.backendforge.telestore.ui.browse.FolderViewModel
import com.backendforge.telestore.ui.more.MoreScreen
import com.backendforge.telestore.ui.search.SearchScreen
import com.backendforge.telestore.ui.search.SearchViewModel
import com.backendforge.telestore.ui.transfers.TransfersScreen
import com.backendforge.telestore.ui.sharing.ShareBrowseScreen
import com.backendforge.telestore.ui.sharing.SharedByMeScreen
import com.backendforge.telestore.ui.sharing.SharedWithMeScreen

private const val ROUTE_VIDEO = "video"
private const val ROUTE_PLAYLISTS = "playlists"
private const val ROUTE_NOTIFICATIONS = "notifications"
private const val ROUTE_OFFLINE = "offline"
private const val ROUTE_PLAYLIST = "playlist"
private const val ROUTE_PHOTOS = "photos"
private const val ROUTE_NOW_PLAYING = "now_playing"
private const val ROUTE_VAULT = "vault"
private const val ROUTE_DOCUMENT = "document"
private const val ROUTE_ARCHIVE = "archive"

private const val ROUTE_ALBUMS = "photos_albums"
private val COLLECTION_ROUTES = listOf("photos_collection", "photos_album_list", "photos_device", "photos_locked")
private const val ROUTE_SONGS = "music_songs"

private enum class MainTab(val title: String, val icon: ImageVector, val graphRoute: String) {
    HOME("Home", Icons.Default.Home, "home_graph"),
    PHOTOS("Photos", Icons.Default.PhotoLibrary, "photos_graph"),
    /** TeleStore - Photos' Collections (Google Photos' second tab): Favourites, Albums, Locked… */
    ALBUMS("Collections", Icons.Default.Collections, ROUTE_ALBUMS),
    SONGS("Songs", Icons.Default.MusicNote, ROUTE_SONGS),
    PLAYLISTS("Playlists", Icons.AutoMirrored.Filled.QueueMusic, ROUTE_PLAYLISTS),
    FILES("Files", Icons.Default.Folder, "files_graph"),
    TRANSFERS("Transfers", Icons.Default.SwapVert, "transfers"),
    MORE("More", Icons.Default.MoreHoriz, "more_graph");

    /** Music calls its folders "Folders" (they're your TeleStore folders, for finding songs). */
    fun label(kind: AppKind) = if (this == FILES && kind == AppKind.MUSIC) "Folders" else title

    companion object {
        /** Each app's tabs: TeleStore has no Photos (TeleStore - Photos) and no playlists (TeleStore - Music). */
        fun of(kind: AppKind): List<MainTab> = when (kind) {
            AppKind.FILES -> listOf(HOME, FILES, TRANSFERS, MORE)
            AppKind.PHOTOS -> listOf(PHOTOS, ALBUMS, MORE)
            AppKind.MUSIC -> listOf(SONGS, PLAYLISTS, FILES, MORE)
        }

        /** Where each app opens. */
        fun start(kind: AppKind): MainTab = of(kind).first()
    }
}

@Composable
fun MainScreen(
    container: AppContainer,
    session: Session,
    modifier: Modifier = Modifier,
) {
    val navController = rememberNavController()
    val navBackStackEntry by navController.currentBackStackEntryAsState()
    val currentRoute = navBackStackEntry?.destination?.route ?: ""
    val currentPathArg = navBackStackEntry?.arguments?.getString("path")

    val kind = AppKind.current
    val tabs = MainTab.of(kind)
    val routeTab = when {
        currentRoute == ROUTE_ALBUMS && kind == AppKind.PHOTOS -> MainTab.ALBUMS
        // What Collections opens keeps Collections lit
        kind == AppKind.PHOTOS && COLLECTION_ROUTES.any { currentRoute.startsWith(it) } -> MainTab.ALBUMS
        currentRoute == ROUTE_SONGS -> MainTab.SONGS
        currentRoute == ROUTE_PLAYLISTS && kind == AppKind.MUSIC -> MainTab.PLAYLISTS
        currentRoute.startsWith("home_") -> MainTab.HOME
        currentRoute.startsWith("photos_") -> MainTab.PHOTOS
        currentRoute.startsWith("files_") -> MainTab.FILES
        currentRoute == "transfers" -> MainTab.TRANSFERS
        currentRoute.startsWith("more_") -> MainTab.MORE
        else -> null
    }
    // Screens any tab can open (Playlists, Notifications, Vault…) keep the tab they were opened from lit
    var lastTab by remember { mutableStateOf(MainTab.start(kind)) }
    SideEffect { if (routeTab != null) lastTab = routeTab }
    val selectedTab = routeTab ?: lastTab

    val isSearch = currentRoute == "search"
    // The players take the whole screen: no tabs, no mini player
    val isPlayer = currentRoute in setOf(ROUTE_VIDEO, ROUTE_PHOTOS, ROUTE_NOW_PLAYING, "photo_edit")
    val music = remember { container.startMusic() }
    val musicState by music.state.collectAsStateWithLifecycle()

    val context = LocalContext.current
    // Playlists live in TeleStore - Music: TeleStore's lists and players don't offer "Add to playlist"
    val addToPlaylist: ((List<FileItem>) -> Unit)? =
        if (kind == AppKind.FILES) null else { items -> container.playlists.requestAdd(items) }

    // Share to another app, or open in one (fetches the file first)
    val elsewhere = rememberOpenElsewhere(container)

    // The video player outlives its screen: pulled down, it keeps playing in a mini player
    val videos = remember { VideoHost(container) }
    val video by videos.player.collectAsStateWithLifecycle()
    val features by container.features.collectAsStateWithLifecycle()
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        // Leaving the app: keep the sound (Play in background) or pause; coming back shows the picture
        val observer = LifecycleEventObserver { _, event ->
            val player = videos.player.value ?: return@LifecycleEventObserver
            when (event) {
                Lifecycle.Event.ON_STOP -> if (context.findActivity()?.isInPictureInPictureMode != true) player.onAppHidden()
                Lifecycle.Event.ON_START -> player.onAppShown()
                else -> {}
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            videos.close()
        }
    }
    // A vault video keeps the window private (no screenshots, blank in Recents), full screen or minimized
    video?.let { vm ->
        val playing by vm.state.collectAsStateWithLifecycle()
        PrivateWhile(playing.item?.inVault == true)
    }

    fun openVideo(queue: List<FileItem>, index: Int) {
        videos.open(queue, index)
        if (currentRoute != ROUTE_VIDEO) navController.navigate(ROUTE_VIDEO)
    }

    /**
     * Plays a playlist from [index]: a song in the music player with the playlist's songs queued,
     * a video in the video player with its videos.
     */
    fun playItems(items: List<FileItem>, index: Int) {
        val start = items.getOrNull(index) ?: return
        val queue = items.filter { it.kind == start.kind }
        val at = queue.indexOfFirst { it.id == start.id }.coerceAtLeast(0)
        if (start.kind == FileKind.VIDEO) {
            openVideo(queue, at)
        } else {
            music.play(container.api(), queue, at) { container.transfers.store.offlineCopy(context, it.id) }
            navController.navigate(ROUTE_NOW_PLAYING)
        }
    }

    /** Opens a video, song or photo with the folder's others queued after it. False: no viewer. */
    fun openFile(item: FileItem, siblings: List<FileItem>): Boolean {
        val (queue, index) = PlayQueue.around(siblings, item)
        when (item.kind) {
            FileKind.VIDEO -> openVideo(queue, index)
            FileKind.AUDIO -> {
                music.play(container.api(), queue, index) { container.transfers.store.offlineCopy(context, it.id) }
                navController.navigate(ROUTE_NOW_PLAYING)
            }
            FileKind.PHOTO -> {
                container.playback.openPhotos(queue, index)
                navController.navigate(ROUTE_PHOTOS)
            }
            // Looking inside needs archive tools; when the owner turned them off it opens like any file
            FileKind.ARCHIVE -> {
                container.playback.document = item
                navController.navigate(if (features.archives && !item.fromShare) ROUTE_ARCHIVE else ROUTE_DOCUMENT)
            }
            FileKind.FOLDER -> return false
            // Documents show in the app; anything else offers another app
            else -> {
                container.playback.document = item
                navController.navigate(ROUTE_DOCUMENT)
            }
        }
        return true
    }

    // ── Uploads and downloads ─────────────────────────────────────────────
    val scope = rememberCoroutineScope()
    var uploadFolder by remember { mutableStateOf(TeleStoreApi.HOME) }
    // Set while picking files for a folder shared with this account (uploadFolder is then inside it)
    var uploadShareId by remember { mutableStateOf<String?>(null) }
    var transferMessage by remember { mutableStateOf<String?>(null) }
    // "Add to playlist", asked for from any screen or player
    val addingToPlaylist by container.playlists.adding.collectAsStateWithLifecycle()
    addingToPlaylist?.let { items ->
        AddToPlaylistSheet(container, items, onDismiss = container.playlists::closeAdd) { done ->
            container.playlists.closeAdd()
            transferMessage = done
        }
    }
    val transferItems by container.transfers.store.items.collectAsStateWithLifecycle()
    val offlineIds = remember(transferItems) { container.transfers.store.offlineIds() }
    val offlineFolders by container.offlineFolders.paths.collectAsStateWithLifecycle()
    val pendingShare by container.pendingShare.collectAsStateWithLifecycle()

    // Android 13+ asks before showing the progress notification (transfers run either way)
    val notificationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    fun askForNotifications() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    fun startUploads(uris: List<Uri>, folder: String, shareId: String? = null) {
        if (uris.isEmpty()) return
        askForNotifications()
        val files = uris.map { describe(context, it) }
        val skipped = container.transfers.upload(files, folder, shareId)
        val queued = files.size - skipped.size
        transferMessage = buildString {
            if (queued > 0) append("Uploading $queued file${if (queued != 1) "s" else ""}. See Transfers.")
            if (skipped.isNotEmpty()) append(" Skipped (empty or unreadable): ${skipped.joinToString()}")
        }.trim()
    }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        startUploads(uris, uploadFolder, uploadShareId)
    }

    fun upload(folder: String) {
        uploadFolder = folder
        uploadShareId = null
        picker.launch(arrayOf("*/*"))
    }

    /** Into [path] of a folder shared with this account (editors). */
    fun uploadToShare(shareId: String, path: String) {
        uploadFolder = path
        uploadShareId = shareId
        picker.launch(arrayOf("*/*"))
    }

    /** Where downloads go, in words ("Download/TeleStore", "SD card/Movies"). */
    fun downloadsPlace(): String = com.backendforge.telestore.transfers.DownloadFiles.describe(container.settings.downloadFolder.value)

    fun downloadShareFolder(shareId: String, path: String, name: String) {
        askForNotifications()
        scope.launch {
            transferMessage = try {
                val count = container.transfers.downloadShareFolder(container.api(), shareId, path, name)
                if (count == 0) "This folder is empty." else "Downloading $name ($count files) to ${downloadsPlace()}. See Transfers."
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                (e as? ApiException)?.message ?: "Couldn't start the download."
            }
        }
    }

    fun download(item: FileItem) {
        askForNotifications()
        if (item.isFolder) {
            scope.launch {
                transferMessage = try {
                    val count = if (item.shareId != null) {
                        container.transfers.downloadShareFolder(container.api(), item.shareId!!, "", item.name)
                    } else {
                        container.transfers.downloadFolder(container.api(), FolderPaths.childPath(item), item.name)
                    }
                    if (count == 0) "This folder is empty." else "Downloading ${item.name} ($count files) to ${downloadsPlace()}. See Transfers."
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    (e as? ApiException)?.message ?: "Couldn't start the download."
                }
            }
        } else {
            container.transfers.download(item)
            transferMessage = "Downloading ${item.name} to ${downloadsPlace()}. See Transfers."
        }
    }

    /** Several selected files and folders at once: folders come down as they are. */
    fun downloadAll(items: List<FileItem>) {
        if (items.size == 1) return download(items.single())
        askForNotifications()
        items.filter { !it.isFolder }.forEach { container.transfers.download(it) }
        val folders = items.filter { it.isFolder }
        scope.launch {
            var count = items.size - folders.size
            var failed: String? = null
            for (folder in folders) {
                try {
                    count += if (folder.shareId != null) container.transfers.downloadShareFolder(container.api(), folder.shareId!!, "", folder.name)
                    else container.transfers.downloadFolder(container.api(), FolderPaths.childPath(folder), folder.name)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    failed = (e as? ApiException)?.message ?: "Couldn't download ${folder.name}."
                }
            }
            transferMessage = failed ?: "Downloading $count files to ${downloadsPlace()}. See Transfers."
        }
    }

    /** Keeps a file or folder on the phone for offline use, or removes the copy. */
    fun toggleOffline(item: FileItem) {
        if (item.isFolder) {
            val path = FolderPaths.childPath(item)
            if (path in offlineFolders) {
                container.offlineFolders.drop(path)
                transferMessage = "${item.name} is no longer kept offline."
            } else {
                askForNotifications()
                scope.launch {
                    transferMessage = try {
                        val count = container.offlineFolders.keep(container.api(), path)
                        if (count == 0) "${item.name} is kept offline; it has no files yet." else "Saving $count files from ${item.name} for offline."
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        (e as? ApiException)?.message ?: "Couldn't read the folder."
                    }
                }
            }
            return
        }
        val kept = container.transfers.store.items.value.any { it.offline && it.fileId == item.id }
        if (kept) {
            container.transfers.removeOffline(setOf(item.id))
            transferMessage = "Removed the offline copy of ${item.name}."
            return
        }
        val free = OfflineFiles.freeBytes(context)
        if (!OfflineSync.fits(item.size ?: 0, free)) {
            transferMessage = "Not enough space on this phone: ${item.name} needs ${formatBytes(item.size)}, ${formatBytes(free)} free."
            return
        }
        askForNotifications()
        container.transfers.saveOffline(listOf(item))
        transferMessage = "Saving ${item.name} for offline."
    }

    fun navigateToFolder(prefix: String, path: String) {
        val encoded = Uri.encode(path)
        navController.navigate("${prefix}_folder?path=$encoded")
    }

    // Go back through this tab's folders inside the crumb's folder, or open it when the history
    // doesn't lead there (a folder opened from Starred or Search). See FolderPaths.crumbStep.
    fun navigateToCrumb(prefix: String, targetPath: String) {
        while (true) {
            val previous = navController.previousBackStackEntry
            val sameTabFolder = previous?.destination?.route?.startsWith("${prefix}_folder") == true
            val previousPath = if (sameTabFolder) previous?.arguments?.getString("path") else null
            when (FolderPaths.crumbStep(previousPath, targetPath)) {
                FolderPaths.CrumbStep.POP_AND_STOP -> {
                    navController.popBackStack()
                    return
                }
                FolderPaths.CrumbStep.POP_AND_CONTINUE -> navController.popBackStack()
                FolderPaths.CrumbStep.OPEN -> {
                    navigateToFolder(prefix, targetPath)
                    return
                }
            }
        }
    }

    fun navigateToTab(tab: MainTab) {
        navController.navigate(tab.graphRoute) {
            popUpTo(navController.graph.findStartDestination().id) {
                saveState = true
            }
            launchSingleTop = true
            restoreState = true
        }
    }

    // Back handling: leaving on root tabs
    val activity = LocalContext.current as? ComponentActivity
    val isAtTabRoot = when {
        currentRoute == "home_root" || currentRoute == "photos_root" || currentRoute == ROUTE_SONGS -> true
        currentRoute == ROUTE_PLAYLISTS -> kind == AppKind.MUSIC
        currentRoute.startsWith("files_folder") -> currentPathArg == TeleStoreApi.HOME
        // Photos and Music open Transfers from More: back goes back there
        currentRoute == "transfers" -> kind == AppKind.FILES
        currentRoute == "more_root" -> true
        else -> false
    }

    BackHandler(enabled = isAtTabRoot) {
        activity?.finish()
    }

    val wide = LocalConfiguration.current.screenWidthDp >= 600

    // The app closed unexpectedly last time: send the details to the server so it can be fixed
    LaunchedEffect(Unit) {
        val report = CrashReporter.takePending(context) ?: return@LaunchedEffect
        val sent = runCatching { container.api().reportCrash(report, AppVersion.of(context).name, CrashReporter.device()) }.isSuccess
        transferMessage = if (sent) "${kind.title} closed unexpectedly last time. The details were sent so it can be fixed." else null
    }

    // Once a day, look for a newer APK on GitHub and offer it
    var update by remember { mutableStateOf<AppRelease?>(null) }
    LaunchedEffect(Unit) {
        val settings = container.settings
        if (System.currentTimeMillis() - settings.lastUpdateCheck < 24 * 60 * 60 * 1000L) return@LaunchedEffect
        try {
            update = container.updates.newerThan(AppVersion.of(context).build, settings.updateChannel)
            settings.lastUpdateCheck = System.currentTimeMillis()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Offline or GitHub unreachable: try again next time
        }
    }
    update?.let { release ->
        AlertDialog(
            onDismissRequest = { update = null },
            title = { Text("Update available") },
            text = { Text("${kind.title} ${release.version} is ready. Download it, then open the file to install it over this version.") },
            confirmButton = { TextButton(onClick = { openInBrowser(context, release.apkUrl); update = null }) { Text("Download") } },
            dismissButton = { TextButton(onClick = { update = null }) { Text("Later") } },
        )
    }
    // Photo backup was on here: it lives in TeleStore - Photos now (said once)
    var backupMoved by remember { mutableStateOf(kind == AppKind.FILES && container.settings.backupMoveNotice == 1) }
    if (backupMoved) {
        val photosInstalled = remember { AppKind.PHOTOS.isInstalled(context) }
        fun told() {
            container.settings.backupMoveNotice = 2
            backupMoved = false
        }
        AlertDialog(
            onDismissRequest = ::told,
            title = { Text("Photo backup has moved") },
            text = {
                Text(
                    "Photos, albums and phone backup are now in their own app, TeleStore - Photos. " +
                        "It carries on backing up with the same albums and folder, so nothing is uploaded twice.\n\n" +
                        "Backup is paused here until TeleStore - Photos takes over.",
                )
            },
            confirmButton = {
                TextButton(onClick = { told(); AppKind.PHOTOS.open(context, "backup") }) {
                    Text(if (photosInstalled) "Open TeleStore - Photos" else "Get TeleStore - Photos")
                }
            },
            dismissButton = { TextButton(onClick = ::told) { Text("OK") } },
        )
    }
    val snackbar = remember { SnackbarHostState() }

    // Removing protection: asks for the password (or an emailed code) each time
    com.backendforge.telestore.ui.components.ProtectionConfirmHost(
        gate = container.protection,
        api = { container.api() },
        onOpenAccount = { navController.navigate("settings_account") },
    )

    // "Copy to Google Drive" from a file's menu
    var copyToDrive by remember { mutableStateOf<List<FileItem>?>(null) }
    copyToDrive?.let { files ->
        CopyToDriveSheet(container, files, onDone = { copyToDrive = null; transferMessage = it }, onDismiss = { copyToDrive = null })
    }

    // A link shared into TeleStore from another app opens "Add from link"
    // A home-screen widget button
    val widgetAction by container.pendingAction.collectAsStateWithLifecycle()
    val appLocked by container.appLock.locked.collectAsStateWithLifecycle()
    LaunchedEffect(widgetAction, appLocked) {
        // Waits for the app lock, so nothing opens on top of it
        val action = widgetAction?.takeIf { !appLocked } ?: return@LaunchedEffect
        container.pendingAction.value = null
        when (action) {
            "upload" -> upload(TeleStoreApi.HOME)
            "link" -> navController.navigate("add_link")
            "photos" -> AppKind.PHOTOS.open(context)
            "search" -> navController.navigate("search")
        }
    }
    // A tapped notification (or one in the Notifications list) opens where it points
    val target by container.pendingTarget.collectAsStateWithLifecycle()
    LaunchedEffect(target, appLocked) {
        val t = target?.takeIf { !appLocked } ?: return@LaunchedEffect
        container.pendingTarget.value = null
        when (t.type) {
            "transfers" -> navigateToTab(MainTab.TRANSFERS)
            "folder", "file" -> t.path?.let { navigateToFolder("files", it) } ?: navigateToTab(MainTab.FILES)
            "offline" -> navController.navigate(ROUTE_OFFLINE)
            // Playlists and backup have their own apps (TeleStore - Music, TeleStore - Photos)
            "playlists" -> if (kind == AppKind.MUSIC) navigateToTab(MainTab.PLAYLISTS) else AppKind.MUSIC.open(context, "playlists")
            "backup" -> if (kind == AppKind.PHOTOS) navController.navigate("photos_backup") else AppKind.PHOTOS.open(context, "backup")
            "settings" -> navController.navigate("settings_account")
            "shared" -> t.shareId?.let { navController.navigate("shared/${Uri.encode(it)}") } ?: navController.navigate("shared_with_me")
            else -> navController.navigate(ROUTE_NOTIFICATIONS) { launchSingleTop = true }
        }
    }
    // What this account may use: asked whenever the app comes on screen (the owner may have changed it)
    LaunchedEffect(session.token) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) { container.refreshFeatures() }
    }
    // While the app is on screen, new server notifications show within 30 seconds
    if (kind == AppKind.FILES) LaunchedEffect(session.token) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                runCatching { Checks.notifications(container) }
                delay(30_000)
            }
        }
    }
    val sharedLink by container.pendingLink.collectAsStateWithLifecycle()
    LaunchedEffect(sharedLink) {
        sharedLink?.let {
            container.pendingLink.value = null
            navController.navigate("add_link?link=${Uri.encode(it)}")
        }
    }
    LaunchedEffect(transferMessage) {
        transferMessage?.takeIf { it.isNotEmpty() }?.let {
            snackbar.showSnackbar(it)
            transferMessage = null
        }
    }

    // Files shared into TeleStore from another app: choose the folder, then upload
    if (pendingShare.isNotEmpty()) {
        FolderPickerSheet(
            title = "Upload ${pendingShare.size} file${if (pendingShare.size != 1) "s" else ""} to",
            confirmActionLabel = "Upload here",
            sourceItems = emptyList(),
            api = container.api(),
            onSelectFolder = { folder ->
                val uris = pendingShare.map { it.uri }
                container.pendingShare.value = emptyList()
                startUploads(uris, folder)
            },
            onDismiss = { container.pendingShare.value = emptyList() },
        )
    }

    Scaffold(
        modifier = modifier.fillMaxSize(),
        // Each screen draws its own top bar under the status bar. The shell adding the status
        // bar too left an empty band at the top of every screen.
        contentWindowInsets = WindowInsets(0),
        snackbarHost = { SnackbarHost(snackbar) },
        bottomBar = {
            if (!isPlayer) Column {
                video?.let { vm -> VideoMiniPlayer(vm, onOpen = { navController.navigate(ROUTE_VIDEO) { launchSingleTop = true } }, onClose = videos::close) }
                if (musicState.hasMedia) MiniPlayer(musicState, music, onOpen = { navController.navigate(ROUTE_NOW_PLAYING) })
                if (!isSearch && !wide) NavigationBar {
                    tabs.forEach { tab ->
                        val isSelected = selectedTab == tab
                        NavigationBarItem(
                            selected = isSelected,
                            onClick = { navigateToTab(tab) },
                            icon = { Icon(tab.icon, contentDescription = tab.label(kind)) },
                            label = { Text(tab.label(kind)) },
                        )
                    }
                }
            }
        },
    ) { padding ->
        // Players draw edge to edge and handle the system bars themselves
        // The space the tabs and mini players take counts as used, so screens below don't add the
        // navigation-bar gap again
        val shellPadding = if (isPlayer) PaddingValues(0.dp) else padding
        Row(Modifier.fillMaxSize().padding(shellPadding).consumeWindowInsets(shellPadding)) {
            // Tablets and landscape: the tabs move to a rail on the left
            if (wide && !isPlayer && !isSearch) {
                NavigationRail {
                    tabs.forEach { tab ->
                        NavigationRailItem(
                            selected = selectedTab == tab,
                            onClick = { navigateToTab(tab) },
                            icon = { Icon(tab.icon, contentDescription = tab.label(kind)) },
                            label = { Text(tab.label(kind)) },
                        )
                    }
                }
            }
            NavHost(
                navController = navController,
                startDestination = MainTab.start(kind).graphRoute,
                modifier = Modifier.weight(1f).fillMaxHeight(),
            ) {
                navigation(startDestination = "home_root", route = "home_graph") {
                    composable("home_root") {
                        val vm: HomeViewModel = viewModel(key = "home-${session.token}") { HomeViewModel(container) }
                        HomeScreen(
                            vm = vm,
                            container = container,
                            session = session,
                            onSearch = { navController.navigate("search") },
                            onAccount = { navigateToTab(MainTab.MORE) },
                            onNotifications = { navController.navigate(ROUTE_NOTIFICATIONS) },
                            onKind = { navController.navigate("home_kind/${it.name}") },
                            onShortcut = { shortcut ->
                                when (shortcut) {
                                    HomeShortcut.STARRED -> navigateToFolder("home", "starred")
                                    HomeShortcut.RECENT -> navigateToFolder("home", "all")
                                    HomeShortcut.TRASH -> navigateToFolder("home", "trash")
                                    HomeShortcut.VAULT -> navController.navigate(ROUTE_VAULT)
                                }
                            },
                            onOpenFolder = { navigateToFolder("home", it) },
                            onOpenFile = ::openFile,
                            onResume = { entry -> openVideo(listOf(entry.asFile()), 0) },
                            onUpload = ::upload,
                            onAddLink = { navController.navigate("add_link") },
                            onCreateFolder = { name ->
                                scope.launch {
                                    transferMessage = try {
                                        container.api().createFolder(name, TeleStoreApi.HOME)
                                        vm.refresh()
                                        "Folder \"$name\" created."
                                    } catch (e: CancellationException) {
                                        throw e
                                    } catch (e: Exception) {
                                        (e as? ApiException)?.message ?: "Couldn't create the folder."
                                    }
                                }
                            },
                        )
                    }
                    composable(
                        route = "home_folder?path={path}",
                        arguments = listOf(navArgument("path") { type = NavType.StringType; defaultValue = TeleStoreApi.HOME }),
                    ) { backStackEntry ->
                        val path = backStackEntry.arguments?.getString("path") ?: TeleStoreApi.HOME
                        val vm: FolderViewModel = viewModel(key = "home-$path-${session.token}") { FolderViewModel(container, initialPath = path) }
                        FolderScreen(
                            onAddToPlaylist = addToPlaylist,
                            canArchive = features.archives,
                            vm = vm,
                            api = container.api(),
                            onBack = { navController.popBackStack() },
                            onNavigateFolder = { navigateToFolder("home", it) },
                            onNavigateCrumb = { navigateToCrumb("home", it) },
                            onOpenSearch = { navController.navigate("search") },
                            onOpenFile = ::openFile,
                            onUpload = ::upload,
                            onDownload = ::download,
                            onDownloadMany = ::downloadAll,
                            offlineIds = offlineIds,
                            offlineFolders = offlineFolders,
                            onToggleOffline = ::toggleOffline,
                            onCopyToDrive = { copyToDrive = listOf(it) },
                            onShare = elsewhere::share,
                            onOpenWith = elsewhere::openWith,
                        )
                    }
                    composable("home_kind/{kind}", arguments = listOf(navArgument("kind") { type = NavType.StringType })) { backStackEntry ->
                        val kind = runCatching { FileKind.valueOf(backStackEntry.arguments?.getString("kind").orEmpty()) }.getOrDefault(FileKind.VIDEO)
                        val vm: KindViewModel = viewModel(key = "kind-$kind-${session.token}") { KindViewModel(container, kind) }
                        KindScreen(vm, container, onBack = { navController.popBackStack() }, onOpenFile = ::openFile)
                    }
                }

                navigation(startDestination = "photos_root", route = "photos_graph") {
                    composable("photos_root") {
                        val vm: PhotosViewModel = viewModel(key = "photos-${session.token}") { PhotosViewModel(container) }
                        PhotosScreen(
                            vm = vm,
                            container = container,
                            onOpenFile = ::openFile,
                            onOpenPhotos = { sources, index ->
                                container.playback.openPhotoSources(sources, index)
                                navController.navigate(ROUTE_PHOTOS)
                            },
                            onAlbums = { navController.navigate("photos_albums") },
                            onBackup = { navController.navigate("photos_backup") },
                            onNotifications = { navController.navigate(ROUTE_NOTIFICATIONS) },
                            onOpenAlbum = { ref, name ->
                                navController.navigate("photos_collection?kind=${PhotoCollection.ALBUM.name}&path=${Uri.encode(ref)}&name=${Uri.encode(name)}")
                            },
                            onOpenFiles = { if (kind == AppKind.FILES) navigateToTab(MainTab.FILES) else AppKind.FILES.open(context) },
                            onPhotosView = { navController.navigate("photos_view") },
                        )
                    }
                    composable("photos_view") {
                        PhotosTheme { PhotosViewScreen(container, onBack = { navController.popBackStack() }, onCustomizeApps = { navController.navigate("photos_apps") }) }
                    }
                    composable("photos_apps") { PhotosTheme { CustomizeAppsScreen(container, onBack = { navController.popBackStack() }) } }
                    composable("photos_backup") { PhotosTheme { BackupScreen(container, onBack = { navController.popBackStack() }) } }
                    composable(ROUTE_ALBUMS) {
                        PhotosTheme {
                            CollectionsScreen(
                                container,
                                onOpenCollection = { collection, path, title ->
                                    navController.navigate(
                                        "photos_collection?kind=${collection.name}&path=${Uri.encode(path.orEmpty())}&name=${Uri.encode(title)}",
                                    )
                                },
                                onOpenAlbums = { navController.navigate("photos_album_list") },
                                onOpenDevice = { navController.navigate("photos_device") },
                                onOpenLocked = { navController.navigate("photos_locked") },
                                onOpenPlaces = { navController.navigate("photos_places") },
                            )
                        }
                    }
                    composable("photos_places") {
                        PhotosTheme {
                            com.backendforge.telestore.ui.photos.places.PlacesScreen(
                                container,
                                onBack = { navController.popBackStack() },
                                onOpenPhotos = { items, index ->
                                    container.playback.openPhotoSources(items.map { com.backendforge.telestore.data.PhotoSource(it) }, index)
                                    navController.navigate(ROUTE_PHOTOS)
                                },
                            )
                        }
                    }
                    composable("photos_album_list") {
                        AlbumsScreen(
                            container,
                            onBack = { navController.popBackStack() },
                            onOpenAlbum = { path, name ->
                                navController.navigate("photos_collection?kind=${PhotoCollection.ALBUM.name}&path=${Uri.encode(path)}&name=${Uri.encode(name)}")
                            },
                        )
                    }
                    composable("photos_device") {
                        DeviceFoldersScreen(
                            onBack = { navController.popBackStack() },
                            onOpenFolder = { folder -> navController.navigate("photos_device_folder?id=${Uri.encode(folder.id)}&name=${Uri.encode(folder.name)}") },
                        )
                    }
                    composable(
                        route = "photos_device_folder?id={id}&name={name}",
                        arguments = listOf(
                            navArgument("id") { type = NavType.StringType; defaultValue = "" },
                            navArgument("name") { type = NavType.StringType; defaultValue = "" },
                        ),
                    ) { backStackEntry ->
                        PhoneFolderScreen(
                            folderId = backStackEntry.arguments?.getString("id").orEmpty(),
                            title = backStackEntry.arguments?.getString("name").orEmpty(),
                            onBack = { navController.popBackStack() },
                            onOpenPhotos = { sources, index ->
                                container.playback.openPhotoSources(sources, index)
                                navController.navigate(ROUTE_PHOTOS)
                            },
                        )
                    }
                    composable("photos_locked") {
                        val vm: LockedViewModel = viewModel(key = "photos-locked-${session.token}") { LockedViewModel(container) }
                        LockedFolderScreen(
                            vm = vm,
                            container = container,
                            onBack = { navController.popBackStack() },
                            onOpenPhotos = { sources, index ->
                                container.playback.openPhotoSources(sources, index, PhotoCollection.LOCKED)
                                navController.navigate(ROUTE_PHOTOS)
                            },
                        )
                    }
                    composable(
                        route = "photos_collection?kind={kind}&path={path}&name={name}",
                        arguments = listOf(
                            navArgument("kind") { type = NavType.StringType; defaultValue = "ALBUM" },
                            navArgument("path") { type = NavType.StringType; defaultValue = "" },
                            navArgument("name") { type = NavType.StringType; defaultValue = "" },
                        ),
                    ) { backStackEntry ->
                        val collection = PhotoCollection.of(backStackEntry.arguments?.getString("kind"))
                        val albumPath = backStackEntry.arguments?.getString("path")?.takeIf { it.isNotEmpty() }
                        val title = backStackEntry.arguments?.getString("name")?.takeIf { it.isNotEmpty() } ?: collection.title
                        val vm: PhotoCollectionViewModel = viewModel(key = "photos-collection-$collection-$albumPath-${session.token}") {
                            PhotoCollectionViewModel(container, collection, albumPath)
                        }
                        PhotoCollectionScreen(
                            vm = vm,
                            container = container,
                            title = title,
                            onBack = { navController.popBackStack() },
                            onOpenPhotos = { sources, index ->
                                container.playback.openPhotoSources(sources, index, collection)
                                navController.navigate(ROUTE_PHOTOS)
                            },
                        )
                    }
                    composable(
                        route = "photos_folder?path={path}",
                        arguments = listOf(navArgument("path") { type = NavType.StringType; defaultValue = TeleStoreApi.HOME }),
                    ) { backStackEntry ->
                        val path = backStackEntry.arguments?.getString("path") ?: TeleStoreApi.HOME
                        val vm: FolderViewModel = viewModel(key = "photos-$path-${session.token}") { FolderViewModel(container, initialPath = path) }
                        FolderScreen(
                            onAddToPlaylist = addToPlaylist,
                            canArchive = features.archives,
                            vm = vm,
                            api = container.api(),
                            onBack = { navController.popBackStack() },
                            onNavigateFolder = { navigateToFolder("photos", it) },
                            onNavigateCrumb = { navigateToCrumb("photos", it) },
                            onOpenSearch = { navController.navigate("search") },
                            onOpenFile = ::openFile,
                            onUpload = ::upload,
                            onDownload = ::download,
                            onDownloadMany = ::downloadAll,
                            offlineIds = offlineIds,
                            offlineFolders = offlineFolders,
                            onToggleOffline = ::toggleOffline,
                            onCopyToDrive = { copyToDrive = listOf(it) },
                            onShare = elsewhere::share,
                            onOpenWith = elsewhere::openWith,
                        )
                    }
                }

                navigation(startDestination = "files_folder?path=${Uri.encode(TeleStoreApi.HOME)}", route = "files_graph") {
                    composable(
                        route = "files_folder?path={path}",
                        arguments = listOf(navArgument("path") { type = NavType.StringType; defaultValue = TeleStoreApi.HOME }),
                    ) { backStackEntry ->
                        val path = backStackEntry.arguments?.getString("path") ?: TeleStoreApi.HOME
                        val vm: FolderViewModel = viewModel(key = "files-$path-${session.token}") { FolderViewModel(container, initialPath = path) }
                        FolderScreen(
                            onAddToPlaylist = addToPlaylist,
                            canArchive = features.archives,
                            vm = vm,
                            api = container.api(),
                            // The Files tab's own top folder has no back arrow; folders inside it do
                            onBack = if (path.trimEnd('/') == TeleStoreApi.HOME) null else ({ navController.popBackStack(); Unit }),
                            onNavigateFolder = { navigateToFolder("files", it) },
                            onNavigateCrumb = { navigateToCrumb("files", it) },
                            onOpenSearch = { navController.navigate("search") },
                            onOpenFile = ::openFile,
                            onUpload = ::upload,
                            onDownload = ::download,
                            onDownloadMany = ::downloadAll,
                            offlineIds = offlineIds,
                            offlineFolders = offlineFolders,
                            onToggleOffline = ::toggleOffline,
                            onCopyToDrive = { copyToDrive = listOf(it) },
                            onShare = elsewhere::share,
                            onOpenWith = elsewhere::openWith,
                        )
                    }
                }

                // TeleStore - Music opens on all your songs
                composable(ROUTE_SONGS) {
                    val vm: KindViewModel = viewModel(key = "songs-${session.token}") { KindViewModel(container, FileKind.AUDIO) }
                    KindScreen(vm, container, onBack = null, onOpenFile = ::openFile)
                }

                composable("transfers") {
                    TransfersScreen(
                        container,
                        onAddLink = { navController.navigate("add_link") },
                        onGoogleDrive = { navController.navigate("drive") },
                        onOpenFolder = { navigateToFolder("files", it) },
                    )
                }

                composable("add_link?link={link}", arguments = listOf(navArgument("link") { type = NavType.StringType; nullable = true; defaultValue = null })) { entry ->
                    val link = entry.arguments?.getString("link")
                    if (!features.cloud) {
                        CloudOffScreen(onBack = { navController.popBackStack() })
                        return@composable
                    }
                    val vm: AddLinkViewModel = viewModel(key = "link-${link.orEmpty()}") { AddLinkViewModel(container, link) }
                    AddLinkScreen(
                        vm, container,
                        onClose = { navController.popBackStack() },
                        onTransfers = { navController.popBackStack(); navigateToTab(MainTab.TRANSFERS) },
                    )
                }

                navigation(
                    startDestination = "more_root",
                    route = "more_graph",
                ) {
                    composable("more_root") {
                        MoreScreen(
                            container = container,
                            session = session,
                            onNavigateTrash = { navigateToFolder("more", "trash") },
                            onNavigateInbox = { navigateToFolder("more", "inbox") },
                            onNavigateStarred = { navigateToFolder("more", "starred") },
                            onNavigateNotifications = { navController.navigate(ROUTE_NOTIFICATIONS) },
                            onNavigateTransfers = { navController.navigate("transfers") },
                            onNavigateOffline = { navController.navigate(ROUTE_OFFLINE) },
                            onNavigateRecent = { navigateToFolder("more", "all") },
                            onNavigateVault = { navController.navigate(ROUTE_VAULT) },
                            onNavigateDrive = { navController.navigate("drive") },
                            onNavigateWebDav = { navController.navigate("webdav") },
                            onNavigateAccount = { navController.navigate("settings_account") },
                            onNavigateDownloads = { navController.navigate("settings_downloads") },
                            onNavigateTelegram = { navController.navigate("settings_telegram") },
                            onNavigateUsers = { navController.navigate("settings_users") },
                            onNavigateSharedWithMe = { navController.navigate("shared_with_me") },
                            onNavigateSharedByMe = { navController.navigate("shared_by_me") },
                        )
                    }

                    composable(
                        route = "more_folder?path={path}",
                        arguments = listOf(
                            navArgument("path") {
                                type = NavType.StringType
                                defaultValue = "trash"
                            }
                        ),
                    ) { backStackEntry ->
                        val path = backStackEntry.arguments?.getString("path") ?: "trash"
                        val vm: FolderViewModel = viewModel(key = "$path-${session.token}") {
                            FolderViewModel(container, initialPath = path)
                        }
                        FolderScreen(
                            onAddToPlaylist = addToPlaylist,
                            canArchive = features.archives,
                            vm = vm,
                            api = container.api(),
                            onBack = { navController.popBackStack() },
                            onNavigateFolder = { navigateToFolder("more", it) },
                            onNavigateCrumb = { navigateToCrumb("more", it) },
                            onOpenSearch = { navController.navigate("search") },
                            onOpenFile = ::openFile,
                            onUpload = ::upload,
                            onDownload = ::download,
                            onDownloadMany = ::downloadAll,
                            offlineIds = offlineIds,
                            offlineFolders = offlineFolders,
                            onToggleOffline = ::toggleOffline,
                            onCopyToDrive = { copyToDrive = listOf(it) },
                            onShare = elsewhere::share,
                            onOpenWith = elsewhere::openWith,
                        )
                    }
                }

                composable("search") {
                    val vm: SearchViewModel = viewModel(key = "search-${session.token}") {
                        SearchViewModel(container)
                    }
                    SearchScreen(
                        vm = vm,
                        api = container.api(),
                        onNavigateFolder = { navigateToFolder("home", it) },
                        onBack = { navController.popBackStack() },
                        onOpenFile = ::openFile,
                    )
                }

                composable(ROUTE_VIDEO, enterTransition = { PlayerMotion.open }, exitTransition = { PlayerMotion.covered }, popEnterTransition = { PlayerMotion.uncovered }, popExitTransition = { PlayerMotion.minimize }) {
                    val vm = video
                    if (vm == null) {
                        LaunchedEffect(Unit) { navController.popBackStack() }
                    } else {
                        VideoScreen(vm, api = container.api(), onBack = { navController.popBackStack() }, onDownload = ::download, onSaveToPlaylist = addToPlaylist?.let { add -> { item: FileItem -> add(listOf(item)) } })
                    }
                }

                composable("photo_edit") {
                    val source = container.playback.editing
                    if (source == null) LaunchedEffect(Unit) { navController.popBackStack() }
                    else com.backendforge.telestore.photos.EditorScreen(source, container, onDone = { navController.popBackStack() })
                }
                composable(ROUTE_PHOTOS) {
                    PhotoViewerScreen(
                        photos = container.playback.photos,
                        startIndex = container.playback.photoIndex,
                        container = container,
                        // TeleStore's viewer is the simple one: editing is in TeleStore - Photos
                        onEdit = if (kind == AppKind.FILES) null else { source ->
                            container.playback.editing = source
                            navController.navigate("photo_edit")
                        },
                        openInApp = if (kind == AppKind.FILES) appLink(context, AppKind.PHOTOS) else null,
                        photosMode = kind != AppKind.FILES,
                        fromCollection = container.playback.photoCollection,
                        onBack = { navController.popBackStack() },
                        offlineCopy = { container.transfers.store.offlineCopy(context, it.id) },
                    )
                }

                composable("drive") {
                    if (!features.cloud) {
                        CloudOffScreen(onBack = { navController.popBackStack() })
                        return@composable
                    }
                    DriveAccountsScreen(container, onBack = { navController.popBackStack() }, onOpen = { acc ->
                        navController.navigate("drive_account/${Uri.encode(acc.id)}?email=${Uri.encode(acc.email.orEmpty())}")
                    })
                }
                composable(
                    "drive_account/{id}?email={email}",
                    arguments = listOf(navArgument("id") { type = NavType.StringType }, navArgument("email") { type = NavType.StringType; defaultValue = "" }),
                ) { entry ->
                    val account = CloudAccount(id = entry.arguments?.getString("id").orEmpty(), email = entry.arguments?.getString("email")?.ifEmpty { null })
                    DriveBrowserScreen(container, account, onBack = { navController.popBackStack() })
                }
                composable(ROUTE_DOCUMENT) {
                    DocumentScreen(container, container.playback.document, onBack = { navController.popBackStack() }, onDownload = ::download)
                }
                composable(ROUTE_ARCHIVE) {
                    ArchiveScreen(container, container.playback.document, onBack = { navController.popBackStack() })
                }
                composable("settings_account") { AccountScreen(container, onBack = { navController.popBackStack() }) }
                composable("settings_downloads") { DownloadsScreen(container, onBack = { navController.popBackStack() }) }
                composable("settings_telegram") {
                    com.backendforge.telestore.ui.settings.TelegramScreen(container, onBack = { navController.popBackStack() })
                }
                composable("settings_users") { UsersScreen(container, session.username, onBack = { navController.popBackStack() }) }
                composable("shared_with_me") {
                    SharedWithMeScreen(container, onBack = { navController.popBackStack() }, onOpen = { navController.navigate("shared/${Uri.encode(it.shareId)}") })
                }
                composable("shared_by_me") { SharedByMeScreen(container, onBack = { navController.popBackStack() }) }
                composable("shared/{shareId}", arguments = listOf(navArgument("shareId") { type = NavType.StringType })) { entry ->
                    val shareId = entry.arguments?.getString("shareId") ?: return@composable
                    ShareBrowseScreen(
                        container,
                        shareId,
                        onBack = { navController.popBackStack() },
                        onOpenFile = ::openFile,
                        onDownload = ::download,
                        onDownloadFolder = { path, name -> downloadShareFolder(shareId, path, name) },
                        onUpload = { path -> uploadToShare(shareId, path) },
                        onToggleOffline = ::toggleOffline,
                        offlineIds = offlineIds,
                    )
                }
                composable("webdav") { WebDavScreen(container, session, onBack = { navController.popBackStack() }) }

                composable(ROUTE_VAULT) {
                    val vm: VaultViewModel = viewModel(key = "vault-${session.token}") { VaultViewModel(container) }
                    VaultScreen(vm, container, onBack = { navController.popBackStack() }, onOpenFile = ::openFile, onDownload = ::download)
                }

                composable(ROUTE_NOTIFICATIONS) {
                    NotificationsScreen(container, onBack = { navController.popBackStack() }, onOpen = { container.pendingTarget.value = it })
                }
                composable(ROUTE_OFFLINE) {
                    OfflineScreen(
                        container,
                        onBack = { navController.popBackStack() },
                        onOpenFile = { item, siblings -> openFile(item, siblings) },
                        onOpenFolder = { navigateToFolder("more", it) },
                    )
                }
                composable(ROUTE_PLAYLISTS) {
                    PlaylistsScreen(container, onBack = { navController.popBackStack() }, onOpen = { navController.navigate("$ROUTE_PLAYLIST/${it.id}") })
                }
                composable("$ROUTE_PLAYLIST/{id}", arguments = listOf(navArgument("id") { type = NavType.StringType })) { entry ->
                    val id = entry.arguments?.getString("id") ?: return@composable
                    PlaylistScreen(container, id, onBack = { navController.popBackStack() }, onPlay = ::playItems)
                }

                composable(ROUTE_NOW_PLAYING, enterTransition = { PlayerMotion.open }, popExitTransition = { PlayerMotion.minimize }) {
                    NowPlayingScreen(
                        musicState, music, container,
                        onClose = { navController.popBackStack() },
                        playlists = kind != AppKind.FILES,
                        // TeleStore's player is the simple one: the library and playlists are in TeleStore - Music
                        openInApp = if (kind == AppKind.FILES) appLink(context, AppKind.MUSIC) else null,
                    )
                }
            }
        }
    }
}

/** "Open in TeleStore - Photos" when it's installed, else "Get TeleStore - Photos" (its download page). */
private fun appLink(context: android.content.Context, app: AppKind): Pair<String, () -> Unit> =
    (if (app.isInstalled(context)) "Open in ${app.title}" else "Get ${app.title}") to { app.open(context); Unit }

/**
 * Players open by rising out of the mini player and close by carrying on down into it, shrinking
 * from the top (where the finger is when pulling down), so a pull-down never jumps.
 */
private object PlayerMotion {
    val open: EnterTransition = slideInVertically(tween(320)) { it / 2 } + scaleIn(tween(320), initialScale = 0.9f, transformOrigin = TransformOrigin(0.5f, 1f)) + fadeIn(tween(220))
    val minimize: ExitTransition = slideOutVertically(tween(260)) { it } + scaleOut(tween(260), targetScale = 0.55f, transformOrigin = TransformOrigin(0.5f, 0f)) + fadeOut(tween(260, delayMillis = 60))
    val covered: ExitTransition = fadeOut(tween(200))
    val uncovered: EnterTransition = fadeIn(tween(200))
}
