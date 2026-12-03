package com.backendforge.telestore.data

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import com.backendforge.telestore.TeleStoreApplication

/**
 * One TeleStore sign-in for the three apps (TeleStore, TeleStore - Photos, TeleStore - Music):
 * an app with nobody signed in takes the sign-in of another one that has it, and signing out of one
 * signs out of all of them. Only apps signed with the same key as this one can ask: [SessionShareProvider]
 * checks the caller, and [SiblingSessions] checks the app it asks.
 */
object SiblingSessions {
    const val GET_SESSION = "get_session"
    const val SIGNED_OUT = "signed_out"
    const val TOKEN_ENDED = "token_ended"
    const val GET_BACKUP = "get_backup"
    const val KEY_SERVER = "server"
    const val KEY_USER = "username"
    const val KEY_TOKEN = "token"
    const val KEY_SETTINGS = "settings"

    fun authority(kind: AppKind) = "${kind.packageName}.session"

    /** The sign-in of another TeleStore app on this phone, or null. Blocking (IPC): call off the main thread. */
    fun find(context: Context): Session? {
        for (kind in AppKind.current.others) {
            val reply = ask(context, kind, GET_SESSION) ?: continue
            val server = reply.getString(KEY_SERVER) ?: continue
            val token = reply.getString(KEY_TOKEN) ?: continue
            return Session(server, reply.getString(KEY_USER).orEmpty(), token)
        }
        return null
    }

    /** Signs the other apps out too (the person signed out here). Blocking: call off the main thread. */
    fun signOutOthers(context: Context) {
        AppKind.current.others.forEach { ask(context, it, SIGNED_OUT) }
    }

    /** The server ended [token]: the apps using that same sign-in drop it too. Blocking: call off the main thread. */
    fun tokenEnded(context: Context, token: String) {
        AppKind.current.others.forEach { ask(context, it, TOKEN_ENDED, token) }
    }

    /** The photo backup's settings from TeleStore (backup lives in TeleStore - Photos now). */
    fun backupSettingsFromFiles(context: Context): String? = ask(context, AppKind.FILES, GET_BACKUP)?.getString(KEY_SETTINGS)

    private fun ask(context: Context, kind: AppKind, method: String, arg: String? = null): Bundle? = runCatching {
        val authority = authority(kind)
        // Only an app signed like this one (not some other app using the same package name)
        val provider = context.packageManager.resolveContentProvider(authority, 0) ?: return null
        if (!AppKind.signatureMatches(context, provider.applicationInfo.uid)) return null
        context.contentResolver.call(Uri.parse("content://$authority"), method, arg, null)
    }.getOrNull()
}

/** Answers the other TeleStore apps (see [SiblingSessions]); anyone else gets nothing. */
class SessionShareProvider : ContentProvider() {
    override fun onCreate() = true

    override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
        val context = context ?: return null
        val caller = Binder.getCallingUid()
        if (caller == android.os.Process.myUid() || !AppKind.signatureMatches(context, caller)) return null
        val container = (context.applicationContext as? TeleStoreApplication)?.container ?: return null
        return when (method) {
            SiblingSessions.GET_SESSION -> container.session.state.value?.let {
                Bundle().apply {
                    putString(SiblingSessions.KEY_SERVER, it.server)
                    putString(SiblingSessions.KEY_USER, it.username)
                    putString(SiblingSessions.KEY_TOKEN, it.token)
                }
            }
            SiblingSessions.SIGNED_OUT -> {
                // Same token: signed out there means signed out here (the main thread owns the session)
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    if (container.session.state.value != null) container.session.signedOut(byUser = true, tellOthers = false)
                }
                Bundle()
            }
            SiblingSessions.TOKEN_ENDED -> {
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    if (arg != null && container.session.state.value?.token == arg) container.session.signedOut(byUser = false, tellOthers = false)
                }
                Bundle()
            }
            SiblingSessions.GET_BACKUP -> if (AppKind.current == AppKind.FILES && container.backup.everSetUp) {
                Bundle().apply { putString(SiblingSessions.KEY_SETTINGS, container.backup.settingsJson()) }
            } else null
            else -> null
        }
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
}
