package com.backendforge.telestore.core

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/** A long folder path on a phone folds its middle into "…" (like Google Drive), and a folder has a web link. */
class PathBarTest {
    @Test
    fun `a long path keeps the first folder and the last two`() {
        // Files › My Drive › Games › Grand Theft Auto 6 › Grand Theft Auto VI: My Drive and Games fold
        assertEquals(1..2, FolderPaths.hiddenCrumbs(5))
        assertEquals(1..5, FolderPaths.hiddenCrumbs(8))
    }

    @Test
    fun `a short path shows every folder`() {
        assertTrue(FolderPaths.hiddenCrumbs(4).isEmpty())
        assertTrue(FolderPaths.hiddenCrumbs(1).isEmpty())
    }

    @Test
    fun `a folder's link is its address on the website`() {
        val server = "https://telegram.example.com/".toHttpUrl()
        assertEquals("https://telegram.example.com/My%20Drive/Games/GTA%20VI%20%5BFitGirl%5D", FolderPaths.webLink(server, "/Home/My Drive/Games/GTA VI [FitGirl]"))
        assertEquals("https://telegram.example.com/", FolderPaths.webLink(server, "/Home"))
    }
}
