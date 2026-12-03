package com.backendforge.telestore

import android.app.Application
import coil3.ImageLoader
import coil3.PlatformContext
import coil3.SingletonImageLoader
import com.backendforge.telestore.backup.BackupWorker
import com.backendforge.telestore.data.CrashReporter
import com.backendforge.telestore.transfers.TransferNotifications
import com.backendforge.telestore.data.AppContainer
import com.backendforge.telestore.data.AppKind

class TeleStoreApplication : Application(), SingletonImageLoader.Factory {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        CrashReporter.install(this)
        container = AppContainer(this)
        TransferNotifications.createChannel(this)
        com.backendforge.telestore.notify.PhoneNotifications.createChannels(this)
        // A vault file left from the last run (the app was closed while it was open)
        container.files.forgetVault()
        when (AppKind.current) {
            AppKind.FILES -> {
                // Server notifications, offline folders and the low-space warning, every 15 minutes
                // (only here: three apps doing it would show every notification three times)
                com.backendforge.telestore.notify.CheckWorker.schedule(this)
                // Photo backup lives in TeleStore - Photos now: stop it here (Photos takes its settings over)
                val backup = container.backup.settings.value
                if (backup.enabled) {
                    BackupWorker.schedule(this, backup.copy(enabled = false))
                    // Said once, in the app: "Backup now lives in TeleStore - Photos"
                    if (container.settings.backupMoveNotice == 0) container.settings.backupMoveNotice = 1
                }
            }
            AppKind.PHOTOS -> {
                // Keep the photo backup scheduled (after an update or a restart)
                container.backup.settings.value.takeIf { it.enabled }?.let { BackupWorker.schedule(this, it) }
                // First start: carry on the backup that was set up in TeleStore (same albums, same folder)
                if (!container.backup.everSetUp) Thread {
                    val handed = com.backendforge.telestore.data.SiblingSessions.backupSettingsFromFiles(this) ?: return@Thread
                    if (container.backup.adopt(handed)) {
                        container.backup.settings.value.takeIf { it.enabled }?.let { BackupWorker.schedule(this, it) }
                    }
                }.start()
            }
            AppKind.MUSIC -> Unit
        }
        SingletonImageLoader.setSafe { container.imageLoader }
    }

    override fun newImageLoader(context: PlatformContext): ImageLoader = container.imageLoader
}
