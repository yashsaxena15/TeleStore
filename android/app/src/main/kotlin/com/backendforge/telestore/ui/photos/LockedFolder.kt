package com.backendforge.telestore.ui.photos

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.backendforge.telestore.core.ApiException
import com.backendforge.telestore.data.AppContainer
import com.backendforge.telestore.data.PhotoSource
import com.backendforge.telestore.ui.components.PrivateWhile
import com.backendforge.telestore.ui.vault.PinPad
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * Photos' Locked folder, as in Google Photos: photos moved here leave Photos, Files and search,
 * and show only here after its own 4-digit PIN (not the vault's). The server locks it again after
 * a few idle minutes; Lock does it at once.
 */
enum class LockedStep { LOADING, SET_UP, CONFIRM, LOCKED, FORGOT_CODE, FORGOT_PIN, OPEN }

class LockedViewModel(private val container: AppContainer) : ViewModel() {
    data class State(
        val step: LockedStep = LockedStep.LOADING,
        val error: String? = null,
        val busy: Boolean = false,
        val canReset: Boolean = false,
        val maskedEmail: String? = null,
        val code: String = "",
        /** How many times it has been opened: each opening loads its photos afresh. */
        val opened: Int = 0,
    )

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()
    private var firstPin: String? = null

    init {
        check()
    }

    /** Where to start: set up a PIN, enter it, or straight in while it's still unlocked. */
    fun check() = work {
        val status = container.api().lockedStatus()
        val step = when {
            !status.isSetup -> LockedStep.SET_UP
            status.isUnlocked -> LockedStep.OPEN
            else -> LockedStep.LOCKED
        }
        _state.update { it.copy(step = step, canReset = status.canReset, opened = it.opened + if (step == LockedStep.OPEN) 1 else 0) }
    }

    fun pinEntered(pin: String) {
        when (_state.value.step) {
            LockedStep.SET_UP -> {
                firstPin = pin
                _state.update { it.copy(step = LockedStep.CONFIRM, error = null) }
            }
            LockedStep.CONFIRM -> if (pin != firstPin) {
                firstPin = null
                _state.update { it.copy(step = LockedStep.SET_UP, error = "The PINs didn't match. Choose one again.") }
            } else work {
                container.api().lockedSetUp(pin)
                open()
            }
            LockedStep.LOCKED -> work {
                container.api().lockedUnlock(pin)
                open()
            }
            LockedStep.FORGOT_PIN -> work {
                container.api().lockedResetPin(_state.value.code, pin)
                open()
            }
            else -> Unit
        }
    }

    private fun open() = _state.update { it.copy(step = LockedStep.OPEN, code = "", opened = it.opened + 1) }

    fun forgotPin() = work {
        val sent = container.api().lockedForgotCode()
        _state.update { it.copy(step = LockedStep.FORGOT_CODE, maskedEmail = sent.maskedEmail, code = "") }
    }

    fun codeChanged(code: String) = _state.update { it.copy(code = code.filter(Char::isDigit).take(6), error = null) }
    fun codeEntered() = _state.update { it.copy(step = LockedStep.FORGOT_PIN, error = null) }
    fun cancelForgot() = _state.update { it.copy(step = LockedStep.LOCKED, error = null, code = "") }

    fun lock() = work {
        container.api().lockedLock()
        _state.update { it.copy(step = LockedStep.LOCKED) }
    }

    private fun work(block: suspend CoroutineScope.() -> Unit) = viewModelScope.launch {
        _state.update { it.copy(busy = true, error = null) }
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            _state.update { it.copy(error = (e as? ApiException)?.message ?: "That didn't work. Try again.") }
        } finally {
            _state.update { it.copy(busy = false) }
        }
    }
}

