package com.backendforge.telestore.core

/** What to tell someone when a video or song stops, and when to try again by itself. */
object PlaybackProblems {
    /** Waits before each automatic try. After these it only tries again when the network changes. */
    private val WAITS = listOf(3_000L, 10_000L, 30_000L)

    fun waitBefore(tries: Int): Long? = WAITS.getOrNull(tries)

    /** Player error codes (Media3's) of reading the file, as opposed to playing it: these may go away. */
    fun isReading(errorCode: Int): Boolean = errorCode in 2000..2999

    /**
     * [thing] is "video" or "song"; [codeName] and [detail] are the player's error name and the
     * message of what caused it (Telegram's own words for your files); [retrying] when the app is
     * about to try again by itself.
     */
    fun message(thing: String, codeName: String, detail: String?, online: Boolean, retrying: Boolean): String {
        if (!online) return "You're offline. The $thing goes on when the internet is back."
        val why = when {
            codeName == "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED" || codeName == "ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT" ->
                "The connection was lost."
            codeName == "ERROR_CODE_IO_UNSPECIFIED" && !detail.isNullOrBlank() && detail.length < 200 -> detail.trim()
            else -> codeName
        }
        val next = if (retrying) "Trying again…" else "Press play to try again."
        return "Couldn't play this $thing: ${why.trimEnd('.', '…')}. $next"
    }
}
