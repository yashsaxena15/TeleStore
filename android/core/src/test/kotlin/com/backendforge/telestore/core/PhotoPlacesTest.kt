package com.backendforge.telestore.core

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset

/** Photos' Places map: the server's list, what's in view, and the sheet's lines. */
class PhotoPlacesTest {
    private val utc: ZoneId = ZoneOffset.UTC

    private fun at(id: String, lat: Double, lon: Double, taken: String? = null) =
        PlacedPhoto(FileItem(id = id, name = "$id.jpg", takenAt = taken), lat, lon, taken?.let { java.time.Instant.parse(it).toEpochMilli() })

    @Test
    fun `the server's places are read, dropping ones without a position`() = runBlocking {
        val server = MockWebServer().apply { start() }
        server.enqueue(MockResponse().setBody(
            """{"places":[{"id":"a","file_name":"a.jpg","file_type":"photo","latitude":23.02,"longitude":72.57,"taken_at":"2026-11-22T10:00:00Z","thumbnail":null,"video_place":{"latitude":1}},
               {"id":"b","file_name":"b.jpg","latitude":null,"longitude":72.5}],"reading":12}""",
        ))
        val reply = TeleStoreApi(server.url("/"), { "t" }).photoPlaces()
        assertEquals("/photos/places", server.takeRequest().path)
        assertEquals(12, reply.reading)
        val placed = PhotoPlaces.placed(reply)
        assertEquals(listOf("a"), placed.map { it.item.id })
        assertEquals(23.02, placed[0].lat)
        assertEquals(java.time.Instant.parse("2026-11-22T10:00:00Z").toEpochMilli(), placed[0].takenAtMillis)
        server.shutdown()
    }

    @Test
    fun `keeps what's in view, across the date line too`() {
        val photos = listOf(at("ahmedabad", 23.0, 72.5), at("fiji", -17.7, 178.0), at("samoa", -13.8, -172.1))
        assertEquals(listOf("ahmedabad"), PhotoPlaces.inView(photos, MapBounds(68.0, 8.0, 97.0, 37.0)).map { it.item.id })
        assertEquals(listOf("fiji", "samoa"), PhotoPlaces.inView(photos, MapBounds(170.0, -30.0, 190.0, 0.0)).map { it.item.id })
        assertEquals(3, PhotoPlaces.inView(photos, MapBounds(-200.0, -90.0, 200.0, 90.0)).size)
        assertEquals(3, PhotoPlaces.inView(photos, null).size)
    }

    @Test
    fun `counts and dates like Google Photos`() {
        assertEquals("921 photos", PhotoPlaces.countLabel(921))
        assertEquals("1,250 photos", PhotoPlaces.countLabel(1250))
        assertEquals("1 photo", PhotoPlaces.countLabel(1))
        fun day(y: Int, m: Int, d: Int) = "%04d-%02d-%02dT12:00:00Z".format(y, m, d)
        assertEquals("November 22, 2026", PhotoPlaces.rangeLabel(listOf(at("a", 0.0, 0.0, day(2026, 11, 22)), at("b", 0.0, 0.0, day(2026, 11, 22))), utc))
        assertEquals("November 2026", PhotoPlaces.rangeLabel(listOf(at("a", 0.0, 0.0, day(2026, 11, 29)), at("b", 0.0, 0.0, day(2026, 11, 1))), utc))
        assertEquals("July – December, 2026", PhotoPlaces.rangeLabel(listOf(at("a", 0.0, 0.0, day(2026, 12, 5)), at("b", 0.0, 0.0, day(2026, 7, 10))), utc))
        assertEquals("December 2021 – November 2026", PhotoPlaces.rangeLabel(listOf(at("a", 0.0, 0.0, day(2026, 11, 5)), at("b", 0.0, 0.0, day(2021, 12, 2))), utc))
        assertEquals("", PhotoPlaces.rangeLabel(emptyList(), utc))
        assertEquals("November 22, 2026", PhotoPlaces.longDate(java.time.Instant.parse(day(2026, 11, 22)).toEpochMilli(), utc))
    }

    @Test
    fun `finds the busiest spot and its newest photo`() {
        val photos = listOf(at("new-home", 23.021, 72.571), at("trip", 26.91, 75.78), at("home", 23.022, 72.572), at("old-home", 23.023, 72.573))
        val spot = PhotoPlaces.busiest(photos)!!
        assertEquals(3, spot.count)
        assertEquals("new-home", spot.newest.item.id)
        assertEquals(23.022, spot.lat, 0.001)
        assertNull(PhotoPlaces.busiest(emptyList()))
    }

    @Test
    fun `groups by day, newest first, undated last`() {
        val days = PhotoPlaces.byDay(listOf(
            at("a", 0.0, 0.0, "2026-11-22T18:00:00Z"), at("b", 0.0, 0.0, "2026-11-22T09:00:00Z"),
            at("c", 0.0, 0.0), at("d", 0.0, 0.0, "2026-11-20T09:00:00Z"),
        ), utc)
        assertEquals(listOf(LocalDate.of(2026, 11, 22), LocalDate.of(2026, 11, 20), null), days.map { it.first })
        assertEquals(listOf("a", "b"), days[0].second.map { it.item.id })
    }
}
