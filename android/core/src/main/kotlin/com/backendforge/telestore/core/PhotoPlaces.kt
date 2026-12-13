package com.backendforge.telestore.core

import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.util.Locale
import kotlin.math.floor

/**
 * Photos' Places map: GET /photos/places lists the library's photos and videos that have a place
 * (the owner's, the photo's own GPS, or a video's own), newest first. Places not read yet are
 * read in the background on the server; [reading] says how many are left.
 */
@Serializable
data class PhotoPlacesReply(
    val places: List<FileItem> = emptyList(),
    val reading: Int = 0,
)

/** A photo on the map: the item and where it was taken. */
data class PlacedPhoto(val item: FileItem, val lat: Double, val lon: Double, val takenAtMillis: Long?)

/** What the map shows: west/east may cross the date line (west > east). */
data class MapBounds(val west: Double, val south: Double, val east: Double, val north: Double)

/** The busiest spot: its middle, how many photos are there, and the newest of them. */
data class BusySpot(val lat: Double, val lon: Double, val count: Int, val newest: PlacedPhoto)

object PhotoPlaces {
    /** The server's places as map points, dropping any without a valid position. */
    fun placed(reply: PhotoPlacesReply): List<PlacedPhoto> = reply.places.mapNotNull { item ->
        val lat = item.latitude
        val lon = item.longitude
        if (lat == null || lon == null || lat !in -90.0..90.0 || lon !in -180.0..180.0) null
        else PlacedPhoto(item, lat, lon, PhotoMerge.millisOf(item))
    }

    /** The photos inside [bounds], order kept; across the date line too. */
    fun inView(photos: List<PlacedPhoto>, bounds: MapBounds?): List<PlacedPhoto> {
        if (bounds == null) return photos
        val latIn = { lat: Double -> lat >= bounds.south && lat <= bounds.north }
        if (bounds.east - bounds.west >= 360) return photos.filter { latIn(it.lat) }
        val w = wrap(bounds.west)
        val e = wrap(bounds.east)
        val lonIn = if (w <= e) { lon: Double -> lon >= w && lon <= e } else { lon: Double -> lon >= w || lon <= e }
        return photos.filter { latIn(it.lat) && lonIn(it.lon) }
    }

    private fun wrap(lon: Double): Double = ((lon + 540) % 360) - 180

    /** "921 photos", "1 photo" (videos count as photos, as in Google Photos' map). */
    fun countLabel(n: Int): String = "%,d photo%s".format(Locale.US, n, if (n == 1) "" else "s")

    /** "November 22, 2026". */
    fun longDate(millis: Long?, zone: ZoneId = ZoneId.systemDefault()): String =
        millis?.let { LONG.format(Instant.ofEpochMilli(it).atZone(zone)) }.orEmpty()

    /** The dates the photos span: "November 22, 2026", "November 2026", "July – December, 2026" or "December 2021 – November 2026". */
    fun rangeLabel(photos: List<PlacedPhoto>, zone: ZoneId = ZoneId.systemDefault()): String {
        val days = photos.mapNotNull { p -> p.takenAtMillis?.let { Instant.ofEpochMilli(it).atZone(zone).toLocalDate() } }
        val first = days.minOrNull() ?: return ""
        val last = days.maxOrNull()!!
        return when {
            first == last -> LONG.format(first)
            first.year == last.year && first.month == last.month -> MONTH_YEAR.format(first)
            first.year == last.year -> "${month(first)} – ${month(last)}, ${first.year}"
            else -> "${MONTH_YEAR.format(first)} – ${MONTH_YEAR.format(last)}"
        }
    }

    private fun month(d: LocalDate) = d.month.getDisplayName(TextStyle.FULL, Locale.US)

    /** The busiest spot, in cells of [cell] degrees, with its newest photo (photos come newest first); null with none. */
    fun busiest(photos: List<PlacedPhoto>, cell: Double = 0.05): BusySpot? {
        class Cell(var count: Int = 0, var lat: Double = 0.0, var lon: Double = 0.0, var newest: PlacedPhoto? = null)
        val cells = LinkedHashMap<Pair<Long, Long>, Cell>()
        for (p in photos) {
            val c = cells.getOrPut(floor(p.lat / cell).toLong() to floor(p.lon / cell).toLong()) { Cell() }
            c.count++
            c.lat += p.lat
            c.lon += p.lon
            if (c.newest == null) c.newest = p
        }
        val best = cells.values.maxByOrNull { it.count } ?: return null
        return BusySpot(best.lat / best.count, best.lon / best.count, best.count, best.newest!!)
    }

    /** Days, newest first as the photos come: (the day, its photos). Undated photos come last. */
    fun byDay(photos: List<PlacedPhoto>, zone: ZoneId = ZoneId.systemDefault()): List<Pair<LocalDate?, List<PlacedPhoto>>> =
        photos.groupBy { p -> p.takenAtMillis?.let { Instant.ofEpochMilli(it).atZone(zone).toLocalDate() } }
            .entries.sortedWith(compareByDescending(nullsFirst()) { it.key })
            .map { it.key to it.value }

    private val LONG = DateTimeFormatter.ofPattern("MMMM d, yyyy", Locale.US)
    private val MONTH_YEAR = DateTimeFormatter.ofPattern("MMMM yyyy", Locale.US)
}
