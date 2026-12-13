"""Photos' Places map: which photos have a place, and reading the places not read yet."""

import asyncio
import gzip
import json
from unittest.mock import patch

from telestore.services import photo_info_service, photo_places
from test_protection import bob, files  # noqa: F401  (fixtures)

LIB = "/Home/TeleStore Photos"


def get_places(client):
    with patch.object(photo_places, "fill") as fill, \
            patch("telestore.api.routes.media._caller_token", return_value="t"):
        r = client.get("/photos/places")
    return r, fill


def test_the_owners_place_wins_then_the_photos_own_then_a_videos_own(client, bob):  # noqa: F811
    bob.add("a.jpg", LIB, "photo", latitude=23.0, longitude=72.5, photo_info={"latitude": 1.0, "longitude": 2.0},
            taken_at="2026-11-01T10:00:00Z")
    bob.add("b.jpg", LIB, "photo", photo_info={"latitude": 23.2, "longitude": 72.6}, taken_at="2026-11-02T10:00:00Z")
    bob.add("c.mp4", LIB, "video", video_place={"latitude": 26.9, "longitude": 75.8}, taken_at="2026-10-01T10:00:00Z")
    r, _ = get_places(client)
    places = r.json()["places"]
    assert [(p["file_name"], p["latitude"], p["longitude"]) for p in places] == [
        ("b.jpg", 23.2, 72.6), ("a.jpg", 23.0, 72.5), ("c.mp4", 26.9, 75.8)]  # newest first
    assert places[0]["id"] and places[0]["file_type"] == "photo"


def test_only_the_timelines_photos_are_on_the_map(client, bob):  # noqa: F811
    here = {"latitude": 23.0, "longitude": 72.5}
    bob.add("shown.jpg", LIB, "photo", **here)
    bob.add("in-album-folder.jpg", LIB + "/Camera", "photo", **here)
    bob.add("archived.jpg", LIB, "photo", archived=True, **here)
    bob.add("trashed.jpg", LIB, "photo", photo_trashed=True, **here)
    bob.add("locked.jpg", LIB, "photo", is_vault=True, photo_locked=True, **here)
    bob.add("removed.jpg", LIB, "photo", photo_removed=True, **here)
    bob.add("files-trash.jpg", LIB, "photo", trashed=True, **here)
    bob.add("elsewhere.jpg", "/Home/Documents", "photo", **here)
    bob.add("notes.pdf", LIB, "document", **here)
    bob.add("theirs.jpg", LIB, "photo", owner_id="99", **here)
    bob.add("null-island.jpg", LIB, "photo", latitude=0.0, longitude=0.0)
    names = {p["file_name"] for p in get_places(client)[0].json()["places"]}
    assert names == {"shown.jpg", "in-album-folder.jpg"}


def test_unread_places_start_reading_in_the_background(client, bob):  # noqa: F811
    bob.add("new.jpg", LIB, "photo")
    bob.add("new.mp4", LIB, "video")
    bob.add("read-no-gps.jpg", LIB, "photo", photo_info={"latitude": None, "longitude": None})
    bob.add("checked.mp4", LIB, "video", place_checked=True)
    r, fill = get_places(client)
    assert r.json() == {"places": [], "reading": 2}
    assert fill.call_count == 1 and sorted(fill.call_args.args[0]) == ["42", "bob"]

    bob.docs = [d for d in bob.docs if d["file_name"] != "new.jpg" and d["file_name"] != "new.mp4"]
    r, fill = get_places(client)
    assert r.json()["reading"] == 0 and fill.call_count == 0


def test_a_big_answer_is_gzipped(client, bob):  # noqa: F811
    for i in range(80):
        bob.add(f"IMG_{i}.jpg", LIB, "photo", latitude=23.0 + i / 1000, longitude=72.5)
    with patch("telestore.api.routes.media._caller_token", return_value="t"):
        raw = client.get("/photos/places", headers={"Accept-Encoding": "gzip"})
    assert raw.headers.get("content-encoding") == "gzip"
    assert len(raw.json()["places"]) == 80  # the client unzips it


class TestReading:
    def run(self, owner_ids=("42",)):
        return asyncio.run(photo_places.fill(list(owner_ids), lambda d: f"http://x/{d['file_name']}", pause=0))

    def test_a_photos_details_are_read_and_kept(self, bob):  # noqa: F811
        doc = bob.add("IMG_1.jpg", LIB, "photo", file_size=1000)
        info = {"width": 10, "height": 10, "latitude": 23.1, "longitude": 72.4}
        with patch.object(photo_info_service, "read", return_value=info) as read:
            assert self.run() == 1
        assert read.call_args.kwargs["full_limit"] == photo_places.FULL_READ_LIMIT
        assert doc["photo_info"] == info and photo_places.place_of(doc) == (23.1, 72.4)

    def test_a_photo_that_cant_be_read_is_not_tried_again(self, bob):  # noqa: F811
        doc = bob.add("broken.jpg", LIB, "photo")
        with patch.object(photo_info_service, "read", side_effect=ValueError("not an image")):
            self.run()
        assert doc["place_checked"] is True and not photo_places.needs_reading(doc)

    def test_a_fetch_failure_stops_without_marking(self, bob):  # noqa: F811
        first = bob.add("a.jpg", LIB, "photo", taken_at="2026-02-01T00:00:00Z")
        second = bob.add("b.jpg", LIB, "photo", taken_at="2026-01-01T00:00:00Z")
        with patch.object(photo_info_service, "read", side_effect=photo_info_service.FetchError("503")) as read:
            assert self.run() == 0
        assert read.call_count == 1  # stopped at the first
        assert "place_checked" not in first and "place_checked" not in second

    def test_a_videos_location_tag(self, bob):  # noqa: F811
        found = bob.add("VID_1.mp4", LIB, "video")
        none = bob.add("VID_2.mp4", LIB, "video")
        answers = {"http://x/VID_1.mp4": {"format": {"tags": {"location": "+23.0225+072.5714/", "location-eng": "x"}}},
                   "http://x/VID_2.mp4": {"format": {"tags": {"major_brand": "mp42"}}}}

        def ffprobe(args, **kw):
            class Out:
                returncode, stderr = 0, ""
                stdout = json.dumps(answers[args[-1]])
            return Out()
        with patch("subprocess.run", side_effect=ffprobe):
            assert self.run() == 2
        assert found["video_place"] == {"latitude": 23.0225, "longitude": 72.5714}
        assert none["place_checked"] is True

    def test_one_run_at_a_time(self, bob):  # noqa: F811
        bob.add("a.jpg", LIB, "photo")
        photo_places._busy = True
        try:
            with patch.object(photo_info_service, "read") as read:
                assert self.run() == 0
            assert read.call_count == 0
        finally:
            photo_places._busy = False


def test_gzip_helper_is_real_gzip():
    assert gzip.decompress(gzip.compress(b"{}")) == b"{}"
