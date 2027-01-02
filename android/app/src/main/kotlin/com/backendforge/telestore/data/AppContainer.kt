package com.backendforge.telestore.data

import android.content.Context
import coil3.ImageLoader
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.video.VideoFrameDecoder
import com.backendforge.telestore.core.ServerAddress
import com.backendforge.telestore.core.TeleStoreApi
import com.backendforge.telestore.backup.BackupStore
import com.backendforge.telestore.core.LyricsFinder
import com.backendforge.telestore.core.UpdateChecker
import com.backendforge.telestore.player.MusicController
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import com.backendforge.telestore.transfers.PickedFile
import com.backendforge.telestore.transfers.TransferManager
import okhttp3.HttpUrl

/** The app's shared objects, made once in [com.backendforge.telestore.TeleStoreApplication]. */
class AppContainer(val context: Context) {
    val session = SessionStore(context.applicationContext)
    val network = NetworkWatch(context.applicationContext)
    val playback = PlaybackQueue()
    val settings = AppSettings(context.applicationContext)
    val appLock = com.backendforge.telestore.security.AppLock(settings)
    val watchHistory = WatchHistory(context.applicationContext)
    /** Looks for new APKs on GitHub, with its own client: the sign-in token must never go there. */
    val updates = UpdateChecker(TeleStoreApi.defaultClient(), apkPrefix = AppKind.current.apkPrefix)

    /** Lyrics for the song playing; LRCLIB gets its own client too (no token). */
    private val webClient = TeleStoreApi.defaultClient()
    fun lyrics(): LyricsFinder = LyricsFinder(api(), webClient)
    val transfers = TransferManager(context.applicationContext) { settings.downloadFolder.value }
    val backup = BackupStore(context.applicationContext)

    /** A photo was archived, trashed, moved or changed in the viewer: Photos reloads. */
    val photosChanged = kotlinx.coroutines.flow.MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    /** Files shared into TeleStore from other apps, waiting for the user to pick a folder. */
    val pendingShare = MutableStateFlow<List<PickedFile>>(emptyList())

    /** A link shared into TeleStore (e.g. from YouTube's Share button), opened in "Add from link". */
    val pendingLink = MutableStateFlow<String?>(null)

    /** A home-screen widget button that opened the app: "upload", "link", "photos" or "search". */
    val pendingAction = MutableStateFlow<String?>(null)

    /** Where a tapped notification should open ("transfers", "folder", "offline"…), until MainScreen goes there. */
    val pendingTarget = MutableStateFlow<com.backendforge.telestore.core.NotificationTarget?>(null)

    /** Asks for the password (or an emailed code) before protection is removed from an item; nothing is kept. */
    val protection = com.backendforge.telestore.ui.components.ProtectionGate()

    /** Unread server notifications (the badge on More › Notifications). */
    val unreadNotifications = MutableStateFlow(0)

    /** What this account may use (the owner can turn off compress and extract); refreshed by [refreshFeatures]. */
    val features = MutableStateFlow(com.backendforge.telestore.core.Features())

    /** Folders kept offline, synced by the background check. */
    val offlineFolders by lazy { com.backendforge.telestore.transfers.OfflineFolders(context.applicationContext, transfers) }

    /** Files fetched to show in a viewer, share or open in another app. */
    val files: FileCache by lazy { FileCache(context.applicationContext, { api() }) { transfers.store.offlineCopy(context, it) } }

    /** Background music; made on first use so the service only starts when a song plays. */
    val music: MusicController by lazy { MusicController(context.applicationContext, network.now) }
    /** Playlists and Liked music, shared by every screen and both players. */
    val playlists: com.backendforge.telestore.ui.playlists.PlaylistStore by lazy {
        com.backendforge.telestore.ui.playlists.PlaylistStore({ api() }, scope)
    }
    /** The phone's own Telegram account (TDLib), for files straight from Telegram. */
    val telegram by lazy { com.backendforge.telestore.telegram.TelegramAccount(context.applicationContext) }

    /** Your own files straight from Telegram, for the players and downloads. */
    val telegramFiles by lazy { com.backendforge.telestore.telegram.TelegramFiles(this) }

