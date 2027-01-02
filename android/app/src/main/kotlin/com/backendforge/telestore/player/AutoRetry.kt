package com.backendforge.telestore.player

import com.backendforge.telestore.core.PlaybackProblems
import com.backendforge.telestore.data.NetworkWatch
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Starts a video or song again after reading it failed: a few times after a short wait, and as soon
 * as the phone is on another network. [again] runs on the main thread.
 */
class AutoRetry(private val scope: CoroutineScope, private val network: StateFlow<NetworkWatch.Now>, private val again: () -> Unit) {
    private var tries = 0
    private var job: Job? = null

    val online: Boolean get() = network.value.online

    /** Reading failed: plans the next try. True when it comes by itself soon (not only after a network change). */
    fun failed(): Boolean {
        job?.cancel()
        val before = network.value
        val wait = if (before.online) PlaybackProblems.waitBefore(tries++) else null
        job = scope.launch {
            suspend fun change() = network.first { it.online && it != before }
            if (wait == null) change() else withTimeoutOrNull(wait) { change() }
            again()
        }
        return wait != null
    }

    /** It plays: the next problem gets all its tries again. */
    fun worked() {
        tries = 0
        job?.cancel()
    }

    /** Another file, or the person paused, stopped or pressed play: nothing starts by itself. */
    fun cancel() = worked()
}
