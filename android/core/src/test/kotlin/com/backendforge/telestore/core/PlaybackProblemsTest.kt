package com.backendforge.telestore.core

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PlaybackProblemsTest {
    private fun say(code: String, detail: String? = null, online: Boolean = true, retrying: Boolean = false) =
        PlaybackProblems.message("video", code, detail, online, retrying)

    @Test
    fun `Telegram's own reason is shown, not the player's code`() {
        assertEquals(
            "Couldn't play this video: Telegram isn't sending this file right now. Press play to try again.",
            say("ERROR_CODE_IO_UNSPECIFIED", "Telegram isn't sending this file right now."),
        )
        assertEquals(
            "Couldn't play this video: Waiting for Telegram to connect. Trying again…",
            say("ERROR_CODE_IO_UNSPECIFIED", "Waiting for Telegram to connect…", retrying = true),
        )
    }

    @Test
    fun `without a reason the code stays, so it can be reported`() {
        assertTrue("ERROR_CODE_IO_UNSPECIFIED" in say("ERROR_CODE_IO_UNSPECIFIED", null))
        assertTrue("ERROR_CODE_IO_BAD_HTTP_STATUS" in say("ERROR_CODE_IO_BAD_HTTP_STATUS", "Response code: 500"))
    }

    @Test
    fun `offline says so`() = assertEquals("You're offline. The video goes on when the internet is back.", say("ERROR_CODE_IO_UNSPECIFIED", "x", online = false))

    @Test
    fun `tries again a few times, and only for reading problems`() {
        assertEquals(listOf(3_000L, 10_000L, 30_000L, null), (0..3).map(PlaybackProblems::waitBefore))
        assertNull(PlaybackProblems.waitBefore(99))
        assertTrue(PlaybackProblems.isReading(2000))
        assertFalse(PlaybackProblems.isReading(4001))
    }
}