    private var musicStarted = false
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    init {
        // Telegram on this phone starts with the app whenever someone is signed in (it's required)
        scope.launch {
            session.state.collect {
                if (it != null) {
                    // Someone else signs in after the server ended the last sign-in: Telegram here was theirs
                    val before = session.takeEndedByServer()
                    if (before != null && !before.equals(it.username, ignoreCase = true) && (settings.telegramUsed || telegram.isReady)) {
                        settings.telegramUsed = false
                        runCatching { telegram.signOut() }
                    }
                }
                if (it != null && telegram.available) runCatching { startTelegram() }
            }
        }
        // Another network: Telegram's connections must be opened again, or they hang for a while
        scope.launch { network.now.collect { if (telegram.available) telegram.networkChanged(it.kind) } }
        // Signing out stops the music (its stream needs the token that just ended)
        scope.launch {
            session.state.collect {
                if (it == null && musicStarted) music.stop()
                if (it == null) {
                    // Nothing about the account stays on the phone: the widget's storage line, cached files
                    if (settings.lastStorageLine != null) {
                        settings.lastStorageLine = null
                        com.backendforge.telestore.widget.QuickWidget.refresh(context)
                    }
                    files.clear()
                    playlists.clear()
                    // Offline copies belong to the account; a new sign-in starts its notifications afresh
                    offlineFolders.clear()
                    transfers.clearOffline()
                    settings.lastNotificationSeen = null
                    unreadNotifications.value = 0
                    features.value = com.backendforge.telestore.core.Features()
                    protection.clear()
                    // Telegram on this phone belongs to the account too: signing out of TeleStore ends it.
                    // Not when the server ended the sign-in: the same person signs in again, and a new
                    // Telegram sign-in would have to find the storage chat all over again
                    if (session.endedByUser && (settings.telegramUsed || telegram.isReady)) {
                        settings.telegramUsed = false
                        launch { runCatching { telegram.signOut() } }
                    }
                }
            }
        }
    }

    /** Asks the server what this account may use; keeps the last answer when it can't be reached. */
    fun refreshFeatures() {
        if (session.state.value == null) return
        scope.launch { runCatching { api().features() }.onSuccess { features.value = it } }
    }

    /** Locks the Private Vault on the server (the app was left); never throws. */
    fun lockVaultInBackground() {
        files.forgetVault()
        scope.launch { runCatching { api().vaultLock() } }
    }

    /** The music controller, marking that it exists (see the sign-out rule above). */
    fun startMusic(): MusicController = music.also { musicStarted = true }

    private var cached: TeleStoreApi? = null

    val imageLoader: ImageLoader by lazy {
        ImageLoader.Builder(context)
            .components {
                // Your own photos at full size straight from Telegram (before the network: it's asked first)
                add(com.backendforge.telestore.telegram.TelegramImageFetcher.Factory(telegramFiles) { api().http })
                add(OkHttpNetworkFetcherFactory(callFactory = { api().http }))
                // A frame of each video on the phone, for its tile in Photos
                add(VideoFrameDecoder.Factory())
            }
            .build()
    }

    /** Starts Telegram on this phone with the server's Telegram app ID (a saved session signs in by itself). */
    suspend fun startTelegram() {
        if (!telegram.available) {
            telegram.start(com.backendforge.telestore.core.DirectConfig(0, ""))
            return
        }
        telegram.start(api().directConfig())
    }

    /**
     * Your own files go only between this phone and Telegram (uploads, backup, playback, photos,
     * downloads), never through the TeleStore server. True whenever the phone can run Telegram;
     * only phones that can't (not 64-bit ARM) use TeleStore for them. Shared files, Private Vault
     * files and the server's own transfers still go through TeleStore.
     */
    val telegramDirect: Boolean get() = telegram.available

    /**
     * Telegram on this phone, ready to use: starts it if needed and waits for it to connect.
     * Throws [com.backendforge.telestore.core.ApiException] when it's signed out (sign in again in
     * the app) and [com.backendforge.telestore.core.NetworkException] when it doesn't come up in
     * time (the caller tries again later).
     */
    suspend fun awaitTelegram(timeoutMs: Long = 30_000) {
        if (telegram.isReady) return
        if (telegram.state.value is com.backendforge.telestore.telegram.TgState.Starting) runCatching { startTelegram() }
        val state = kotlinx.coroutines.withTimeoutOrNull(timeoutMs) {
            telegram.state.first { it !is com.backendforge.telestore.telegram.TgState.Starting }
        }
        when (state) {
            is com.backendforge.telestore.telegram.TgState.Ready -> return
            null -> throw com.backendforge.telestore.core.NetworkException("Waiting for Telegram to connect…")
            else -> throw com.backendforge.telestore.core.ApiException(
                0, "Telegram isn't signed in on this phone. Open ${AppKind.current.title} and sign in to Telegram.",
            )
        }
    }

    /** The API for the signed-in server; a 401 anywhere signs the app out. */
    fun api(): TeleStoreApi {
        val server = session.state.value?.server ?: session.lastServer
        val base = ServerAddress.normalize(server) ?: ServerAddress.normalize(ServerAddress.DEFAULT)!!
        cached?.takeIf { it.baseUrl == base }?.let { return it }
        return apiFor(base).also { cached = it }
    }

    /** An API for a server typed on the sign-in screen (before anyone is signed in). */
    fun apiFor(base: HttpUrl): TeleStoreApi =
        TeleStoreApi(base, token = { session.state.value?.token }, onUnauthorized = { session.signedOut(byUser = false) })
}

