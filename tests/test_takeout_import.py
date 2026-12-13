"""The Google Photos Takeout importer (scripts/takeout_import.py), on small made-up Takeouts and a
stand-in for the server: one upload per photo however many folders it's in, Google's details on it,
albums, Archive, Locked folder, Trash left out, phone-backup photos not uploaded again, and a second
run picking up where the first stopped."""

import importlib.util
import itertools
import json
import os
import sys
import zipfile
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location("takeout_import", Path(__file__).parent.parent / "scripts" / "takeout_import.py")
ti = importlib.util.module_from_spec(spec)
sys.modules["takeout_import"] = ti  # (its dataclasses look themselves up there)
spec.loader.exec_module(ti)

GP = "Takeout/Google Photos"


def sidecar(title, ts=1700000000, **extra):
    return json.dumps({"title": title, "photoTakenTime": {"timestamp": str(ts)}, **extra})


def make_takeout(folder: Path, files: dict, split: int = 2):
    """Writes [files] ({path in Google Photos: bytes or str}) into [split] zips, round robin."""
    folder.mkdir(parents=True, exist_ok=True)
    zips = [zipfile.ZipFile(folder / f"takeout-{n + 1:03}.zip", "w", zipfile.ZIP_DEFLATED) for n in range(split)]
    for n, (path, data) in enumerate(files.items()):
        zips[n % split].writestr(f"{GP}/{path}", data)
    for z in zips:
        z.close()


class FakeServer:
    """Just enough of TeleStore: chunked uploads, the library check, photo details, albums, Locked folder."""

    def __init__(self, chunk_size=7, existing=None):
        self.chunk_size = chunk_size
        self.sessions, self.files, self.meta, self.albums, self.locked = {}, {}, {}, {}, set()
        self.ids = itertools.count(1)
        self.calls = []
        for name, data in (existing or {}).items():
            fid = f"f{next(self.ids)}"
            self.files[fid] = {"name": name, "data": data, "taken_at": None, "device_folder": "Camera"}

    # Api's methods
    def init(self, name, size, taken_at=None, device_folder=None):
        uid = f"u{next(self.ids)}"
        self.sessions[uid] = {"name": name, "size": size, "taken_at": taken_at, "device_folder": device_folder, "chunks": {}}
        return {"upload_id": uid, "chunk_size": self.chunk_size}

    def put(self, uid, index, data):
        self.sessions[uid]["chunks"][index] = data

    def complete(self, uid):
        s = self.sessions[uid]
        data = b"".join(s["chunks"][i] for i in sorted(s["chunks"]))
        assert len(data) == s["size"]
        fid = f"f{next(self.ids)}"
        self.files[fid] = {"name": s["name"], "data": data, "taken_at": s["taken_at"], "device_folder": s["device_folder"]}
        s["file"] = fid

    def status(self, uid):
        return {"status": "completed", "file": {"id": self.sessions[uid]["file"]}}

    def abort(self, uid):
        self.sessions.pop(uid, None)

    def exists(self, pairs):
        have = {(f["name"], len(f["data"])) for f in self.files.values()}
        return [p in have for p in pairs]

    def find(self, name, size):
        return next((fid for fid, f in self.files.items() if f["name"] == name and len(f["data"]) == size), None)

    def photo_meta(self, fid, fields):
        self.meta.setdefault(fid, {}).update(fields)

    def albums_(self):
        return {name.casefold(): aid for aid, (name, _) in self.albums.items()}

    def create_album(self, name):
        aid = f"a{next(self.ids)}"
        self.albums[aid] = (name, [])
        return aid

    def add_to_album(self, aid, fids):
        self.albums[aid][1].extend(f for f in fids if f not in self.albums[aid][1])

    def lock(self, fids):
        self.locked.update(fids)

    def final(self, fid):
        """A photo as Photos shows it: what came with its upload, then what was set on it later."""
        f = self.files[fid]
        return {"taken_at": f["taken_at"], "device_folder": f["device_folder"], **self.meta.get(fid, {})}

    def by_name(self, name):
        return [(fid, f) for fid, f in self.files.items() if f["name"] == name]

    def album(self, name):
        return next(ids for n, ids in self.albums.values() if n == name)


class FakeApi(ti.Api):
    def __init__(self, server):
        self.server = server

    def __getattribute__(self, name):
        if name in ("server", "__class__", "__dict__"):
            return object.__getattribute__(self, name)
        server = object.__getattribute__(self, "server")
        if name == "albums":
            return server.albums_
        return getattr(server, name)


