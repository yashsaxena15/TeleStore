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
    fun `an album lists its photos in the library, a phone folder those backed up from it`() {
        val lib = PhotoLibrary.FOLDER
        assertEquals("/Home/TeleStore Photos", lib)
        assertEquals(PhotoListing("all", lib, true, album = "a1"), PhotoCollection.ALBUM.request(PhotoLibrary.albumRef("a1")))
        assertEquals(PhotoListing("all", lib, true, deviceFolder = "WhatsApp Images"), PhotoCollection.ALBUM.request(PhotoLibrary.phoneFolderRef("WhatsApp Images")))
        assertEquals(null, PhotoLibrary.albumId(PhotoLibrary.phoneFolderRef("Camera")))
        assertEquals(null, PhotoLibrary.phoneFolder("album:"))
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
    fun `albums are made, filled and emptied by id, and nothing moves`() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"albums":[{"id":"a1","name":"Goa","count":3,"cover":{"id":"x","file_name":"x.jpg"}}],"folders":[{"name":"Camera","count":600}]}"""))
        val all = api.photoAlbums()
        assertEquals("Goa" to 3, all.albums.single().name to all.albums.single().count)
        assertEquals("x", all.albums.single().cover?.id)
        assertEquals("Camera" to 600, all.folders.single().name to all.folders.single().count)
        assertEquals("/photos/albums", server.takeRequest().path)

        server.enqueue(MockResponse().setBody("""{"id":"a2","name":"Trip","count":1}"""))
        assertEquals("a2", api.createAlbum(" Trip ", listOf(a)).id)
        assertEquals("""{"name":"Trip","file_ids":["a"]}""", server.takeRequest().body.readUtf8())

        server.enqueue(MockResponse().setBody("""{"added":1}"""))
        assertEquals(1, api.addToAlbum("a2", listOf(a, b)))
        val add = server.takeRequest()
        assertEquals("POST" to "/photos/albums/a2/add", add.method to add.path)
        assertEquals("""{"file_ids":["a","b"]}""", add.body.readUtf8())

        server.enqueue(MockResponse().setBody("""{"removed":1}"""))
        assertEquals(1, api.removeFromAlbum("a2", listOf(a)))
        assertEquals("/photos/albums/a2/remove", server.takeRequest().path)

        server.enqueue(MockResponse().setBody("""{"id":"a2","name":"Goa 2"}"""))
        api.renameAlbum("a2", "Goa 2")
        val rename = server.takeRequest()
        assertEquals("PATCH" to """{"name":"Goa 2"}""", rename.method to rename.body.readUtf8())

        server.enqueue(MockResponse().setBody("""{"deleted":true}"""))
        api.deleteAlbum("a2")
        assertEquals("DELETE" to "/photos/albums/a2", server.takeRequest().let { it.method to it.path })
    }

    @Test
    fun `the backup asks the library what it has, a batch at a time`() = runBlocking {
        val items = (1..LIBRARY_CHECK_BATCH + 2).map { "IMG_$it.jpg" to 100L }
        server.enqueue(MockResponse().setBody("""{"exists":[true${",false".repeat(LIBRARY_CHECK_BATCH - 1)}]}"""))
        server.enqueue(MockResponse().setBody("""{"exists":[false,true]}"""))
        assertEquals(setOf("IMG_1.jpg" to 100L, "IMG_${LIBRARY_CHECK_BATCH + 2}.jpg" to 100L), api.inLibraryAll(items))
        val first = server.takeRequest()
        assertEquals("/photos/library/exists", first.path)
        assertTrue(first.body.readUtf8().startsWith("""{"items":[{"name":"IMG_1.jpg","size":100}"""))
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `an album or a phone folder's photos are asked for by id or name`() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"files":[]}"""))
        api.listFiles(path = "all", mediaOnly = true, under = PhotoLibrary.FOLDER, album = "a1", deviceFolder = "Camera")
        val url = server.takeRequest().requestUrl!!
        assertEquals("a1" to "Camera", url.queryParameter("album") to url.queryParameter("device_folder"))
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

    @Test
    fun `videos and recently added are the timeline's, recently added in the order things were added`() {
        assertEquals(PhotoListing("photos/videos", PhotoLibrary.FOLDER, false), PhotoCollection.VIDEOS.request(PhotoLibrary.FOLDER))
        val recent = PhotoCollection.RECENT.request(PhotoLibrary.FOLDER)
        assertEquals("photos/recent" to SortBy.ADDED, recent.path to recent.sort)
        assertFalse(PhotoCollection.RECENT.byDay)
        assertTrue(PhotoCollection.VIDEOS.byDay)
        assertEquals("photos/locked", PhotoCollection.LOCKED.request(null).path)
    }

    @Test
    fun `the locked folder only offers moving out, and photos elsewhere can be locked`() {
        assertEquals(listOf(PhotoAction.UNLOCK), PhotoCollection.LOCKED.actions)
        assertTrue(PhotoAction.LOCK in PhotoCollection.ALBUM.actions && PhotoAction.LOCK in PhotoCollection.FAVORITES.actions)
        assertFalse(PhotoAction.LOCK in PhotoCollection.TRASH.actions)
        assertTrue(PhotoCollection.ALBUM.leaves(PhotoAction.LOCK))
        assertTrue(PhotoCollection.LOCKED.leaves(PhotoAction.UNLOCK))
    }

    @Test
    fun `locking and its pin go to the locked folder's own routes`() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"changed": 2}"""))
        assertEquals(2, api.photos(PhotoAction.LOCK, listOf(a, b)))
        val move = server.takeRequest()
        assertEquals("/photos/locked/move", move.path)
        assertEquals("""{"file_ids":["a","b"],"locked":true}""", move.body.readUtf8())

        server.enqueue(MockResponse().setBody("""{"is_setup":true,"is_unlocked":false,"remaining_seconds":0,"can_reset":true}"""))
        val status = api.lockedStatus()
        assertTrue(status.isSetup && status.canReset && !status.isUnlocked)

        server.enqueue(MockResponse().setBody("""{"success":true}"""))
        api.lockedUnlock("1234")
        val unlock = server.takeRequest().let { server.takeRequest() }
        assertEquals("/photos/locked/unlock" to """{"pin":"1234"}""", unlock.path to unlock.body.readUtf8())
    }

    @Test
    fun `a locked photo says so`() {
        val item = Json { ignoreUnknownKeys = true }.decodeFromString<FileItem>("""{"id":"x","file_name":"x.jpg","photo_locked":true}""")
        assertTrue(item.photoLocked)
    }
}
