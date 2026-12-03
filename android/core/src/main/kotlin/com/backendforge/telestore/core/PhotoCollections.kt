package com.backendforge.telestore.core

/**
 * The places Photos shows as a photo grid, as in Google Photos: an album, Favourites, Archive and
 * Trash. Favourites and Trash are Photos' own, separate from Files' Starred and Trash.
 */
enum class PhotoCollection(val title: String, private val listPath: String?) {
    ALBUM("Album", null),
    FAVORITES("Favourites", "photos/favorites"),
    ARCHIVE("Archive", "archive"),
    TRASH("Trash", "photos/trash");

    /** What to ask the server for: an album is every photo and video in its folder. */
    fun request(albumPath: String?): PhotoListing = when (this) {
        ALBUM -> PhotoListing(path = "all", under = albumPath, mediaOnly = true)
        else -> PhotoListing(path = listPath!!, under = null, mediaOnly = false)
    }

    /** What a selection here can do. */
    val actions: List<PhotoAction>
        get() = when (this) {
            TRASH -> listOf(PhotoAction.RESTORE, PhotoAction.DELETE_FOREVER)
            ARCHIVE -> listOf(PhotoAction.FAVORITE, PhotoAction.UNARCHIVE, PhotoAction.TRASH)
            FAVORITES -> listOf(PhotoAction.UNFAVORITE, PhotoAction.ARCHIVE, PhotoAction.TRASH)
            ALBUM -> listOf(PhotoAction.FAVORITE, PhotoAction.ARCHIVE, PhotoAction.TRASH)
        }

    /** After [action], the photo no longer belongs in this view. */
    fun leaves(action: PhotoAction): Boolean = when (action) {
        PhotoAction.TRASH, PhotoAction.DELETE_FOREVER, PhotoAction.RESTORE -> true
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

data class PhotoListing(val path: String, val under: String?, val mediaOnly: Boolean)

enum class PhotoAction(val label: String, val done: String) {
    FAVORITE("Favourite", "Added to Favourites"),
    UNFAVORITE("Remove from Favourites", "Removed from Favourites"),
    ARCHIVE("Archive", "Archived"),
    UNARCHIVE("Unarchive", "Back in Photos"),
    TRASH("Move to Trash", "Moved to Trash"),
    RESTORE("Restore", "Restored"),
    DELETE_FOREVER("Delete forever", "Deleted from Photos"),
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
}