/** The Locked folder: its PIN first, then its photos. No screenshots while it's open. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LockedFolderScreen(
    vm: LockedViewModel,
    container: AppContainer,
    onBack: () -> Unit,
    onOpenPhotos: (List<PhotoSource>, Int) -> Unit,
) = PhotosTheme {
    val state by vm.state.collectAsStateWithLifecycle()
    PrivateWhile(true)
    if (state.step == LockedStep.OPEN) {
        val photos = androidx.lifecycle.viewmodel.compose.viewModel(key = "photos-locked-open-${state.opened}") {
            PhotoCollectionViewModel(container, com.backendforge.telestore.core.PhotoCollection.LOCKED, null)
        }
        PhotoCollectionScreen(
            vm = photos, container = container, title = "Locked folder", onBack = onBack, onOpenPhotos = onOpenPhotos,
            topActions = {
                IconButton(onClick = vm::lock) { Icon(Icons.Outlined.Lock, contentDescription = "Lock") }
            },
        )
        return@PhotosTheme
    }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Locked folder") },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
            )
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            LockedPinSteps(state, vm)
        }
    }
}

@Composable
private fun LockedPinSteps(state: LockedViewModel.State, vm: LockedViewModel) {
    when (state.step) {
        LockedStep.LOADING -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            if (state.error != null) Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(state.error, color = MaterialTheme.colorScheme.error)
                TextButton(onClick = { vm.check() }) { Text("Try again") }
            } else CircularProgressIndicator()
        }
        LockedStep.SET_UP -> PinPad("Choose a PIN for your Locked folder", state.error, state.busy, onPin = vm::pinEntered, extra = {
            Text(
                "Photos you move here are hidden from Photos, Files and search. This PIN is only for the Locked folder, not your vault.",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center, modifier = Modifier.padding(horizontal = 16.dp),
            )
        })
        LockedStep.CONFIRM -> PinPad("Enter the PIN again", state.error, state.busy, onPin = vm::pinEntered)
        LockedStep.LOCKED -> PinPad("Enter your Locked folder PIN", state.error, state.busy, onPin = vm::pinEntered, extra = {
            if (state.canReset) TextButton(onClick = { vm.forgotPin() }, enabled = !state.busy) { Text("Forgot PIN?") }
        })
        LockedStep.FORGOT_CODE -> Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Reset your PIN", style = MaterialTheme.typography.headlineSmall)
            Text(
                "We sent a 6-digit code to ${state.maskedEmail ?: "your vault's recovery email"}.",
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedTextField(
                value = state.code, onValueChange = vm::codeChanged, label = { Text("Code") }, singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword), modifier = Modifier.fillMaxWidth(),
            )
            state.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            Button(onClick = vm::codeEntered, enabled = state.code.length == 6 && !state.busy, modifier = Modifier.fillMaxWidth()) { Text("Continue") }
            TextButton(onClick = vm::cancelForgot) { Text("Cancel") }
        }
        LockedStep.FORGOT_PIN -> PinPad("Choose a new PIN", state.error, state.busy, onPin = vm::pinEntered)
        LockedStep.OPEN -> Unit
    }
}

/**
 * "Move to Locked folder": runs the move straight away when the Locked folder has a PIN, else
 * asks for one first (Google Photos sets it up the first time too). Show [LockGuardDialog] with it.
 */
class LockGuard internal constructor(private val container: AppContainer, private val scope: CoroutineScope, private val onError: (String) -> Unit) {
    internal var pending by mutableStateOf<(() -> Unit)?>(null)

    fun run(move: () -> Unit) {
        scope.launch {
            try {
                if (container.api().lockedStatus().isSetup) move() else pending = move
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                onError((e as? ApiException)?.message ?: "Couldn't reach TeleStore. Try again.")
            }
        }
    }
}

@Composable
fun rememberLockGuard(container: AppContainer, onError: (String) -> Unit): LockGuard {
    val scope = rememberCoroutineScope()
    return remember(container) { LockGuard(container, scope, onError) }
}

/** The PIN set-up, full screen, when a first move needs one; the move follows once it's set. */
@Composable
fun LockGuardDialog(guard: LockGuard, container: AppContainer) {
    val move = guard.pending ?: return
    val vm = remember { LockedViewModel(container) }
    val state by vm.state.collectAsStateWithLifecycle()
    if (state.step == LockedStep.OPEN || state.step == LockedStep.LOCKED) {
        // Set up (or, if another device just did, it's there already): carry on with the move
        androidx.compose.runtime.LaunchedEffect(Unit) {
            guard.pending = null
            move()
        }
        return
    }
    Dialog(onDismissRequest = { guard.pending = null }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Column {
                Box(Modifier.padding(4.dp)) {
                    IconButton(onClick = { guard.pending = null }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Cancel") }
                }
                LockedPinSteps(state, vm)
            }
        }
    }
}