def run(tmp_path, files, server=None, split=2):
    zips = tmp_path / "zips"
    if not zips.exists():
        make_takeout(zips, files, split)
    state = ti.State(str(tmp_path / "state.db"))
    source = ti.LocalSource(str(zips))
    summary = ti.scan(source, state, threads=2)
    server = server or FakeServer()
    counts = ti.Importer(source, state, FakeApi(server), streams=2, waiting=2, poll=0).run()
    return server, summary, counts, state


PHOTO = os.urandom(40)  # several chunks of 7 bytes


def test_a_photo_in_a_year_folder_an_album_and_the_archive_is_uploaded_once_with_googles_details(tmp_path):
    files = {
        "Photos from 2024/IMG_1.jpg": PHOTO,
        "Photos from 2024/IMG_1.jpg.supplemental-metadata.json": sidecar(
            "IMG_1.jpg", favorited=True, description="Diwali", geoData={"latitude": 23.2, "longitude": 72.6},
            googlePhotosOrigin={"mobileUpload": {"deviceFolder": {"localFolderName": "Camera"}}}),
        "Jaipur/IMG_1.jpg": PHOTO,
        "Jaipur/IMG_1.jpg.supplemental-metadata.json": sidecar("IMG_1.jpg"),
        "Jaipur/metadata.json": json.dumps({"title": "Jaipur trip"}),
        "Archive/IMG_1.jpg": PHOTO,
    }
    server, summary, counts, _ = run(tmp_path, files)
    [(fid, f)] = server.by_name("IMG_1.jpg")
    assert f["data"] == PHOTO
    assert server.final(fid) == {"taken_at": "2023-11-14T22:13:20", "device_folder": "Camera", "favorite": True,
                                 "archived": True, "caption": "Diwali", "latitude": 23.2, "longitude": 72.6}
    assert server.album("Jaipur trip") == [fid]
    assert summary["to_import"] == 1 and summary["files_in_zips"] == 3 and summary["without_json"] == 0
    assert counts == {"done": 1}


def test_locked_folder_photos_are_locked_and_trash_is_left_out(tmp_path):
    files = {
        "Locked Folder/secret.jpg": b"s" * 10,
        "Locked Folder/secret.jpg.supplemental-metadata.json": sidecar("secret.jpg"),
        "Trash/gone.jpg": b"g" * 10,
        "Trash/gone.jpg.supplemental-metadata.json": sidecar("gone.jpg"),
    }
    server, summary, _, _ = run(tmp_path, files)
    [(fid, _)] = server.by_name("secret.jpg")
    assert server.locked == {fid} and not server.by_name("gone.jpg") and summary["locked"] == 1


def test_numbered_copies_edited_photos_and_motion_photo_videos_find_their_json(tmp_path):
    files = {
        "Photos from 2025/IMG(1).jpg": b"one" * 5,
        "Photos from 2025/IMG.jpg.supplemental-metadata(1).json": sidecar("IMG.jpg", ts=1600000000),
        "Photos from 2025/IMG.jpg": b"zero" * 5,
        "Photos from 2025/IMG.jpg.supplemental-metadata.json": sidecar("IMG.jpg", ts=1500000000),
        "Photos from 2025/IMG-edited.jpg": b"edit" * 5,
        "Photos from 2025/PXL_1.MP": b"video" * 5,
        "Photos from 2025/PXL_1.MP.jpg": b"still" * 5,
        "Photos from 2025/PXL_1.MP.jpg.supplemental-metadata.json": sidecar("PXL_1.MP.jpg", ts=1650000000),
    }
    server, summary, _, _ = run(tmp_path, files)
    taken = {f["name"]: server.final(fid)["taken_at"] for fid, f in server.files.items()}
    assert taken == {
        "IMG(1).jpg": "2020-09-13T12:26:40", "IMG.jpg": "2017-07-14T02:40:00", "IMG-edited.jpg": "2017-07-14T02:40:00",
        "PXL_1.MP.mp4": "2022-04-15T05:20:00", "PXL_1.MP.jpg": "2022-04-15T05:20:00",
    }
    assert summary["without_json"] == 0


def test_photos_the_phone_already_backed_up_get_googles_details_but_arent_uploaded_again(tmp_path):
    files = {
        "Photos from 2024/PXL_9.jpg": b"p" * 12,
        "Photos from 2024/PXL_9.jpg.supplemental-metadata.json": sidecar("PXL_9.jpg", favorited=True, geoData={"latitude": 1.0, "longitude": 2.0}),
        "Wardrobe/PXL_9.jpg": b"p" * 12,
    }
    server = FakeServer(existing={"PXL_9.jpg": b"p" * 12})
    server, _, counts, _ = run(tmp_path, files, server)
    [(fid, f)] = server.by_name("PXL_9.jpg")
    assert server.final(fid) == {"taken_at": None, "device_folder": "Camera", "favorite": True}  # its own date and place stay
    assert server.album("Wardrobe") == [fid] and counts == {"done": 1}


