package com.backendforge.telestore.core

import kotlinx.serialization.Serializable

/**
 * Photos keeps every photo and video in one library folder, as Google Photos does. An album is a
 * list of photos in it: a photo can be in many, and taking it out of one keeps it in Photos. The
 * phone folder a photo was backed up from ("Camera") is kept on it, and shows as an album of its own.
 */
object PhotoLibrary {
    const val FOLDER = "/Home/TeleStore Photos"

    private const val ALBUM = "album:"
    private const val PHONE = "folder:"

    /** How an album travels in a screen's address (it has an id, a name can change). */
    fun albumRef(id: String) = ALBUM + id

    /** How a phone folder travels in a screen's address. */
    fun phoneFolderRef(name: String) = PHONE + name

    /** The album id in [ref], or null. */
    fun albumId(ref: String?): String? = ref?.takeIf { it.startsWith(ALBUM) }?.removePrefix(ALBUM)?.takeIf { it.isNotBlank() }

    /** The phone folder in [ref], or null. */
    fun phoneFolder(ref: String?): String? = ref?.takeIf { it.startsWith(PHONE) }?.removePrefix(PHONE)?.takeIf { it.isNotBlank() }
}

/** One of your albums, as GET /photos/albums lists it. */
@Serializable
data class PhotoAlbum(
    val id: String,
    val name: String,
    val count: Int = 0,
    /** Its newest photo, for the album's picture. */
    val cover: FileItem? = null,
)

/** A phone folder photos were backed up from ("Camera", "WhatsApp Images"): an album that fills itself. */
@Serializable
data class PhoneFolderAlbum(
    val name: String,
    val count: Int = 0,
    val cover: FileItem? = null,
)

@Serializable
data class PhotoAlbums(
    val albums: List<PhotoAlbum> = emptyList(),
    val folders: List<PhoneFolderAlbum> = emptyList(),
)

@Serializable
data class NewAlbum(
    val id: String,
    val name: String,
    val count: Int = 0,
)

/** The backup sends these many names at a time to ask what the library has already. */
const val LIBRARY_CHECK_BATCH = 500

/** Which of [items] (name to size) are in the library already, asked [LIBRARY_CHECK_BATCH] at a time. */
suspend fun TeleStoreApi.inLibraryAll(items: List<Pair<String, Long>>): Set<Pair<String, Long>> {
    val found = mutableSetOf<Pair<String, Long>>()
    items.distinct().chunked(LIBRARY_CHECK_BATCH).forEach { batch ->
        inLibrary(batch).forEachIndexed { i, there -> if (there) found += batch[i] }
    }
    return found
}
