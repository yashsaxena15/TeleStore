package com.backendforge.telestore.core

/**
 * The places Photos shows as a photo grid, as in Google Photos: an album, Favourites, Archive,
 * Trash, Videos, Recently added and the Locked folder. Favourites and Trash are Photos' own,
 * separate from Files' Starred and Trash; the Locked folder is separate from Files' vault.
 */
enum class PhotoCollection(val title: String, private val listPath: String?) {
    ALBUM("Album", null),
    FAVORITES("Favourites", "photos/favorites"),
    ARCHIVE("Archive", "archive"),
    TRASH("Trash", "photos/trash"),
    VIDEOS("Videos", "photos/videos"),
    RECENT("Recently added", "photos/recent"),
    LOCKED("Locked folder", "photos/locked");

    /**
     * What to ask the server for: an album's photos ([path] is PhotoLibrary.albumRef or
     * phoneFolderRef); Videos and Recently added are the timeline's ([path] is the library folder).
     */
    fun request(path: String?): PhotoListing = when (this) {
        ALBUM -> PhotoListing(
            path = "all", under = PhotoLibrary.FOLDER, mediaOnly = true,
            album = PhotoLibrary.albumId(path), deviceFolder = PhotoLibrary.phoneFolder(path),
        )
        VIDEOS -> PhotoListing(path = listPath!!, under = path, mediaOnly = false)
        RECENT -> PhotoListing(path = listPath!!, under = path, mediaOnly = false, sort = SortBy.ADDED)
        else -> PhotoListing(path = listPath!!, under = null, mediaOnly = false)
    }

    /** Recently added is in the order things were added, so it has no "Sat, Oct 10" headings. */
    val byDay: Boolean get() = this != RECENT

    /** What a selection here can do. */
    val actions: List<PhotoAction>
        get() = when (this) {
            TRASH -> listOf(PhotoAction.RESTORE, PhotoAction.DELETE_FOREVER)
            LOCKED -> listOf(PhotoAction.UNLOCK)
            ARCHIVE -> listOf(PhotoAction.FAVORITE, PhotoAction.UNARCHIVE, PhotoAction.TRASH, PhotoAction.LOCK)
            FAVORITES -> listOf(PhotoAction.UNFAVORITE, PhotoAction.ARCHIVE, PhotoAction.TRASH, PhotoAction.LOCK)
            ALBUM, VIDEOS, RECENT -> listOf(PhotoAction.FAVORITE, PhotoAction.ARCHIVE, PhotoAction.TRASH, PhotoAction.LOCK)
        }

    /** After [action], the photo no longer belongs in this view. */
    fun leaves(action: PhotoAction): Boolean = when (action) {
        PhotoAction.TRASH, PhotoAction.DELETE_FOREVER, PhotoAction.RESTORE, PhotoAction.LOCK, PhotoAction.UNLOCK -> true
        PhotoAction.UNFAVORITE -> this == FAVORITES
        PhotoAction.ARCHIVE -> this != ARCHIVE
        PhotoAction.UNARCHIVE -> this == ARCHIVE
        PhotoAction.FAVORITE -> false
    }

    companion object {
        fun of(name: String?): PhotoCollection = entries.firstOrNull { it.name.equals(name, ignoreCase = true) } ?: ALBUM

        /** Photos' Trash keeps things this many days, then they leave Photos for good. */
        const val TRASH_DAYS = 30
    }
}

data class PhotoListing(
    val path: String,
    val under: String?,
    val mediaOnly: Boolean,
    val sort: SortBy = SortBy.TAKEN,
    val album: String? = null,
    val deviceFolder: String? = null,
)

enum class PhotoAction(val label: String, val done: String) {
    FAVORITE("Favourite", "Added to Favourites"),
    UNFAVORITE("Remove from Favourites", "Removed from Favourites"),
    ARCHIVE("Archive", "Archived"),
    UNARCHIVE("Unarchive", "Back in Photos"),
    TRASH("Move to Trash", "Moved to Trash"),
    RESTORE("Restore", "Restored"),
    DELETE_FOREVER("Delete forever", "Deleted from Photos"),
    LOCK("Lock", "Moved to Locked folder"),
    UNLOCK("Move out", "Moved out of Locked folder"),
}

/** Does [action] to [items] in Photos (one request for the whole selection); how many changed. */
suspend fun TeleStoreApi.photos(action: PhotoAction, items: List<FileItem>): Int = when (action) {
    PhotoAction.FAVORITE -> photosBatch(items, favorite = true)
    PhotoAction.UNFAVORITE -> photosBatch(items, favorite = false)
    PhotoAction.ARCHIVE -> photosBatch(items, archived = true)
    PhotoAction.UNARCHIVE -> photosBatch(items, archived = false)
    PhotoAction.TRASH -> photosBatch(items, trashed = true)
    PhotoAction.RESTORE -> photosBatch(items, trashed = false)
    PhotoAction.DELETE_FOREVER -> photosBatch(items, removed = true)
    PhotoAction.LOCK -> lockedMove(items, locked = true)
    PhotoAction.UNLOCK -> lockedMove(items, locked = false)
}
