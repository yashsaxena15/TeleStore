package com.backendforge.telestore.data

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import com.backendforge.telestore.BuildConfig

/**
 * The three TeleStore apps, built from the same code (see the product flavors in app/build.gradle.kts):
 * TeleStore for your files, TeleStore - Photos and TeleStore - Music. Each installs, signs in to
 * Telegram and updates on its own; the TeleStore sign-in is shared between them (see SiblingSessions).
 */
enum class AppKind(val title: String, val packageName: String, val apkPrefix: String) {
    FILES("TeleStore", "com.backendforge.telestore", "TeleStore-"),
    PHOTOS("TeleStore - Photos", "com.backendforge.telestore.photos", "TeleStore-Photos-"),
    MUSIC("TeleStore - Music", "com.backendforge.telestore.music", "TeleStore-Music-");

    /** The other two apps. */
    val others: List<AppKind> get() = entries.filter { it != this }

    fun isInstalled(context: Context): Boolean = runCatching {
        context.packageManager.getPackageInfo(packageName, 0)
        true
    }.getOrDefault(false)

    /**
     * Opens this app ([action]: what to show there, e.g. "backup"). Not installed: the download page.
     * False when neither could be opened.
     */
    fun open(context: Context, action: String? = null): Boolean {
        val launch = context.packageManager.getLaunchIntentForPackage(packageName)
        val intent = launch?.apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            action?.let { putExtra(EXTRA_OPEN, it) }
        } ?: Intent(Intent.ACTION_VIEW, Uri.parse(DOWNLOAD_PAGE)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return runCatching { context.startActivity(intent) }.isSuccess
    }

    companion object {
        /** The app this build is. */
        val current: AppKind = AppKind.valueOf(BuildConfig.APP_KIND)

        /** Where all three APKs are published. */
        const val DOWNLOAD_PAGE = "https://github.com/yashsaxena15/TeleStore/releases/tag/android-latest"

        /** Extra on the launch intent: what another TeleStore app asked to show ("backup", "playlists"…). */
        const val EXTRA_OPEN = "com.backendforge.telestore.OPEN"

        internal fun signatureMatches(context: Context, uid: Int): Boolean =
            context.packageManager.checkSignatures(android.os.Process.myUid(), uid) == PackageManager.SIGNATURE_MATCH
    }
}
