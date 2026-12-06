"""The drive's behaviour, called the way File Explorer's requests arrive (without mounting)."""

import errno
import os
import threading
import time

import pytest
from fakes import CHAT, FakeServer, FakeTelegram

from telestore_drive.background import Background
from telestore_drive.blockcache import BLOCK, BlockCache
from telestore_drive.fs import DriveFS, is_temporary
from telestore_drive.reader import RemoteReader
from telestore_drive.tree import Tree
from telestore_drive.uploads import DONE, Uploads


class Drive:
    def __init__(self, tmp, start=True, part_size=3 * 1024 * 1024):
        self.tmp = tmp
        self.tg = FakeTelegram()
        self.server = FakeServer(self.tg, part_size)
        self.bg = Background()
        self.cache = BlockCache(str(tmp / "blocks"), 64 * BLOCK)
        self.build(start)

    def build(self, start=True):
        self.tree = Tree(self.server, fresh=60)
        self.reader = RemoteReader(self.server, self.tg, self.bg, self.cache)
        self.uploads = Uploads(self.server, self.tg, self.bg, str(self.tmp / "uploads.json"), parallel=2)
        self.fs = DriveFS(self.server, self.tree, self.reader, self.uploads, str(self.tmp / "staging"))
        self.uploads.on_done = self.fs.uploaded
        self.fs.restore_pending()
        if start:
            self.uploads.start()
            self.uploads.set_telegram_ready(True)

    def write_file(self, path, data, flags=os.O_WRONLY | os.O_CREAT):
        fh = self.fs.create(path, 0o644, flags)
        self.fs.write(path, data, 0, fh)
        self.fs.release(path, fh)

    def read_file(self, path):
        fh = self.fs.open(path, os.O_RDONLY)
        out = b""
        while True:
            piece = self.fs.read(path, 65536, len(out), fh)
            if not piece:
                break
            out += piece
        self.fs.release(path, fh)
        return out

    def settle(self, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if not self.uploads.pending() and not self.uploads.tasks:
                time.sleep(0.1)  # the drive's own update after an upload runs on a worker thread
                return
            time.sleep(0.05)
        raise AssertionError(f"uploads didn't finish: {[(j.name, j.status, j.error) for j in self.uploads.all()]}")

    def close(self):
        getattr(self.reader, "stop_all", lambda: None)()
        self.uploads.stop(5)
        self.bg.stop()


@pytest.fixture
def drive(tmp_path):
    d = Drive(tmp_path)
    yield d
    d.close()


def test_the_top_holds_home_starred_and_trash(drive):
    assert drive.fs.readdir("/")[2:] == ["Home", "Starred", "Trash"]
    assert drive.fs.getattr("/Home")["st_mode"] & 0o040000


def test_folders_list_what_the_server_has_and_names_ignore_case(drive):
    drive.server.add_folder("/Home", "Movies")
    drive.server.add_file("/Home/Movies", "a.txt", b"hello")
    assert drive.fs.readdir("/Home") == [".", "..", "Movies"]
    assert drive.fs.readdir("/home/MOVIES") == [".", "..", "a.txt"]
    assert drive.fs.getattr("/Home/movies/A.TXT")["st_size"] == 5
    with pytest.raises(OSError) as e:
        drive.fs.getattr("/Home/nothing.txt")
    assert e.value.errno == errno.ENOENT


def test_a_file_is_read_straight_from_telegram_across_its_parts_and_kept(drive):
    data = os.urandom(7 * 1024 * 1024 + 123)  # three parts of 3 MB
    drive.server.add_file("/Home", "video.mp4", data)
    assert drive.read_file("/Home/video.mp4") == data
    trips = drive.tg.reads
    assert trips <= 4  # read ahead: a few trips, not one per 64 KB
    assert drive.read_file("/Home/video.mp4") == data
    assert drive.tg.reads == trips  # the second time it all comes from the cache


def _wait(condition, seconds=5):
    deadline = time.time() + seconds
    while not condition() and time.time() < deadline:
        time.sleep(0.02)
    return condition()


def test_a_copy_streams_like_telegram_desktop_many_pieces_in_flight_none_twice(drive):
    # 1.0.23 asked for 16 MB at a time with at most 8 pieces on the way, and stopped between batches
    data = os.urandom(40 * BLOCK)
    drive.server.add_file("/Home", "movie.mp4", data, part_size=50 * 1024 * 1024)
    drive.tg.piece_delay = 0.03
    fh = drive.fs.open("/Home/movie.mp4", os.O_RDONLY)
    for n in range(40):  # File Explorer copying it: 1 MB at a time, in order
        assert drive.fs.read("/Home/movie.mp4", BLOCK, n * BLOCK, fh) == data[n * BLOCK:(n + 1) * BLOCK]
    drive.fs.release("/Home/movie.mp4", fh)
    asked = [i for _, i in drive.tg.pieces]
    assert sorted(asked) == list(range(40))  # every piece once, none twice
    assert drive.tg.reads == 0  # all of it streamed, no stop-and-wait batches
    assert drive.tg.most_in_flight > 8  # more on the way at once than a 1.0.23 batch


def test_the_stream_runs_ahead_of_the_copy(drive):
    data = os.urandom(40 * BLOCK)
    drive.server.add_file("/Home", "movie.mp4", data, part_size=50 * 1024 * 1024)
    fh = drive.fs.open("/Home/movie.mp4", os.O_RDONLY)
    file_id = drive.tree.find("/Home/movie.mp4").id
    for n in range(10):
        assert drive.fs.read("/Home/movie.mp4", BLOCK, n * BLOCK, fh) == data[n * BLOCK:(n + 1) * BLOCK]
    assert _wait(lambda: drive.cache.has(file_id, 0, 25))  # already here, well before the copy gets there
    drive.fs.release("/Home/movie.mp4", fh)


def test_a_thumbnail_reading_only_the_start_doesnt_pull_the_whole_file(drive):
    data = os.urandom(60 * BLOCK)
    drive.server.add_file("/Home", "movie.mp4", data, part_size=100 * 1024 * 1024)
    fh = drive.fs.open("/Home/movie.mp4", os.O_RDONLY)
    assert drive.fs.read("/Home/movie.mp4", 65536, 0, fh) == data[:65536]
    drive.fs.release("/Home/movie.mp4", fh)
    time.sleep(0.5)
    assert len(drive.tg.pieces) <= 9  # the first few blocks, not 60 MB


def test_several_reads_of_a_copy_at_once_still_count_as_in_order(drive):
    # File Explorer keeps a few reads of a copy going at once: they arrive slightly out of order
    data = os.urandom(12 * BLOCK)
    drive.server.add_file("/Home", "a.bin", data, part_size=50 * 1024 * 1024)
    fh = drive.fs.open("/Home/a.bin", os.O_RDONLY)
    for n in (0, 2, 1, 4, 3, 5):
        assert drive.fs.read("/Home/a.bin", BLOCK, n * BLOCK, fh) == data[n * BLOCK:(n + 1) * BLOCK]
    drive.fs.release("/Home/a.bin", fh)
    assert drive.tg.reads == 0  # streamed, not fetched block by block


def test_a_jump_fetches_only_there_and_the_old_stream_stops(drive):
    data = os.urandom(80 * BLOCK)
    drive.server.add_file("/Home", "movie.mp4", data, part_size=100 * 1024 * 1024)
    fh = drive.fs.open("/Home/movie.mp4", os.O_RDONLY)
    assert drive.fs.read("/Home/movie.mp4", BLOCK, 0, fh) == data[:BLOCK]
    assert drive.fs.read("/Home/movie.mp4", 1000, 70 * BLOCK + 5, fh) == data[70 * BLOCK + 5:70 * BLOCK + 1005]
    assert drive.tg.reads == 1  # the jump: just where it landed
    time.sleep(0.3)
    assert not any(10 < i < 70 for _, i in drive.tg.pieces)  # nothing streamed in between
    drive.fs.release("/Home/movie.mp4", fh)


def test_a_file_in_two_parts_streams_across_them(drive):
    data = os.urandom(7 * BLOCK + 123)
    drive.server.add_file("/Home", "two.bin", data, part_size=4 * BLOCK)
    assert drive.read_file("/Home/two.bin") == data
    assert drive.tg.reads == 0


def test_when_streaming_fails_the_read_fetches_it_itself(drive):
    data = os.urandom(3 * BLOCK)
    drive.server.add_file("/Home", "a.bin", data, part_size=50 * 1024 * 1024)
    drive.tg.fail_pieces = True  # (the stream's own retries are fast_download's; here it just fails)
    assert drive.read_file("/Home/a.bin") == data
    assert drive.tg.reads >= 1


def test_a_long_fetch_still_shows_in_transfers(drive):
    drive.reader._note("f1", "movie.mp4", 0, +1)  # a 16 MB fetch that takes a while
    drive.reader.activity["f1"]["at"] -= 20  # nothing back for 20 s
    assert [r["name"] for r in drive.reader.recent()] == ["movie.mp4"]
    drive.reader._note("f1", "movie.mp4", 0, -1)
    drive.reader.activity["f1"]["at"] -= 20
    assert drive.reader.recent() == []


def test_seeking_reads_only_near_where_it_jumped(drive):
    data = os.urandom(3 * 1024 * 1024)
    drive.server.add_file("/Home", "big.bin", data, part_size=50 * 1024 * 1024)
    fh = drive.fs.open("/Home/big.bin", os.O_RDONLY)
    assert drive.fs.read("/Home/big.bin", 1000, 2 * BLOCK + 5, fh) == data[2 * BLOCK + 5:2 * BLOCK + 1005]
    assert drive.tg.read_bytes <= BLOCK  # just the block it needed (the file's last)
    drive.fs.release("/Home/big.bin", fh)


def test_a_telegram_problem_is_an_io_error(drive):
    drive.server.add_file("/Home", "a.bin", b"x" * 10)
    drive.tg.fail_reads = True
    fh = drive.fs.open("/Home/a.bin", os.O_RDONLY)
    with pytest.raises(OSError) as e:
        drive.fs.read("/Home/a.bin", 10, 0, fh)
    assert e.value.errno == errno.EIO


def test_a_new_file_shows_at_once_then_uploads_straight_to_telegram(drive):
    drive.server.add_folder("/Home", "Docs")
    drive.uploads.set_telegram_ready(False)
    data = os.urandom(5 * 1024 * 1024)
    drive.write_file("/Home/Docs/report.pdf", data)
    assert "report.pdf" in drive.fs.readdir("/Home/Docs")
    assert drive.fs.getattr("/Home/Docs/report.pdf")["st_size"] == len(data)
    assert drive.read_file("/Home/Docs/report.pdf") == data  # from this PC meanwhile
    drive.uploads.set_telegram_ready(True)
    drive.settle()
    doc = drive.server.at("/Home/Docs/report.pdf")
    assert drive.server.content(doc) == data
    assert os.listdir(drive.tmp / "staging") == []  # the copy on this PC is gone
    assert drive.read_file("/Home/Docs/report.pdf") == data  # and it reads from Telegram now


@pytest.mark.parametrize("name", ["__init__.py", "backup--2024--final.zip", "a**b**.txt", "[HD](2019).mkv", "Tom &amp; Jerry.txt"])
def test_names_telegram_would_read_as_formatting_are_saved(drive, name):
    drive.write_file(f"/Home/{name}", b"print(1)\n")
    drive.settle()
    assert drive.server.at(f"/Home/{name}") is not None


def test_apps_temporary_files_stay_on_this_pc(drive):
    assert is_temporary("~$report.docx") and is_temporary("~WRL0001.tmp") and is_temporary("Thumbs.db")
    assert not is_temporary("report.docx")
    drive.write_file("/Home/~$report.docx", b"lock")
    drive.settle()
    assert "~$report.docx" in drive.fs.readdir("/Home")
    assert drive.server.at("/Home/~$report.docx") is None


def test_saving_over_a_file_uploads_the_new_version_and_trashes_the_old(drive):
    old = drive.server.add_file("/Home", "notes.txt", b"old text")
    drive.fs.readdir("/Home")
    drive.write_file("/Home/notes.txt", b"new text!", flags=os.O_WRONLY | os.O_TRUNC)
    drive.settle()
    time.sleep(0.3)
    new = drive.server.at("/Home/notes.txt")
    assert drive.server.content(new) == b"new text!"
    assert drive.server.docs[old["id"]]["trashed"]


def test_changing_part_of_a_file_keeps_the_rest(drive):
    drive.server.add_file("/Home", "data.bin", b"0123456789")
    fh = drive.fs.open("/Home/data.bin", os.O_RDWR)
    drive.fs.write("/Home/data.bin", b"ab", 3, fh)
    drive.fs.release("/Home/data.bin", fh)
    drive.settle()
    assert drive.server.content(drive.server.at("/Home/data.bin")) == b"012ab56789"


def test_office_style_save_through_temporary_files(drive):
    drive.server.add_file("/Home", "doc.docx", b"v1")
    drive.fs.readdir("/Home")
    drive.write_file("/Home/~WRD0001.tmp", b"v2 contents")  # the new version, as a temporary file
    drive.fs.rename("/Home/doc.docx", "/Home/~WRL0002.tmp")  # the old one moved aside
    drive.fs.rename("/Home/~WRD0001.tmp", "/Home/doc.docx")  # the new one takes the name
    drive.fs.unlink("/Home/~WRL0002.tmp")  # the old one deleted (to Trash)
    drive.settle()
    assert drive.server.content(drive.server.at("/Home/doc.docx")) == b"v2 contents"
    assert drive.server.at("/Home/~WRD0001.tmp") is None


def test_delete_in_home_goes_to_trash_and_delete_in_trash_is_forever(drive):
    doc = drive.server.add_file("/Home", "a.txt", b"a")
    drive.fs.unlink("/Home/a.txt")
    assert drive.server.docs[doc["id"]]["trashed"]
    assert "a.txt" not in drive.fs.readdir("/Home")
    assert "a.txt" in drive.fs.readdir("/Trash")
    drive.fs.unlink("/Trash/a.txt")
    assert doc["id"] not in drive.server.docs


def test_delete_in_starred_unstars(drive):
    doc = drive.server.add_file("/Home", "fav.jpg", b"img")
    doc["starred"] = True
    assert "fav.jpg" in drive.fs.readdir("/Starred")
    drive.fs.unlink("/Starred/fav.jpg")
    assert not doc["starred"] and not doc["trashed"]
    assert "fav.jpg" in drive.fs.readdir("/Home")


def test_starred_shows_same_names_apart_and_opens_folders(drive):
    drive.server.add_folder("/Home", "A")
    drive.server.add_folder("/Home", "B")
    for folder in ("A", "B"):
        drive.server.add_file(f"/Home/{folder}", "x.txt", folder.encode())["starred"] = True
    album = drive.server.add_folder("/Home", "Album")
    album["starred"] = True
    drive.server.add_file("/Home/Album", "p.jpg", b"jpg")
    assert sorted(drive.fs.readdir("/Starred")[2:]) == ["Album", "x (2).txt", "x.txt"]
    assert drive.fs.readdir("/Starred/Album")[2:] == ["p.jpg"]
    assert drive.read_file("/Starred/Album/p.jpg") == b"jpg"


def test_drag_to_starred_stars_and_back_from_trash_restores(drive):
    drive.server.add_folder("/Home", "Keep")
    doc = drive.server.add_file("/Home", "a.txt", b"a")
    drive.fs.rename("/Home/a.txt", "/Starred/a.txt")
    assert doc["starred"] and doc["file_path"] == "/Home"
    drive.fs.rename("/Home/a.txt", "/Trash/a.txt")
    assert doc["trashed"]
    drive.fs.rename("/Trash/a.txt", "/Home/Keep/a.txt")
    assert not doc["trashed"] and doc["file_path"] == "/Home/Keep"
    assert drive.fs.readdir("/Home/Keep")[2:] == ["a.txt"]


def test_rename_and_move_files_and_folders(drive):
    folder = drive.server.add_folder("/Home", "Old")
    drive.server.add_folder("/Home", "Dest")
    inner = drive.server.add_file("/Home/Old", "in.txt", b"i")
    drive.fs.readdir("/Home/Old")
    drive.fs.rename("/Home/Old", "/Home/Dest/New")
    assert folder["file_path"] == "/Home/Dest" and folder["file_name"] == "New"
    assert inner["file_path"] == "/Home/Dest/New"
    assert drive.fs.readdir("/Home/Dest/New")[2:] == ["in.txt"]
    with pytest.raises(OSError):
        drive.fs.getattr("/Home/Old")


def test_replacing_a_file_by_rename_trashes_the_one_that_was_there(drive):
    a = drive.server.add_file("/Home", "a.txt", b"a")
    b = drive.server.add_file("/Home", "b.txt", b"b")
    drive.fs.rename("/Home/a.txt", "/Home/b.txt")
    assert b["trashed"] and a["file_name"] == "b.txt"


def test_new_folders_and_removing_them(drive):
    drive.fs.mkdir("/Home/New folder", 0o755)
    drive.fs.rename("/Home/New folder", "/Home/Trips")
    assert drive.fs.readdir("/Home")[2:] == ["Trips"]
    drive.fs.rmdir("/Home/Trips")
    assert drive.fs.readdir("/Home")[2:] == []
    with pytest.raises(OSError) as e:
        drive.fs.mkdir("/Starred/x", 0o755)
    assert e.value.errno == errno.EACCES


def test_trash_and_starred_hold_no_new_files(drive):
    for path in ("/Trash/x.txt", "/Starred/x.txt", "/x.txt"):
        with pytest.raises(OSError) as e:
            drive.fs.create(path, 0o644)
        assert e.value.errno == errno.EACCES


def test_renaming_a_file_still_uploading_uploads_it_under_the_new_name(drive):
    drive.uploads.set_telegram_ready(False)
    drive.write_file("/Home/draft.txt", b"text")
    drive.fs.rename("/Home/draft.txt", "/Home/final.txt")
    drive.uploads.set_telegram_ready(True)
    drive.settle()
    assert drive.server.at("/Home/final.txt") and drive.server.at("/Home/draft.txt") is None


def test_deleting_a_file_still_uploading_stops_it(drive):
    drive.uploads.set_telegram_ready(False)
    drive.write_file("/Home/oops.txt", b"text")
    drive.fs.unlink("/Home/oops.txt")
    drive.uploads.set_telegram_ready(True)
    time.sleep(0.5)
    assert drive.uploads.all() == [] and drive.server.at("/Home/oops.txt") is None
    assert "oops.txt" not in drive.fs.readdir("/Home")


def test_uploads_carry_on_after_a_restart(tmp_path):
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    d.write_file("/Home/later.txt", b"later")
    d.uploads.stop()
    d.bg.stop()
    d.bg = Background()
    d.build(start=False)
    assert "later.txt" in d.fs.readdir("/Home")  # shown again before it's uploaded
    d.uploads.start()
    d.uploads.set_telegram_ready(True)
    d.settle()
    assert d.server.content(d.server.at("/Home/later.txt")) == b"later"
    d.close()


def test_a_failed_upload_waits_then_tries_again(drive, monkeypatch):
    from telestore_drive import uploads as up
    monkeypatch.setattr(up, "BACKOFF", (0.2, 0.2, 0.2))
    drive.fs.readdir("/Home")  # (File Explorer has the folder open)
    drive.server.offline = True
    drive.write_file("/Home/x.txt", b"x")
    time.sleep(0.6)
    job = drive.uploads.all()[0]
    assert job.status == "waiting" and "trying again" in job.error
    drive.server.offline = False
    drive.settle()
    assert job.status == DONE


def test_the_server_down_keeps_the_last_list(drive):
    drive.server.add_file("/Home", "a.txt", b"a")
    drive.tree.fresh = 0
    assert drive.fs.readdir("/Home")[2:] == ["a.txt"]
    drive.server.offline = True
    assert drive.fs.readdir("/Home")[2:] == ["a.txt"]


def test_free_space_is_shown(drive):
    drive.server.add_file("/Home", "a.bin", b"x" * 5000)
    st = drive.fs.statfs("/")
    assert st["f_blocks"] * st["f_bsize"] >= 10 * 1024 ** 4
    assert st["f_bfree"] < st["f_blocks"]


def test_the_piece_cache_drops_the_oldest_when_full(tmp_path):
    cache = BlockCache(str(tmp_path / "c"), 8 * BLOCK)
    for i in range(12):
        cache.put("f", 0, i, b"x" * BLOCK)
    assert cache.total <= 8 * BLOCK
    assert cache.get("f", 0, 0) is None and cache.get("f", 0, 11) is not None
    again = BlockCache(str(tmp_path / "c"), 8 * BLOCK)  # what's on disk is known after a restart
    assert again.total == cache.total
    assert CHAT  # (the fake channel id is shared with the server)


def test_an_old_folder_list_is_answered_at_once_and_fetched_again_behind(drive):
    drive.server.add_file("/Home", "a.txt", b"a")
    assert drive.fs.readdir("/Home")[2:] == ["a.txt"]
    drive.tree.fresh = 0  # it's old now
    drive.server.add_file("/Home", "b.txt", b"b")
    real = drive.server.list_all
    started, release = threading.Event(), threading.Event()

    def slow(path):
        started.set()
        release.wait(5)  # a big folder on a slow line
        return real(path)
    drive.server.list_all = slow
    t = time.monotonic()
    assert drive.fs.readdir("/Home")[2:] == ["a.txt"]  # the list it had, without waiting
    assert time.monotonic() - t < 1 and started.wait(2)
    release.set()
    drive.tree.fresh = 60
    assert _wait(lambda: sorted(drive.fs.readdir("/Home")[2:]) == ["a.txt", "b.txt"])


def test_a_list_fetched_before_a_change_here_doesnt_undo_it(drive):
    drive.server.add_file("/Home", "a.txt", b"a")
    drive.fs.readdir("/Home")
    drive.tree.fresh = 0
    real = drive.server.list_all
    release = threading.Event()

    def slow(path):
        out = real(path)  # fetched before the change below
        release.wait(5)
        return out
    drive.server.list_all = slow
    drive.fs.readdir("/Home")  # starts the fetch behind
    drive.tree.invalidate("/Home")  # a change made here meanwhile
    release.set()
    time.sleep(0.2)
    assert drive.tree.peek("/Home") is None  # the old fetch wasn't kept


def test_making_a_file_doesnt_hold_the_drive_while_the_list_comes(drive):
    real = drive.server.list_all
    entered, release = threading.Event(), threading.Event()

    def slow(path):
        entered.set()
        release.wait(5)
        return real(path)
    drive.server.list_all = slow
    t = threading.Thread(target=lambda: drive.write_file("/Home/new.txt", b"n"))
    t.start()
    assert entered.wait(2)
    got = drive.tree.lock.acquire(timeout=1)  # what every other request needs
    assert got
    drive.tree.lock.release()
    release.set()
    t.join(5)


def test_changing_a_file_on_telegram_fetches_it_without_holding_the_drive(drive):
    data = os.urandom(3 * BLOCK)
    drive.server.add_file("/Home", "doc.bin", data, part_size=50 * 1024 * 1024)
    drive.fs.readdir("/Home")
    real_copy = drive.reader.copy_to
    entered, release = threading.Event(), threading.Event()

    def slow(*a, **k):
        entered.set()
        release.wait(5)
        return real_copy(*a, **k)
    drive.reader.copy_to = slow
    box = {}
    t = threading.Thread(target=lambda: box.setdefault("fh", drive.fs.open("/Home/doc.bin", os.O_RDWR)))
    t.start()
    assert entered.wait(2)
    assert drive.tree.lock.acquire(timeout=1)  # File Explorer can still list and look meanwhile
    drive.tree.lock.release()
    release.set()
    t.join(5)
    fh = box["fh"]
    assert drive.fs.read("/Home/doc.bin", 100, 0, fh) == data[:100]
    drive.fs.release("/Home/doc.bin", fh)


def test_a_slow_request_is_written_to_the_log(drive, monkeypatch, caplog):
    import telestore_drive.fs as fsmod
    monkeypatch.setattr(fsmod, "SLOW_SECONDS", 0.0)
    monkeypatch.setattr(fsmod, "_slow_logged", {})
    with caplog.at_level("INFO", logger="telestore.fs"):
        drive.fs.readdir("/Home")
    assert any("File Explorer waited" in r.message and "readdir" in r.message for r in caplog.records)


def test_free_space_is_fetched_again_behind_when_old(drive):
    drive.fs.statfs("/")
    drive.fs._storage = (time.monotonic() - 3600, drive.fs._storage[1])
    real = drive.server.storage
    release = threading.Event()

    def slow():
        release.wait(5)
        return real()
    drive.server.storage = slow
    t = time.monotonic()
    drive.fs.statfs("/")
    assert time.monotonic() - t < 1  # answered with what it knew
    release.set()


def test_changes_in_another_folder_dont_stop_a_list_from_refreshing(drive):
    drive.server.add_file("/Home", "a.txt", b"a")
    drive.fs.readdir("/Home")
    drive.tree.fresh = 0
    drive.server.add_file("/Home", "b.txt", b"b")
    real = drive.server.list_all
    release = threading.Event()

    def slow(path):
        release.wait(5)
        return real(path)
    drive.server.list_all = slow
    drive.fs.readdir("/Home")  # starts the fetch behind
    drive.tree.invalidate("/Home/Other")  # an upload finishing somewhere else meanwhile
    release.set()
    assert _wait(lambda: "b.txt" in (drive.tree.peek("/Home") or {}))