def test_a_second_run_continues_and_uploads_nothing_twice(tmp_path):
    files = {f"Photos from 2024/IMG_{n}.jpg": os.urandom(15) for n in range(6)}
    server, _, _, state = run(tmp_path, files)
    assert len(server.files) == 6
    # A stop in the middle: two were never finished
    for row in state.items()[:2]:
        state.mark(row["key"], "uploading")
    again = ti.Importer(ti.LocalSource(str(tmp_path / "zips")), state, FakeApi(server), poll=0).run()
    assert len(server.files) == 6 and again == {"done": 6}


def test_a_json_in_a_later_zip_than_its_photo_still_lands(tmp_path):
    zips = tmp_path / "zips"
    zips.mkdir()
    with zipfile.ZipFile(zips / "takeout-001.zip", "w") as z:
        z.writestr(f"{GP}/Photos from 2024/late.jpg", b"L" * 30)
    with zipfile.ZipFile(zips / "takeout-002.zip", "w") as z:
        z.writestr(f"{GP}/Photos from 2024/late.jpg.supplemental-metadata.json",
                   sidecar("late.jpg", favorited=True, googlePhotosOrigin={"mobileUpload": {"deviceFolder": {"localFolderName": "WhatsApp Images"}}}))
    state = ti.State(str(tmp_path / "state.db"))
    server = FakeServer()
    counts = ti.Importer(ti.LocalSource(str(zips)), state, FakeApi(server), streams=1, poll=0).run() if ti.scan(
        ti.LocalSource(str(zips)), state) else None
    [(fid, f)] = server.by_name("late.jpg")
    assert f["taken_at"] == "2023-11-14T22:13:20"  # its JSON was read first
    assert server.final(fid) == {"taken_at": "2023-11-14T22:13:20", "device_folder": "WhatsApp Images", "favorite": True}
    assert counts == {"done": 1}


def test_without_reading_the_jsons_first_a_late_json_still_lands(tmp_path):
    zips = tmp_path / "zips"
    zips.mkdir()
    with zipfile.ZipFile(zips / "takeout-001.zip", "w") as z:
        z.writestr(f"{GP}/Photos from 2024/late.jpg", b"L" * 30)
    with zipfile.ZipFile(zips / "takeout-002.zip", "w") as z:
        z.writestr(f"{GP}/Photos from 2024/late.jpg.supplemental-metadata.json", sidecar("late.jpg"))
    state = ti.State(str(tmp_path / "state.db"))
    ti.scan(ti.LocalSource(str(zips)), state)
    server = FakeServer()
    ti.Importer(ti.LocalSource(str(zips)), state, FakeApi(server), streams=1, poll=0, jsons_first=False).run()
    [(fid, f)] = server.by_name("late.jpg")
    assert f["taken_at"] is None and server.final(fid)["taken_at"] == "2023-11-14T22:13:20"


def test_a_json_two_photos_share_is_read_once(tmp_path):
    files = {
        "Photos from 2025/PXL_2.MP": b"v" * 25,
        "Photos from 2025/PXL_2.MP.jpg": b"s" * 25 + b"!",
        "Photos from 2025/PXL_2.MP.jpg.supplemental-metadata.json": sidecar("PXL_2.MP.jpg"),
    }
    server, _, counts, state = run(tmp_path, files, split=1)
    assert counts == {"done": 2} and len(state.items()) == 2
    assert {server.final(fid)["taken_at"] for fid in server.files} == {"2023-11-14T22:13:20"}


def test_a_damaged_file_fails_alone(tmp_path, monkeypatch):
    files = {"Photos from 2024/a.jpg": b"a" * 20, "Photos from 2024/b.jpg": b"b" * 20}
    zips = tmp_path / "zips"
    make_takeout(zips, files, split=1)
    real = ti.table_of_contents

    def wrong_crc(source, name):
        return [e if e.name != "a.jpg" else ti.Entry(e.zip, e.path, e.offset, e.csize, e.size, e.crc ^ 1, e.method)
                for e in real(source, name)]

    monkeypatch.setattr(ti, "table_of_contents", wrong_crc)
    server, _, counts, state = run(tmp_path, files)
    assert [f["name"] for f in server.files.values()] == ["b.jpg"]
    assert counts == {"done": 1, "failed": 1}
    assert "damaged" in state.items("status = 'failed'")[0]["error"]


