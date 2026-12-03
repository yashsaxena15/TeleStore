package com.backendforge.telestore

import com.backendforge.telestore.widget.QuickWidget
import com.backendforge.telestore.security.LockScreen
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.Box
import android.app.PictureInPictureParams
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Rational
import android.graphics.Color
import androidx.fragment.app.FragmentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import com.backendforge.telestore.data.ThemeMode
import com.backendforge.telestore.data.AppKind
import com.backendforge.telestore.data.SiblingSessions
import androidx.core.content.IntentCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import com.backendforge.telestore.core.LinkKind
import com.backendforge.telestore.core.NotificationTarget
import com.backendforge.telestore.notify.PhoneNotifications
import kotlinx.coroutines.launch
import com.backendforge.telestore.transfers.describe
import com.backendforge.telestore.ui.MainScreen
import com.backendforge.telestore.ui.signin.SignInScreen
import com.backendforge.telestore.ui.theme.TeleStoreTheme
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** A FragmentActivity (still a ComponentActivity) because the fingerprint prompt needs one. */
class MainActivity : FragmentActivity() {
    private val _inPictureInPicture = MutableStateFlow(false)
    /** True while the video plays in the small floating window. */
    val inPictureInPicture: StateFlow<Boolean> = _inPictureInPicture.asStateFlow()

    /**
     * Set by the video screen: the video's shape while it plays, null otherwise. Leaving the app
     * then moves the video into picture-in-picture instead of pausing it.
     */
    var pictureInPictureRatio: (() -> Rational?)? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        addOnPictureInPictureModeChangedListener { _inPictureInPicture.value = it.isInPictureInPictureMode }
        val container = (application as TeleStoreApplication).container
        if (savedInstanceState == null) receiveShared(intent)
        setContent {
            val theme by container.settings.theme.collectAsStateWithLifecycle()
            val systemDark = isSystemInDarkTheme()
            val dark = when (theme) { ThemeMode.DARK -> true; ThemeMode.LIGHT -> false; ThemeMode.SYSTEM -> systemDark }
            // Status and navigation bar icons follow the app's theme, not only the phone's
            LaunchedEffect(dark) {
                val bars = if (dark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
                enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
            }
            TeleStoreTheme(dark = dark) {
                val session by container.session.state.collectAsStateWithLifecycle()
                val current = session
                if (current == null) {
                    SignInScreen(container)
                } else {
                    val locked by container.appLock.locked.collectAsStateWithLifecycle()
                    Box(Modifier.fillMaxSize()) {
                        // Telegram is required: the setup steps until it's signed in on this phone
                        com.backendforge.telestore.ui.settings.TelegramGate(container) { MainScreen(container, current) }
                        // Covers the app (and takes every touch) until unlocked
                        if (locked) LockScreen(container.appLock, this@MainActivity)
                    }
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        val container = (application as TeleStoreApplication).container
        container.appLock.onShown()
        // Nobody signed in here: take the sign-in of TeleStore, Photos or Music on this phone (one sign-in for all)
        if (container.session.state.value == null) {
            lifecycleScope.launch {
                val found = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { SiblingSessions.find(this@MainActivity) }
                if (found != null && container.session.state.value == null) container.session.signedIn(found)
            }
        }
    }

    override fun onStop() {
        super.onStop()
        // Turning the phone or the floating video window isn't leaving the app
        if (!isChangingConfigurations && !isInPictureInPictureMode) (application as TeleStoreApplication).container.appLock.onHidden()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receiveShared(intent)
    }

    /** Files shared into TeleStore from another app wait for the user to choose a folder. */
    private fun receiveShared(intent: Intent?) {
        // Another TeleStore app asked for a page here ("backup" in Photos, "playlists" in Music)
        intent?.getStringExtra(AppKind.EXTRA_OPEN)?.let { type ->
            (application as TeleStoreApplication).container.pendingTarget.value = NotificationTarget(type)
            intent.removeExtra(AppKind.EXTRA_OPEN)
            return
        }
        // A tapped notification: open where it points, and mark it read on the server
        intent?.getStringExtra(PhoneNotifications.EXTRA_TARGET_TYPE)?.let { type ->
            val container = (application as TeleStoreApplication).container
            container.pendingTarget.value = NotificationTarget(
                type,
                path = intent.getStringExtra(PhoneNotifications.EXTRA_TARGET_PATH),
                shareId = intent.getStringExtra(PhoneNotifications.EXTRA_TARGET_SHARE),
            )
            intent.getStringExtra(PhoneNotifications.EXTRA_SERVER_ID)?.let { id ->
                lifecycleScope.launch { runCatching { container.unreadNotifications.value = container.api().markNotificationsRead(listOf(id)) } }
            }
            intent.removeExtra(PhoneNotifications.EXTRA_TARGET_TYPE)
            return
        }
        // A home-screen widget button: Upload, Add link, Photos or Search
        intent?.action?.takeIf { it.startsWith(QuickWidget.ACTION_PREFIX) }?.let {
            (application as TeleStoreApplication).container.pendingAction.value = it.removePrefix(QuickWidget.ACTION_PREFIX)
            return
        }
        val uris: List<Uri> = when (intent?.action) {
            Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
            Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            else -> emptyList()
        }
        val container = (application as TeleStoreApplication).container
        if (uris.isEmpty()) {
            // Shared text with a link in it (YouTube, Instagram, a browser…): "Add from link"
            val text = intent?.getStringExtra(Intent.EXTRA_TEXT)
            if (intent?.action == Intent.ACTION_SEND && text != null) LinkKind.firstLink(text)?.let { container.pendingLink.value = it }
            return
        }
        container.pendingShare.value = uris.map { describe(this, it) }
    }

    /** Opens picture-in-picture now (the video screen's button). False when nothing plays. */
    fun enterPictureInPicture(): Boolean {
        val ratio = pictureInPictureRatio?.invoke() ?: return false
        return runCatching { enterPictureInPictureMode(params(ratio, autoEnter = false)) }.getOrDefault(false)
    }

    /** Android 12+ moves a playing video into picture-in-picture by itself when the user leaves. */
    fun updatePictureInPicture(ratio: Rational?, playing: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching { setPictureInPictureParams(params(ratio ?: Rational(16, 9), autoEnter = playing && ratio != null)) }
        }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        // Before Android 12 there's no automatic entry, so do it when the user goes Home
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) enterPictureInPicture()
    }

    private fun params(ratio: Rational, autoEnter: Boolean): PictureInPictureParams {
        val builder = PictureInPictureParams.Builder().setAspectRatio(clamp(ratio))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) builder.setAutoEnterEnabled(autoEnter).setSeamlessResizeEnabled(true)
        return builder.build()
    }

    /** Android refuses ratios wider than 2.39:1 or taller than 1:2.39. */
    private fun clamp(ratio: Rational): Rational {
        val value = ratio.toFloat()
        return when {
            value > 2.39f -> Rational(239, 100)
            value < 1 / 2.39f -> Rational(100, 239)
            else -> ratio
        }
    }
}
