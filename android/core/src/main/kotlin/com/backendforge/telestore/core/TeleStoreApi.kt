package com.backendforge.telestore.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.FormBody
import okhttp3.MultipartBody
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * The TeleStore server's API for the Android app.
 *
 * Every request carries the signed-in token as X-Auth-Token. A 401 calls [onUnauthorized]
 * (the app signs out) and throws [UnauthorizedException].
 */
class TeleStoreApi(
    val baseUrl: HttpUrl,
    private val token: () -> String?,
    private val onUnauthorized: () -> Unit = {},
    client: OkHttpClient = defaultClient(),
    /** Where network work runs: sending AND reading replies (Android kills apps that read on the main thread). */
    private val io: CoroutineDispatcher = Dispatchers.IO,
) {
    /** Shared with image loading and the player so they use the same connections and token. */
    val http: OkHttpClient = client.newBuilder()
        // The server's session cookie: it holds "vault unlocked". Kept in memory only, so closing the app locks the vault.
        .cookieJar(MemoryCookieJar())
        .addInterceptor { chain ->
            val request = chain.request()
            val t = token()
            // Only to our own server: thumbnails from Google Drive etc. use this client too
            val ours = request.url.host == baseUrl.host && request.url.port == baseUrl.port
            chain.proceed(if (t != null && ours && request.header(TOKEN_HEADER) == null) request.newBuilder().header(TOKEN_HEADER, t).build() else request)
        }
        .build()

    val media = MediaUrls(baseUrl, token)

    /** For the few requests the server takes minutes to answer (updating yt-dlp). */
    private val slowHttp: OkHttpClient by lazy { http.newBuilder().readTimeout(6, TimeUnit.MINUTES).build() }

    // ── Sign-in ─────────────────────────────────────────────────────────────────
    suspend fun login(username: String, password: String): LoginResponse =
        post(url("auth/login"), buildJsonObject {
            put("username", username.trim())
            put("password", password)
            put("device", DEVICE)
        })

    suspend fun check(): AuthCheck = get(url("auth/check"))

    /** Ends this token on the server; never throws (signing out works offline too). */
    suspend fun logout() {
        runCatching { withContext(io) { execute(Request.Builder().url(url("auth/logout")).post(EMPTY_JSON).build()).close() } }
    }

    // ── Files ───────────────────────────────────────────────────────────────────
    /**
     * One page of a folder ("/Home", "/Home/Movies", "starred", "trash", "inbox"…), or with [query]
     * a search across all of the user's folders.
     */
    suspend fun listFiles(
        path: String = HOME,
        page: Int = 1,
        pageSize: Int = 50,
        sortBy: SortBy = SortBy.NAME,
        ascending: Boolean = true,
        query: String? = null,
        /** With path "all": only this kind (video, photo, audio or document). */
        kind: FileKind? = null,
        /** With path "all": photos and videos together (the Photos timeline). */
        mediaOnly: Boolean = false,
        /** With path "all": only files inside this /Home folder and its subfolders. */
        under: String? = null,
        /** With path "all": only the photos and videos in this Photos album (its id). */
        album: String? = null,
        /** With path "all": only photos backed up from this phone folder ("Camera"). */
        deviceFolder: String? = null,
    ): FilePage = get(
        url("files").newBuilder()
            .addQueryParameter("path", path)
            .addQueryParameter("page", page.toString())
            .addQueryParameter("page_size", pageSize.coerceIn(1, 500).toString())
            .addQueryParameter("sort_by", sortBy.wire)
            .addQueryParameter("sort_order", if (ascending) "asc" else "desc")
            .apply { query?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("q", it) } }
            .apply { (if (mediaOnly) "media" else kind?.wire)?.let { addQueryParameter("kind", it) } }
            .apply { under?.takeIf { it.isNotBlank() }?.let { addQueryParameter("under", it) } }
            .apply { album?.takeIf { it.isNotBlank() }?.let { addQueryParameter("album", it) } }
            .apply { deviceFolder?.takeIf { it.isNotBlank() }?.let { addQueryParameter("device_folder", it) } }
            .build()
    )

    // ── Private Vault ───────────────────────────────────────────────────────────
    suspend fun vaultStatus(): VaultStatus = get(url("vault/status"))
    suspend fun vaultSetupCode(email: String): MessageReply = post(url("vault/setup/request-otp"), buildJsonObject { put("email", email.trim()) })
    suspend fun vaultCheckCode(code: String, email: String): MessageReply = post(url("vault/verify-otp"), buildJsonObject {
        put("otp_code", code.trim())
        put("purpose", "Private Vault Setup")
        put("email", email.trim())
    })
    suspend fun vaultCreate(email: String, code: String, pin: String): MessageReply = post(url("vault/setup/verify-and-create"), buildJsonObject {
        put("email", email.trim())
        put("otp_code", code.trim())
        put("pin", pin)
    })
    suspend fun vaultUnlock(pin: String): MessageReply = post(url("vault/unlock"), buildJsonObject { put("pin", pin) })
    suspend fun vaultLock(): MessageReply = post(url("vault/lock"), buildJsonObject { })

    // ── Photos' Locked folder (its own PIN, separate from the vault) ─────────────
    suspend fun lockedStatus(): LockedStatus = get(url("photos/locked/status"))
    suspend fun lockedSetUp(pin: String): MessageReply = post(url("photos/locked/setup"), buildJsonObject { put("pin", pin) })
    suspend fun lockedUnlock(pin: String): MessageReply = post(url("photos/locked/unlock"), buildJsonObject { put("pin", pin) })
    suspend fun lockedLock(): MessageReply = post(url("photos/locked/lock"), buildJsonObject { })
    suspend fun lockedForgotCode(): LockedCode = post(url("photos/locked/forgot-pin/request-otp"), buildJsonObject { })
    suspend fun lockedResetPin(code: String, newPin: String): MessageReply = post(url("photos/locked/forgot-pin/reset"), buildJsonObject {
        put("otp_code", code.trim())
        put("new_pin", newPin)
    })

    /** Into the Locked folder (hidden everywhere else) or back out to Photos. Returns how many moved. */
    suspend fun lockedMove(items: List<FileItem>, locked: Boolean): Int = post<JsonObject>(url("photos/locked/move"), buildJsonObject {
        put("file_ids", JsonArray(items.map { JsonPrimitive(it.id) }))
        put("locked", locked)
    })["changed"]?.jsonPrimitive?.intOrNull ?: 0
    suspend fun vaultForgotCode(): MessageReply = post(url("vault/forgot-pin/request-otp"), buildJsonObject { })
    suspend fun vaultResetPin(code: String, newPin: String): MessageReply = post(url("vault/forgot-pin/reset"), buildJsonObject {
        put("otp_code", code.trim())
        put("new_pin", newPin)
    })
    suspend fun vaultChangePin(current: String, newPin: String): MessageReply = post(url("vault/change-pin"), buildJsonObject {
        put("current_pin", current)
        put("new_pin", newPin)
    })
    suspend fun vaultAutoLock(minutes: Int): MessageReply =
        call(Request.Builder().url(url("vault/settings")).put(buildJsonObject { put("auto_lock_minutes", minutes) }.toString().toRequestBody(JSON)).build())
    suspend fun moveIntoVault(item: FileItem, folder: String = VAULT): MessageReply = post(url("vault/move-in"), buildJsonObject {
        put("file_id", item.id)
        put("target_path", folder)
    })
    suspend fun moveOutOfVault(item: FileItem, folder: String = HOME): MessageReply = post(url("vault/move-out"), buildJsonObject {
        put("file_id", item.id)
        put("target_path", folder)
    })
    suspend fun createVaultFolder(name: String, parent: String = VAULT): MessageReply = post(url("vault/create-folder"), buildJsonObject {
        put("folder_name", name.trim())
        put("current_path", parent)
    })

    // ── Google Drive ────────────────────────────────────────────────────────────
    suspend fun cloudAccounts(): CloudAccounts = get(url("cloud/accounts"))

    /** The Google page that lets TeleStore use a Drive account (opened in the browser). */
    suspend fun driveConnectUrl(): DriveAuthUrl = post(url("cloud/gdrive/auth-url"), buildJsonObject { })

    suspend fun disconnectCloud(accountId: String) {
        withContext(io) { execute(Request.Builder().url(url("cloud/accounts").newBuilder().addPathSegment(accountId).build()).delete().build()).close() }
    }

    suspend fun driveFiles(accountId: String, folderId: String = "root", pageToken: String? = null, query: String? = null): DriveList =
        get(
            url("cloud").newBuilder().addPathSegment(accountId).addPathSegment("files")
                .addQueryParameter("folder_id", folderId)
                .addQueryParameter("page_size", "100")
                .apply { pageToken?.let { addQueryParameter("page_token", it) } }
                .apply { query?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("query", it) } }
                .build(),
        )

    suspend fun driveQuota(accountId: String): DriveQuota = get(url("cloud").newBuilder().addPathSegment(accountId).addPathSegment("storage").build())

    /** A Drive file or folder into TeleStore ("copy", or "cut" to remove it from Drive). */
    suspend fun driveToTelestore(accountId: String, fileId: String, folder: String, cut: Boolean = false): AddReply =
        post(cloudUrl(accountId, "transfer-to-telegram"), buildJsonObject {
            put("source_file_id", fileId)
            put("destination_path", folder)
            put("operation", if (cut) "cut" else "copy")
        })

    /** TeleStore files and folders into a Drive folder. */
    suspend fun telestoreToDrive(accountId: String, items: List<FileItem>, driveFolderId: String): AddReply =
        post(cloudUrl(accountId, "transfer-from-telegram"), buildJsonObject {
            put("source_file_ids", JsonArray(items.filterNot { it.isFolder }.map { JsonPrimitive(it.id) }))
            put("source_folder_paths", JsonArray(items.filter { it.isFolder }.map { JsonPrimitive(FolderPaths.childPath(it)) }))
            put("target_folder_id", driveFolderId)
            put("operation", "copy")
        })

    suspend fun driveMkdir(accountId: String, name: String, parentId: String): MessageReply =
        post(cloudUrl(accountId, "files/mkdir"), buildJsonObject { put("folder_name", name.trim()); put("parent_id", parentId) })

    suspend fun driveRename(accountId: String, fileId: String, name: String): MessageReply =
        post(cloudUrl(accountId, "files/rename"), buildJsonObject { put("file_id", fileId); put("new_name", name.trim()) })

    /** To Drive's own trash (or gone for good with [permanent]). */
    suspend fun driveDelete(accountId: String, fileId: String, permanent: Boolean = false): MessageReply =
        post(cloudUrl(accountId, "files/delete"), buildJsonObject { put("file_id", fileId); put("permanent", permanent) })

    suspend fun driveStar(accountId: String, fileId: String, starred: Boolean): MessageReply =
        post(cloudUrl(accountId, "files/star"), buildJsonObject { put("file_id", fileId); put("starred", starred) })

    /** Where a Drive file can be downloaded through this server (the phone never talks to Google). */
    fun driveDownloadPath(accountId: String, fileId: String): String = "/cloud/$accountId/download/$fileId"

    private fun cloudUrl(accountId: String, path: String) = url("cloud").newBuilder().addPathSegment(accountId).addPathSegments(path).build()

    /** What made the app close unexpectedly, so it can be fixed (the server logs it). */
    suspend fun reportCrash(report: String, version: String, device: String): MessageReply =
        post(url("system/app-crash"), buildJsonObject {
            put("report", report.take(19_000))
            put("version", version.take(40))
            put("device", device.take(120))
        })

    // ── Settings ────────────────────────────────────────────────────────────────
    suspend fun profile(): UserProfile = get(url("user/profile"))
    suspend fun isOwner(): Boolean = get<OwnerReply>(url("user/is-owner")).isOwner
    suspend fun features(): Features = get(url("user/features"))
    suspend fun serverSettings(): ServerSettings = get(url("system/settings"))
    suspend fun setArchivesEnabled(on: Boolean): ServerSettings =
        put(url("system/settings"), buildJsonObject { put("archives_enabled", on) })
    suspend fun setCloudEnabled(on: Boolean): ServerSettings =
        put(url("system/settings"), buildJsonObject { put("cloud_enabled", on) })

    // Transfers › Workers (owner only)
    suspend fun machines(): Machines = get(url("worker/machines"))
    /** [stopNow]: what it runs goes back to the queue at once; otherwise that finishes first. */
    suspend fun pauseMachine(id: String, stopNow: Boolean): MachinePaused =
        post(url("worker/machines").newBuilder().addPathSegment(id).addPathSegment("pause").build(), buildJsonObject { put("stop_now", stopNow) })
    suspend fun resumeMachine(id: String): MachinePaused =
        post(url("worker/machines").newBuilder().addPathSegment(id).addPathSegment("resume").build(), buildJsonObject { })

    /** [user]: an id from the user list, or the signed-in username for your own password. Empty [current] when you have none yet. */
    suspend fun changePassword(user: String, current: String, new: String): MessageReply =
        put(url("user").newBuilder().addPathSegment(user).addPathSegment("password").build(), buildJsonObject {
            put("current_password", current)
            put("new_password", new)
        })

    /** A code and a link that opens the bot in Telegram; sending it links this account's Telegram. */
    suspend fun telegramVerification(): TelegramVerification =
        post(url("telegram/generate-verification"), buildJsonObject { put("user_id", "None") })

    suspend fun indexChat(): IndexChat = get(url("user/index-chat"))
    suspend fun setIndexChat(chatId: Long): IndexChat = put(url("user/index-chat"), buildJsonObject { put("index_chat_id", chatId) })

    /** Forgot password: a 6-digit code goes to the account's email. */
    suspend fun forgotPassword(username: String): MessageReply =
        post(url("auth/forgot-password/request"), buildJsonObject { put("username", username.trim()) })

    suspend fun resetPassword(username: String, code: String, new: String): MessageReply =
        post(url("auth/forgot-password/reset"), buildJsonObject {
            put("username", username.trim())
            put("code", code.trim())
            put("new_password", new)
        })

    suspend fun vaultRecoveryCode(email: String, pin: String): MessageReply =
        post(url("vault/recovery-email/request-otp"), buildJsonObject {
            put("email", email.trim())
            put("pin", pin)
        })

    suspend fun vaultRecoveryConfirm(email: String, pin: String, code: String): MessageReply =
        post(url("vault/recovery-email/confirm"), buildJsonObject {
            put("email", email.trim())
            put("pin", pin)
            put("otp_code", code.trim())
        })

    // Users (owner)
    suspend fun users(): ManagedUsers = get(url("user"))

    /** A password account ([username] and [password]) or a Google one (email only). */
    suspend fun addUser(email: String, canUpload: Boolean, username: String? = null, password: String? = null): ManagedUser =
        post(url("user"), buildJsonObject {
            username?.let { put("username", it.trim()) }
            password?.let { put("password", it) }
            put("email", email.trim())
            put("can_upload", canUpload)
        })

    suspend fun updateUser(id: String, email: String? = null, active: Boolean? = null, canUpload: Boolean? = null, archives: ArchiveChoice? = null, cloud: ArchiveChoice? = null): ManagedUser =
        put(url("user").newBuilder().addPathSegment(id).build(), buildJsonObject {
            email?.let { put("email", it.trim()) }
            active?.let { put("active", it) }
            canUpload?.let { put("can_upload", it) }
            archives?.let { put("archives", it.wire) }
            cloud?.let { put("cloud", it.wire) }
        })

    suspend fun removeUser(id: String) = delete(url("user").newBuilder().addPathSegment(id).build())

    // Video downloads (yt-dlp; changing them is for the owner)
    suspend fun mediaSettings(): MediaSettings = get(url("transfers/remote/media/settings"))

    suspend fun uploadCookies(name: String, bytes: ByteArray): MediaSettings =
        call(
            Request.Builder().url(url("transfers/remote/media/cookies")).post(
                MultipartBody.Builder().setType(MultipartBody.FORM)
                    .addFormDataPart("file", name, bytes.toRequestBody("text/plain".toMediaType()))
                    .build(),
            ).build(),
        )

    suspend fun removeCookies(): MediaSettings = call(Request.Builder().url(url("transfers/remote/media/cookies")).delete().build())

    /** Installs the newest yt-dlp on the server; takes up to a few minutes. */
    suspend fun updateDownloader(): MediaSettings =
        call(Request.Builder().url(url("transfers/remote/media/update")).post(EMPTY_JSON).build(), slowHttp)
    suspend fun useBuiltinDownloader(): MediaSettings = post(url("transfers/remote/media/use-builtin"), buildJsonObject { })

    suspend fun mediaSyncs(): MediaSyncs = get(url("transfers/remote/media/syncs"))
    suspend fun setSyncEnabled(id: String, enabled: Boolean): MediaSync =
        post(syncUrl(id), buildJsonObject { put("enabled", enabled) })
    suspend fun checkSync(id: String): SyncCheck = post(syncUrl(id).newBuilder().addPathSegment("check").build(), buildJsonObject { })
    suspend fun removeSync(id: String) = delete(syncUrl(id))
    private fun syncUrl(id: String) = url("transfers/remote/media/syncs").newBuilder().addPathSegment(id).build()

    // Instagram (the owner's account, used for every import)
    suspend fun instagramSession(): InstagramSession = get(url("transfers/remote/instagram/session"))
    suspend fun instagramLogin(username: String, password: String): InstagramSession =
        post(url("transfers/remote/instagram/session/login"), buildJsonObject {
            put("username", username.trim())
            put("password", password)
        })
    suspend fun instagramCode(code: String): InstagramSession =
        post(url("transfers/remote/instagram/session/2fa"), buildJsonObject { put("code", code.trim()) })
    suspend fun instagramBrowserSession(sessionId: String): InstagramSession =
        post(url("transfers/remote/instagram/session/browser"), buildJsonObject { put("sessionid", sessionId.trim()) })
    suspend fun instagramLogout(): InstagramSession = call(Request.Builder().url(url("transfers/remote/instagram/session")).delete().build())

    // ── Archives ────────────────────────────────────────────────────────────────
    /** What's inside a ZIP, RAR, 7z or TAR. The server reads the archive, so this can take a while. */
    suspend fun inspectArchive(item: FileItem): ArchiveContents =
        get(url("archive/inspect").newBuilder().addPathSegment(item.id).build())

    /** Unpacks the archive into [folder] on the server; progress in [archiveTasks]. */
    suspend fun extractArchive(item: FileItem, folder: String): MessageReply =
        post(url("archive/extract"), buildJsonObject {
            put("file_id", item.id)
            put("target_path", folder)
        })

    /** Packs [items] into one ZIP saved in [folder]. */
    suspend fun compress(items: List<FileItem>, folder: String, zipName: String): MessageReply =
        post(url("archive/compress"), buildJsonObject {
            put("item_ids", JsonArray(items.map { JsonPrimitive(it.id) }))
            put("destination_path", folder)
            put("zip_name", zipName.trim())
        })

    suspend fun archiveTasks(): ArchiveTasks = get(url("archive/tasks"))
    suspend fun cancelArchiveTask(id: String): MessageReply =
        post(url("archive/tasks").newBuilder().addPathSegment(id).addPathSegment("cancel").build(), buildJsonObject { })

    // ── Account ─────────────────────────────────────────────────────────────────
    /** How much the account stores, out of its quota. */
    suspend fun storage(): StorageStats = get(url("files/analytics"))

    // ── Straight from Telegram (the phone's own Telegram account) ──────────────
    suspend fun directConfig(): DirectConfig = get(url("direct/config"))

    suspend fun directPrepare(folder: String, name: String, size: Long): DirectPlan =
        post(url("direct/prepare"), buildJsonObject {
            put("path", folder)
            put("filename", name)
            put("filesize", size)
        })

    /** Saves a file whose parts are in the storage channel ([messages]: part index to message id). */
    suspend fun directComplete(
        folder: String, name: String, size: Long, messages: Map<Int, Long>, takenAt: String? = null, deviceFolder: String? = null,
    ): DirectSaved =
        post(url("direct/complete"), buildJsonObject {
            put("path", folder)
            put("filename", name)
            put("filesize", size)
            put("parts", kotlinx.serialization.json.buildJsonArray {
                messages.toSortedMap().forEach { (index, id) ->
                    add(buildJsonObject {
                        put("part_index", index)
                        put("message_id", id)
                    })
                }
            })
            takenAt?.let { put("taken_at", it) }
            deviceFolder?.let { put("device_folder", it) }
        })

    suspend fun directLocate(fileId: String): DirectLocation =
        get(url("direct/locate").newBuilder().addPathSegment(fileId).build())

    // ── Playback ────────────────────────────────────────────────────────────────
    /** Size, length, audio tracks and subtitles of a video (the server probes it once, then caches it). */
    suspend fun mediaInfo(item: FileItem): MediaInfo {
        // Only the owner's files can be probed; shared ones play as they are
        if (item.fromShare) throw ApiException(0, "Not available for shared files.")
        return get(media.info(item))
    }

    // ── Uploads (the website's chunked protocol) ────────────────────────────────
    /** Starts an upload, or continues [resumeId] when the server still has it. */
    /** With [shareId], [folder] is relative to that shared folder ("" is the folder itself) and the file goes to its owner. */
    suspend fun uploadInit(
        name: String, size: Long, folder: String, resumeId: String? = null, takenAt: String? = null, durationSeconds: Double? = null,
        shareId: String? = null, deviceFolder: String? = null,
    ): UploadSession =
        post(url("files/upload/init"), buildJsonObject {
            put("filename", name)
            put("filesize", size)
            put("path", folder)
            shareId?.let { put("share_id", it) }
            resumeId?.let { put("resume_upload_id", it) }
            takenAt?.let { put("taken_at", it) }
            durationSeconds?.let { put("duration", it) }
            deviceFolder?.let { put("device_folder", it) }
        })

    /** Tells the server a video's length (the phone knows it; older backups didn't send it). */
    suspend fun setDuration(item: FileItem, seconds: Double): JsonObject = photoMeta(item, buildJsonObject { put("duration", seconds) })

    /** Makes every folder along [fullPath] (e.g. "/Home/Phone Backup/Camera"); fine if they exist. */
    suspend fun createFolderPath(fullPath: String): MessageReply =
        post(url("folders/create-path"), buildJsonObject { put("fullPath", fullPath) })

    /** One chunk as the raw body; a chunk sent twice is simply written again in place. */
    suspend fun uploadChunk(uploadId: String, index: Int, bytes: ByteArray, length: Int = bytes.size) {
        val body = bytes.toRequestBody(OCTET, 0, length)
        val request = Request.Builder().url(url("files/upload/chunk/$uploadId/$index")).put(body).build()
        withContext(io) { execute(request).close() }
    }

    suspend fun uploadComplete(uploadId: String): UploadStatus =
        call(Request.Builder().url(url("files/upload/complete")).post(FormBody.Builder().add("upload_id", uploadId).build()).build())

    suspend fun uploadStatus(uploadId: String): UploadStatus = get(url("files/upload/status/$uploadId"))

    /** Drops the server's half-uploaded copy; never throws. */
    suspend fun uploadAbort(uploadId: String) {
        runCatching { post<MessageReply>(url("files/upload/abort"), buildJsonObject { put("upload_id", uploadId) }) }
    }

    // ── Folder downloads and server transfers ──────────────────────────────────
    /** A folder is downloaded as one or more ZIP files of up to 2 GB each. */
    /** How much a folder holds, subfolders included. */
    suspend fun folderStats(folder: FileItem): FolderStats =
        get(url("folders/stats").newBuilder().addQueryParameter("id", folder.id).build())

    suspend fun folderDownloadInfo(folderPath: String): FolderDownloadInfo =
        get(url("folders/download-info").newBuilder().addQueryParameter("path", folderPath).build())

    /** The server's own transfers (cloud leech, Google Drive, video links). */
    suspend fun remoteTasks(): RemoteTaskList = get(url("transfers/remote/tasks"))
    suspend fun cancelRemote(taskId: String): MessageReply = post(url("transfers/remote/cancel"), buildJsonObject { put("task_id", taskId) })
    suspend fun retryRemote(taskId: String): MessageReply = post(url("transfers/remote/retry"), buildJsonObject { put("task_id", taskId) })
    suspend fun cancelRemoteGroup(groupId: String): MessageReply = post(url("transfers/remote/cancel-group"), buildJsonObject { put("group_id", groupId) })
    suspend fun resumeRemoteGroup(groupId: String): MessageReply = post(url("transfers/remote/resume-group"), buildJsonObject { put("group_id", groupId) })
    suspend fun clearFinishedRemote(): MessageReply = post(url("transfers/remote/clear-completed"), buildJsonObject { })
    /** Re-queues only the files of a folder transfer that failed. */
    suspend fun retryFailedRemote(groupId: String): RetryFailedReply = post(url("transfers/remote/retry-failed"), buildJsonObject { put("group_id", groupId) })

    /** One page of a folder transfer's files; [filter] is all, active, waiting, failed or done; [query] matches names. */
    suspend fun remoteGroupTasks(groupId: String, filter: String = "all", query: String = "", offset: Int = 0, limit: Int = 50): GroupTaskPage =
        get(
            url("transfers/remote/groups").newBuilder().addPathSegment(groupId).addPathSegment("tasks")
                .addQueryParameter("filter", filter)
                .apply { if (query.isNotBlank()) addQueryParameter("q", query.trim()) }
                .addQueryParameter("offset", offset.coerceAtLeast(0).toString())
                .addQueryParameter("limit", limit.coerceIn(1, 200).toString())
                .build(),
        )

    // ── Add from a link (the server fetches it) ────────────────────────────────
    /** A Google Drive file or folder, a magnet, or a direct link, saved into [folder]. */
    suspend fun addFromLink(link: String, folder: String): AddReply =
        post(url("transfers/remote/add"), buildJsonObject {
            put("url", link.trim())
            put("destination_path", folder)
        })

    /** A .torrent file's bytes. */
    suspend fun addTorrent(name: String, bytes: ByteArray, folder: String): AddReply =
        call(
            Request.Builder().url(url("transfers/remote/upload-torrent")).post(
                MultipartBody.Builder().setType(MultipartBody.FORM)
                    .addFormDataPart("file", name, bytes.toRequestBody("application/x-bittorrent".toMediaType()))
                    .addFormDataPart("destination_path", folder)
                    .build(),
            ).build(),
        )

    /** What a video link holds (title, sizes, or a playlist's videos). Can take a while: the server asks the site. */
    suspend fun mediaPreview(link: String): MediaPreview =
        post(url("transfers/remote/media/preview"), buildJsonObject { put("url", link.trim()) })

    suspend fun downloadMedia(link: String, choice: JsonObject, folder: String, items: List<Int>? = null, sync: Boolean = false): AddReply =
        post(url("transfers/remote/media"), buildJsonObject {
            put("url", link.trim())
            put("choice", choice)
            put("destination", homeDestination(folder))
            items?.let { put("items", JsonArray(it.map { i -> JsonPrimitive(i) })) }
            put("sync", sync)
        })

    suspend fun instagramPreview(link: String): InstagramPreview =
        post(url("transfers/remote/instagram/preview"), buildJsonObject { put("url", link.trim()) })

    suspend fun importInstagram(link: String, folder: String): AddReply =
        post(url("transfers/remote/instagram"), buildJsonObject {
            put("url", link.trim())
            put("destination", homeDestination(folder))
        })

    private fun homeDestination(folder: String) = buildJsonObject {
        put("kind", "home")
        put("path", folder)
    }

    // ── Folder & File Actions ───────────────────────────────────────────────────
    suspend fun createFolder(name: String, parentPath: String = HOME): MessageReply =
        post(url("folders/create"), buildJsonObject {
            put("folderName", name.trim())
            put("currentPath", parentPath)
        })

    suspend fun rename(item: FileItem, newName: String): MessageReply =
        post(url("files/rename"), buildJsonObject {
            put("file_id", item.id)
            put("new_name", newName.trim())
        })

    suspend fun move(item: FileItem, targetFolderPath: String): MessageReply =
        post(url("files/move"), buildJsonObject {
            put("file_id", item.id)
            put("target_path", targetFolderPath)
        })

    suspend fun copy(item: FileItem, targetFolderPath: String): MessageReply =
        post(url("files/copy"), buildJsonObject {
            put("file_id", item.id)
            put("target_path", targetFolderPath)
        })

    suspend fun setStarred(item: FileItem, starred: Boolean): Boolean {
        val reply: StarReply = post(url("files/star"), buildJsonObject {
            put("file_id", item.id)
            put("starred", starred)
        })
        return reply.starred
    }

    /** Moves [item] to the trash; a protected item (or one inside a protected folder) throws [ProtectedException]. */
    suspend fun trash(item: FileItem): MessageReply =
        post(url("files/trash"), buildJsonObject {
            put("file_id", item.id)
        })

    suspend fun restore(item: FileItem): MessageReply =
        post(url("files/restore"), buildJsonObject {
            put("file_id", item.id)
        })

    /** Deletes [item] for good; protected items throw [ProtectedException]. */
    suspend fun deleteForever(item: FileItem): MessageReply =
        post(url("files/delete"), buildJsonObject {
            put("file_id", item.id)
        })

    /** Deletes everything in the trash except protected items; [EmptyTrashReply.kept] counts those. */
    suspend fun emptyTrash(): EmptyTrashReply = post(url("files/trash/empty"), buildJsonObject { })

    // ── Protect from deletion ───────────────────────────────────────────────────
    /** How this account confirms removing protection: password, an email code, or nothing set up. */
    suspend fun protectionMethod(): ProtectionMethod = get(url("files/protection"))

    /** Emails a 6-digit code (accounts without a password). */
    suspend fun sendProtectionCode(): MessageReply = post(url("files/protection/code"), buildJsonObject { })

    /** Trades the password or the emailed code for a single-use token that removes protection from [item] only. */
    suspend fun unlockProtection(item: FileItem, password: String? = null, code: String? = null): UnlockReply =
        post(url("files/protection/unlock"), buildJsonObject {
            if (password != null) put("password", password)
            if (code != null) put("code", code.trim())
            put("file_id", item.id)
        })

    /** Protects or unprotects [item]; turning it off needs the [unlockToken] from [unlockProtection] for it. Returns whether it's protected now. */
    suspend fun setProtected(item: FileItem, protected: Boolean, unlockToken: String? = null): Boolean =
        post<ProtectReply>(url("files/protect"), buildJsonObject {
            put("file_id", item.id)
            put("protected", protected)
            if (unlockToken != null) put("unlock_token", unlockToken)
        }).protected

    /** Sets a folder's colour (one of [FolderColors.names]) or clears it with null. */
    suspend fun setFolderColor(item: FileItem, color: String?): String? =
        post<ColorReply>(url("files/color"), buildJsonObject {
            put("file_id", item.id)
            put("color", color)
        }).color

    /** Camera, exposure and location details the server read from a photo. */
    /** Moves a photo to Photos' Archive (out of the timeline), or back. */
    suspend fun setArchived(item: FileItem, archived: Boolean): JsonObject = photoMeta(item, buildJsonObject { put("archived", archived) })

    /** The photo's caption ("" clears it). */
    suspend fun setCaption(item: FileItem, caption: String): JsonObject = photoMeta(item, buildJsonObject { put("caption", caption) })

    /** When the photo was taken (ISO date-time with its offset); the timeline moves it there. */
    suspend fun setTakenAt(item: FileItem, iso: String): JsonObject = photoMeta(item, buildJsonObject { put("taken_at", iso) })

    /** Where the photo was taken; nulls remove the owner's location (the photo's own GPS shows again). */
    suspend fun setPhotoLocation(item: FileItem, place: String?, latitude: Double?, longitude: Double?): JsonObject =
        photoMeta(item, buildJsonObject {
            put("place", place)
            put("latitude", latitude)
            put("longitude", longitude)
        })

    /** Photos' own Favourites (not Files' Starred). */
    suspend fun setPhotoFavorite(item: FileItem, favorite: Boolean): JsonObject = photoMeta(item, buildJsonObject { put("favorite", favorite) })

    /** Photos' own Trash: the photo leaves Photos (its file stays in Files), or comes back. */
    suspend fun setPhotoTrashed(item: FileItem, trashed: Boolean): JsonObject = photoMeta(item, buildJsonObject { put("trashed", trashed) })

    /**
     * One change for several photos (Photos' selection): favourite, archive, Photos' Trash or
     * [removed] (delete forever from Photos; the files stay in Files). Returns how many changed.
     */
    suspend fun photosBatch(
        items: List<FileItem>,
        favorite: Boolean? = null,
        archived: Boolean? = null,
        trashed: Boolean? = null,
        removed: Boolean? = null,
    ): Int = post<JsonObject>(url("files/photos/batch"), buildJsonObject {
        put("file_ids", JsonArray(items.map { JsonPrimitive(it.id) }))
        favorite?.let { put("favorite", it) }
        archived?.let { put("archived", it) }
        trashed?.let { put("trashed", it) }
        removed?.let { put("removed", it) }
    })["changed"]?.jsonPrimitive?.intOrNull ?: 0

    private suspend fun photoMeta(item: FileItem, body: JsonObject): JsonObject =
        post(url("files").newBuilder().addPathSegment(item.id).addPathSegment("photo-meta").build(), body)

    suspend fun photoInfo(item: FileItem): PhotoInfo =
        PhotoInfo.fromJson(get<JsonObject>(url("files").newBuilder().addPathSegment(item.id).addPathSegment("photo-info").build()))

    // ── Playlists ───────────────────────────────────────────────────────────────
    /** Liked music first, then the user's playlists. */
    suspend fun playlists(): List<Playlist> = get<PlaylistsReply>(url("files/playlists")).playlists

    /** One playlist with its items. */
    suspend fun playlist(id: String): Playlist = get(playlistUrl(id))

    suspend fun createPlaylist(name: String, items: List<FileItem> = emptyList()): Playlist = post(url("files/playlists"), buildJsonObject {
        put("name", name.trim())
        if (items.isNotEmpty()) put("file_ids", fileIds(items))
    })

    suspend fun renamePlaylist(id: String, name: String): Playlist =
        call(Request.Builder().url(playlistUrl(id)).patch(buildJsonObject { put("name", name.trim()) }.toString().toRequestBody(JSON)).build())

    suspend fun deletePlaylist(id: String) {
        call<MessageReply>(Request.Builder().url(playlistUrl(id)).delete().build())
    }

    suspend fun addToPlaylist(id: String, items: List<FileItem>): Playlist =
        post(playlistUrl(id, "items"), buildJsonObject { put("file_ids", fileIds(items)) })

    suspend fun removeFromPlaylist(id: String, items: List<FileItem>): Playlist =
        post(playlistUrl(id, "items/remove"), buildJsonObject { put("file_ids", fileIds(items)) })

    /** [items] in their new order (exactly the playlist's items). */
    suspend fun reorderPlaylist(id: String, items: List<FileItem>): Playlist =
        put(playlistUrl(id, "order"), buildJsonObject { put("file_ids", fileIds(items)) })

    /** Likes or unlikes [item]; returns whether it's liked now. */
    suspend fun setLiked(item: FileItem, liked: Boolean): Boolean = post<LikeReply>(url("files/playlists/like"), buildJsonObject {
        put("file_id", item.id)
        put("liked", liked)
    }).liked

    // ── Photos' albums (lists of photos in the library; see PhotoAlbums.kt) ─────
    /** Your albums (A to Z) and the phone folders photos were backed up from. */
    suspend fun photoAlbums(): PhotoAlbums = get(url("photos/albums"))

    /** The library's photos with a place, newest first, and how many places are still being read (see PhotoPlaces.kt). */
    suspend fun photoPlaces(): PhotoPlacesReply = get(url("photos/places"))

    suspend fun createAlbum(name: String, items: List<FileItem> = emptyList()): NewAlbum = post(url("photos/albums"), buildJsonObject {
        put("name", name.trim())
        if (items.isNotEmpty()) put("file_ids", fileIds(items))
    })

    suspend fun renameAlbum(id: String, name: String) {
        call<JsonObject>(Request.Builder().url(albumUrl(id)).patch(buildJsonObject { put("name", name.trim()) }.toString().toRequestBody(JSON)).build())
    }

    /** The album goes; its photos stay in Photos. */
    suspend fun deleteAlbum(id: String) {
        call<JsonObject>(Request.Builder().url(albumUrl(id)).delete().build())
    }

    /** Adds to the album (nothing moves); how many weren't in it yet. */
    suspend fun addToAlbum(id: String, items: List<FileItem>): Int =
        post<JsonObject>(albumUrl(id, "add"), buildJsonObject { put("file_ids", fileIds(items)) })["added"]?.jsonPrimitive?.intOrNull ?: 0

    /** Out of the album only: they stay in Photos. */
    suspend fun removeFromAlbum(id: String, items: List<FileItem>): Int =
        post<JsonObject>(albumUrl(id, "remove"), buildJsonObject { put("file_ids", fileIds(items)) })["removed"]?.jsonPrimitive?.intOrNull ?: 0

    /** For the backup: which of [items] (name to size) are in the library already, in the same order. */
    suspend fun inLibrary(items: List<Pair<String, Long>>): List<Boolean> =
        post<JsonObject>(url("photos/library/exists"), buildJsonObject {
            put("items", JsonArray(items.map { (name, size) -> buildJsonObject { put("name", name); put("size", size) } }))
        })["exists"]?.let { it as? JsonArray }?.map { it.jsonPrimitive.booleanOrNull == true } ?: items.map { false }

    private fun albumUrl(id: String, rest: String? = null): HttpUrl =
        url("photos/albums").newBuilder().addPathSegment(id).apply { if (rest != null) addPathSegment(rest) }.build()

    private fun playlistUrl(id: String, rest: String? = null): HttpUrl =
        url("files/playlists").newBuilder().addPathSegment(id).apply { if (rest != null) addPathSegments(rest) }.build()

    private fun fileIds(items: List<FileItem>) = kotlinx.serialization.json.JsonArray(items.map { kotlinx.serialization.json.JsonPrimitive(it.id) })

    // ── Notifications ───────────────────────────────────────────────────────────
    /** The newest notifications, or with [after] only those newer than that id. */
    suspend fun notifications(after: String? = null, limit: Int = 30): NotificationList = get(
        url("user/notifications").newBuilder()
            .apply { after?.let { addQueryParameter("after", it) } }
            .addQueryParameter("limit", limit.coerceIn(1, 100).toString())
            .build()
    )

    /** Marks [ids] read, or every one with [all]; returns how many are still unread. */
    suspend fun markNotificationsRead(ids: List<String> = emptyList(), all: Boolean = false): Int = post<UnreadReply>(url("user/notifications/read"), buildJsonObject {
        put("ids", kotlinx.serialization.json.JsonArray(ids.map { kotlinx.serialization.json.JsonPrimitive(it) }))
        put("all", all)
    }).unread

    // ── Sharing (the owner's Share dialog) ──────────────────────────────────────
    suspend fun shareView(itemId: String): ShareView = get(shareItemUrl(itemId))

    /** Turns the link on or off and changes its settings (see [LinkSettings]). */
    suspend fun setShareLink(itemId: String, settings: LinkSettings): ShareView =
        put(shareItemUrl(itemId, "link"), buildJsonObject {
            put("enabled", settings.enabled)
            settings.allowDownload?.let { put("allow_download", it) }
            settings.expiresAt?.let { put("expires_at", it) }
            if (settings.clearExpiry) put("clear_expiry", true)
            settings.maxDownloads?.let { put("max_downloads", it) }
            if (settings.clearLimit) put("clear_limit", true)
        })

    /** A new link address; the old one stops working. */
    suspend fun resetShareLink(itemId: String): ShareView = post(shareItemUrl(itemId, "link/reset"), buildJsonObject { })

    /** [who]: a username or email. */
    suspend fun addShareMember(itemId: String, who: String, role: ShareRole): ShareView =
        post(shareItemUrl(itemId, "members"), buildJsonObject {
            put("who", who.trim())
            put("role", role.wire)
        })

    suspend fun setShareMemberRole(itemId: String, userId: String, role: ShareRole): ShareView =
        call(
            Request.Builder().url(shareMemberUrl(itemId, userId))
                .patch(buildJsonObject { put("role", role.wire) }.toString().toRequestBody(JSON)).build(),
        )

    suspend fun removeShareMember(itemId: String, userId: String): ShareView =
        call(Request.Builder().url(shareMemberUrl(itemId, userId)).delete().build())

    /** Removes everyone and turns the link off. */
    suspend fun stopSharing(itemId: String): ShareView = call(Request.Builder().url(shareItemUrl(itemId)).delete().build())

    suspend fun sharedByMe(): List<MyShare> = get<SharedByMe>(url("shares/mine")).shares

    // ── Shared with me ──────────────────────────────────────────────────────────
    suspend fun sharedWithMe(): List<ShareWithMe> = get<SharedWithMe>(url("shares/with-me")).shares

    /** A folder of a share; [path] is relative to the shared folder ("" = the shared folder). */
    suspend fun browseShare(shareId: String, path: String = ""): ShareBrowse =
        get(shareUrl(shareId, "browse").newBuilder().addQueryParameter("path", path).build())

    /** A shared folder (or one inside it) as zip parts. */
    suspend fun shareZipInfo(shareId: String, path: String = ""): FolderDownloadInfo =
        get(shareUrl(shareId, "zip-info").newBuilder().addQueryParameter("path", path).build())

    // Editors only (a viewer gets 403)
    suspend fun shareNewFolder(shareId: String, path: String, name: String): MessageReply =
        post(shareUrl(shareId, "folders"), buildJsonObject {
            put("path", path)
            put("name", name.trim())
        })

    suspend fun shareRename(shareId: String, fileId: String, newName: String): MessageReply =
        post(shareUrl(shareId, "rename"), buildJsonObject {
            put("file_id", fileId)
            put("new_name", newName.trim())
        })

    /** [targetPath] is relative to the shared folder. */
    suspend fun shareMove(shareId: String, fileId: String, targetPath: String): MessageReply =
        post(shareUrl(shareId, "move"), buildJsonObject {
            put("file_id", fileId)
            put("target_path", targetPath)
        })

    /** Goes to the owner's Trash. */
    suspend fun shareTrash(shareId: String, fileId: String): MessageReply =
        post(shareUrl(shareId, "trash"), buildJsonObject { put("file_id", fileId) })

    private fun shareItemUrl(itemId: String, rest: String? = null): HttpUrl =
        url("shares/item").newBuilder().addPathSegment(itemId).apply { if (rest != null) addPathSegments(rest) }.build()

    private fun shareMemberUrl(itemId: String, userId: String): HttpUrl =
        shareItemUrl(itemId, "members").newBuilder().addPathSegment(userId).build()

    private fun shareUrl(shareId: String, rest: String): HttpUrl =
        url("shares").newBuilder().addPathSegment(shareId).addPathSegments(rest).build()

    // ── Your devices ────────────────────────────────────────────────────────────
    /** Where this account is signed in, this phone first. */
    suspend fun devices(): List<SignedInDevice> = get<DevicesReply>(url("auth/devices")).devices

    /** Signs another device out; its next request lands on its sign-in screen. */
    suspend fun signOutDevice(id: String): MessageReply =
        call(Request.Builder().url(url("auth/devices").newBuilder().addPathSegment(id).build()).delete().build())

    /** Signs out every device but this one; returns how many. */
    suspend fun signOutOtherDevices(): Int = post<SignedOutReply>(url("auth/devices/sign-out-others"), buildJsonObject { }).signedOut

    /** Every file in [folderPath] and its subfolders (for folders kept offline). */
    suspend fun filesUnder(folderPath: String, max: Int = 5000): List<FileItem> {
        val found = mutableListOf<FileItem>()
        val folders = ArrayDeque(listOf(folderPath))
        while (folders.isNotEmpty() && found.size < max) {
            val path = folders.removeFirst()
            var page = 1
            while (true) {
                val result = listFiles(path, page = page, pageSize = 500)
                result.files.forEach { if (it.isFolder) folders += FolderPaths.childPath(it) else found += it }
                if (result.pagination?.hasNext != true) break
                page++
            }
        }
        return found.take(max)
    }

    // ── Plumbing ────────────────────────────────────────────────────────────────
    fun url(path: String): HttpUrl = baseUrl.newBuilder().addPathSegments(path).build()

    private suspend inline fun <reified T> get(url: HttpUrl): T =
        call(Request.Builder().url(url).get().build())

    private suspend inline fun <reified T> post(url: HttpUrl, body: JsonObject): T =
        call(Request.Builder().url(url).post(body.toString().toRequestBody(JSON)).build())

    private suspend inline fun <reified T> put(url: HttpUrl, body: JsonObject): T =
        call(Request.Builder().url(url).put(body.toString().toRequestBody(JSON)).build())

    private suspend fun delete(url: HttpUrl) {
        withContext(io) { execute(Request.Builder().url(url).delete().build()).close() }
    }

    /** Sends the request and reads and decodes the reply, all on [io], never on the caller's thread. */
    private suspend inline fun <reified T> call(request: Request, client: OkHttpClient = http): T = withContext(io) {
        val text = try {
            execute(request, client).use { it.body?.string().orEmpty() }
        } catch (e: IOException) {
            throw NetworkException("The connection to ${baseUrl.host} was lost. Try again.", e)
        }
        try {
            json.decodeFromString<T>(text)
        } catch (e: SerializationException) {
            throw ApiException(0, "The server sent a reply the app couldn't read. Update the app or the server.")
        }
    }

    /** Runs the request (blocking; call it on [io]); a refused request becomes an [ApiException]. */
    private fun execute(request: Request, client: OkHttpClient = http): Response {
        val response = try {
            client.newCall(request).execute()
        } catch (e: IOException) {
            throw NetworkException("Couldn't reach ${baseUrl.host}. Check your connection.", e)
        }
        if (response.isSuccessful) return response
        val message = response.use { errorMessage(it) }
        // A wrong vault PIN is a 401 too, but it isn't the sign-in that failed: stay signed in
        if (response.code == 401 && request.url.encodedPath.contains("/vault/")) {
            throw ApiException(401, message ?: "Incorrect vault PIN.")
        }
        if (response.code == 401) {
            onUnauthorized()
            throw UnauthorizedException(message ?: "Please sign in again.")
        }
        if (response.code == 423) throw ProtectedException(message ?: "This item is protected. Remove protection first.")
        if (response.code == 429) {
            val wait = response.header("Retry-After")?.toLongOrNull() ?: 3
            throw RetryLaterException(wait.coerceIn(1, 60), message ?: "The server is busy. Trying again shortly.")
        }
        throw ApiException(response.code, message ?: "The server answered with an error (${response.code}).")
    }

    companion object {
        const val TOKEN_HEADER = "X-Auth-Token"
        const val DEVICE = "android"
        const val HOME = "/Home"
        const val VAULT = "/Vault"

        /** [path] is the Private Vault or a folder inside it. */
        fun inVault(path: String): Boolean = path == VAULT || path.startsWith("$VAULT/")
        private val JSON = "application/json".toMediaType()
        private val OCTET = "application/octet-stream".toMediaType()
        private val EMPTY_JSON = "{}".toRequestBody(JSON)
        val json = Json { ignoreUnknownKeys = true; explicitNulls = false; coerceInputValues = true }

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(120, TimeUnit.SECONDS) // video link previews ask the site and can be slow
            .build()

        /** FastAPI's {"detail": "..."} (or a list of validation problems) as one readable line. */
        internal fun errorMessage(response: Response): String? {
            val text = runCatching { response.body?.string() }.getOrNull()?.takeIf { it.isNotBlank() } ?: return null
            val detail = runCatching { json.parseToJsonElement(text).jsonObject["detail"] }.getOrNull() ?: return null
            return when (detail) {
                is JsonPrimitive -> detail.contentOrNull
                is JsonArray -> detail.mapNotNull { (it as? JsonObject)?.get("msg")?.jsonPrimitive?.contentOrNull }.joinToString("; ").ifBlank { null }
                else -> null
            }
        }
    }
}