def test_details_and_album_names():
    d = ti.details({"photoTakenTime": {"timestamp": "0"}, "creationTime": {"timestamp": "1700000000"},
                    "geoData": {"latitude": 0.0, "longitude": 0.0}, "geoDataExif": {"latitude": 10.5, "longitude": 76.2},
                    "archived": True})
    assert d == {"taken_at": "2023-11-14T22:13:20", "latitude": 10.5, "longitude": 76.2, "archived": True}
    assert ti.details(None) == {}
    names = ti.album_names(["YASH ", "YASH, someone@example.com", "Album 2021", "Album 2021(1)"],
                           {"YASH ": "YASH", "YASH, someone@example.com": "YASH", "Album 2021(1)": "Album 2021"})
    assert names == {"Album 2021": "Album 2021", "Album 2021(1)": "Album 2021(1)", "YASH ": "YASH",
                     "YASH, someone@example.com": "YASH, someone@example.com"}
    assert ti.upload_name("PXL_1.MP (1)") == "PXL_1.MP (1).mp4" and ti.upload_name("a.jpg") == "a.jpg"


def test_long_names_find_their_shortened_json():
    long = "Screenshot_2025-08-22-17-53-07-414_com.android.chrome.jpg"
    short = (long + ".supplemental-metadata")[:46] + ".json"
    assert ti.sidecar_for(long, {short, "other.jpg.supplemental-metadata.json"}) == short
    assert ti.sidecar_for("nothing.jpg", {short}) is None


@pytest.mark.parametrize("split", [1, 3])
def test_the_bytes_arrive_whole_whatever_the_zip_layout(tmp_path, split):
    files = {f"Album {n}/v{n}.mp4": os.urandom(1000 + n) for n in range(5)}
    server, _, _, _ = run(tmp_path, files, split=split)
    assert sorted(f["data"] for f in server.files.values()) == sorted(files.values())


def test_a_busy_server_is_waited_for_however_many_times_it_says_so(monkeypatch):
    class Response:
        def __init__(self, status):
            self.status_code, self.headers, self.content = status, {"Retry-After": "0"}, b"{}"

        def json(self):
            return {}

    answers = [429] * 20 + [200]

    class Session:
        def request(self, *a, **kw):
            return Response(answers.pop(0))

    api = ti.Api("http://server", "t")
    api.local.s = Session()
    monkeypatch.setattr(ti.time, "sleep", lambda s: None)
    assert api.call("PUT", "/files/upload/chunk/u/0") == {} and not answers
    answers[:] = [429] * 5
    monkeypatch.setattr(ti.Api, "BUSY_FOR", -1)
    with pytest.raises(ti.ApiError):
        api.call("PUT", "/files/upload/chunk/u/0")


def test_a_read_that_breaks_in_the_middle_of_a_video_reads_it_again(tmp_path, monkeypatch):
    files = {"Photos from 2024/big.mp4": os.urandom(5000), "Photos from 2024/small.jpg": b"s" * 50}
    zips = tmp_path / "zips"
    make_takeout(zips, files, split=1)
    real = ti.LocalSource.stream
    breaks = [True]

    def flaky(self, name, start, end):
        if breaks and end - start > 4000:  # the first long read stops early
            breaks.pop()
            return real(self, name, start, start + 1500)
        return real(self, name, start, end)

    monkeypatch.setattr(ti.LocalSource, "stream", flaky)
    monkeypatch.setattr(ti.time, "sleep", lambda s: None)
    server, _, counts, _ = run(tmp_path, files)
    assert sorted(f["name"] for f in server.files.values()) == ["big.mp4", "small.jpg"]
    assert [f["data"] for f in server.files.values() if f["name"] == "big.mp4"] == [files["Photos from 2024/big.mp4"]]
    assert counts == {"done": 2}


def test_a_read_that_keeps_breaking_goes_on_from_where_it_stopped(tmp_path, monkeypatch):
    video = os.urandom(20000)
    files = {"Photos from 2024/long.mp4": video, "Photos from 2024/after.jpg": b"a" * 40}
    zips = tmp_path / "zips"
    make_takeout(zips, files, split=1)
    real = ti.LocalSource.stream
    opened = []

    def short(self, name, start, end):  # every read stops after 3000 bytes
        opened.append(start)
        return real(self, name, start, min(end, start + 3000))

    monkeypatch.setattr(ti.LocalSource, "stream", short)
    monkeypatch.setattr(ti.time, "sleep", lambda s: None)
    server, _, counts, _ = run(tmp_path, files)
    assert [f["data"] for f in server.files.values() if f["name"] == "long.mp4"] == [video]
    assert len(server.sessions) == 2  # one upload each: the video was never started again
    assert counts == {"done": 2} and opened == sorted(opened)  # each read went on further along
