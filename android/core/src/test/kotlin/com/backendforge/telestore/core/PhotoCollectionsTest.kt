package com.backendforge.telestore.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

/** Albums, Favourites, Archive and Trash shown as photos, with Photos' own Favourites and Trash. */
class PhotoCollectionsTest {
    private lateinit var server: MockWebServer
    private lateinit var api: TeleStoreApi
    private val a = FileItem(id = "a", name = "a.jpg", type = "photo")
    private val b = FileItem(id = "b", name = "b.mp4", type = "video")

    @BeforeEach
    fun setUp() {
        server = MockWebServer().apply { start() }
        api = TeleStoreApi(server.url("/"), { "t" })
    }

    @AfterEach
    fun tearDown() = server.shutdown()

    @Test
    fun `an album lists every photo in its folder, the others their own place`() {
        assertEquals(PhotoListing("all", "/Home/Phone Backup/Camera", true), PhotoCollection.ALBUM.request("/Home/Phone Backup/Camera"))
        assertEquals("photos/favorites", PhotoCollection.FAVORITES.request(null).path)
        assertEquals("photos/trash", PhotoCollection.TRASH.request(null).path)
        assertEquals("archive", PhotoCollection.ARCHIVE.request(null).path)
    }

    @Test
    fun `trash offers restore and delete forever, and both take the photo out of it`() {
        assertEquals(listOf(PhotoAction.RESTORE, PhotoAction.DELETE_FOREVER), PhotoCollection.TRASH.actions)
        assertTrue(PhotoCollection.TRASH.leaves(PhotoAction.RESTORE))
        assertTrue(PhotoCollection.TRASH.leaves(PhotoAction.DELETE_FOREVER))
    }

    @Test
    fun `a photo leaves a view only when it no longer belongs there`() {
        assertTrue(PhotoCollection.FAVORITES.leaves(PhotoAction.UNFAVORITE))
        assertFalse(PhotoCollection.ALBUM.leaves(PhotoAction.FAVORITE))
        assertTrue(PhotoCollection.ALBUM.leaves(PhotoAction.ARCHIVE))
        assertTrue(PhotoCollection.ARCHIVE.leaves(PhotoAction.UNARCHIVE))
        assertFalse(PhotoCollection.ARCHIVE.leaves(PhotoAction.FAVORITE))
        assertEquals(PhotoCollection.TRASH, PhotoCollection.of("trash"))
        assertEquals(PhotoCollection.ALBUM, PhotoCollection.of("nonsense"))
    }

    @Test
    fun `a selection changes together with one request`() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"changed": 2}"""))
        assertEquals(2, api.photos(PhotoAction.TRASH, listOf(a, b)))
        val request = server.takeRequest()
        assertEquals("POST" to "/files/photos/batch", request.method to request.path)
        assertEquals("""{"file_ids":["a","b"],"trashed":true}""", request.body.readUtf8())

        server.enqueue(MockResponse().setBody("""{"changed": 1}"""))
        api.photos(PhotoAction.DELETE_FOREVER, listOf(a))
        assertEquals("""{"file_ids":["a"],"removed":true}""", server.takeRequest().body.readUtf8())

        server.enqueue(MockResponse().setBody("""{"changed": 1}"""))
        api.photos(PhotoAction.UNFAVORITE, listOf(a))
        assertEquals("""{"file_ids":["a"],"favorite":false}""", server.takeRequest().body.readUtf8())
    }

    @Test
    fun `a photo's own favourite and trash come from the server`() {
        val item = Json { ignoreUnknownKeys = true }.decodeFromString<FileItem>(
            """{"id":"x","file_name":"x.jpg","starred":true,"photo_favorite":false,"photo_trashed":true,"photo_trashed_at":"2026-12-01T10:00:00+00:00"}""",
        )
        assertTrue(item.starred)
        assertFalse(item.photoFavorite)
        assertTrue(item.photoTrashed)
        assertEquals("2026-12-01T10:00:00+00:00", item.photoTrashedAt)
    }

    @Test
    fun `the timeline's star is Photos' own favourite, not Files' star`() {
        val starredInFiles = PhotoEntry(server = a.copy(starred = true), local = null, backedUp = true)
        assertFalse(starredInFiles.starred)
        assertTrue(PhotoEntry(server = a.copy(photoFavorite = true), local = null, backedUp = true).starred)
    }
}
