"""Uploads grouped by folder, pausing, resuming after a restart, and the cache folder."""

import os
import time

from fakes import FakeServer, FakeTelegram
from test_drive import Drive

from telestore_drive.settings import Settings
from telestore_drive.uploads import DONE, FAILED, GONE, PAUSED, UPLOADING, Job, Uploads, eta_text, group_stats


def test_a_folder_copied_in_is_one_group_and_loose_files_are_another(tmp_path):
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    d.fs.mkdir("/Home/Trip", 0o755)
    d.fs.readdir("/Home/Trip")
    d.fs.mkdir("/Home/Trip/Day 1", 0o755)
    d.write_file("/Home/Trip/a.jpg", b"a" * 10)
    d.write_file("/Home/Trip/Day 1/b.jpg", b"b" * 20)
    d.write_file("/Home/loose1.txt", b"1")
    d.write_file("/Home/loose2.txt", b"22")
    groups = {g["name"]: g for g in group_stats(d.uploads.all())}
    trip = groups["Trip"]
    assert trip["folder"] and trip["files"] == 2 and trip["size"] == 30
    assert groups["Home"]["files"] == 2 and not groups["Home"]["folder"]
    d.uploads.set_telegram_ready(True)
    d.settle()
    assert all(g["state"] == DONE for g in group_stats(d.uploads.all()))
    d.close()


def test_new_folder_then_its_name_keeps_the_group(tmp_path):
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    d.fs.mkdir("/Home/New folder", 0o755)
    d.fs.readdir("/Home")
    d.fs.rename("/Home/New folder", "/Home/Photos")
    d.fs.readdir("/Home/Photos")
    d.write_file("/Home/Photos/x.jpg", b"x")
    (g,) = group_stats(d.uploads.all())
    assert g["name"] == "Photos" and g["folder"]
    d.close()


def test_pause_and_resume_a_group(tmp_path):
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    d.write_file("/Home/a.txt", b"a")
    d.write_file("/Home/b.txt", b"b")
    ids = [j.id for j in d.uploads.all()]
    d.uploads.pause(ids)
    d.uploads.set_telegram_ready(True)
    time.sleep(0.5)
    assert {j.status for j in d.uploads.all()} == {PAUSED}
    assert group_stats(d.uploads.all())[0]["state"] == PAUSED
    d.uploads.resume_jobs(ids)
    d.settle()
    assert d.server.at("/Home/a.txt") and d.server.at("/Home/b.txt")
    d.close()


def test_cancel_takes_the_files_off_the_drive(tmp_path):
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    d.write_file("/Home/a.txt", b"a")
    d.fs.cancel_jobs([j.id for j in d.uploads.all()])
    assert d.uploads.all() == [] and "a.txt" not in d.fs.readdir("/Home")
    d.close()


def test_a_cancelled_upload_leaves_no_copy_behind(tmp_path):
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    d.write_file("/Home/a.txt", b"a")
    (job,) = d.uploads.all()
    d.fs.by_job.pop(job.id)  # the drive doesn't hold it (e.g. it came from the list on disk)
    d.fs.cancel_jobs([job.id])
    assert not os.path.exists(job.local) and os.listdir(d.fs.staging) == []
    d.close()


def test_uploads_keep_starting_after_the_list_fails_to_save(tmp_path):
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    real = d.uploads.save_now
    calls = []

    def broken():
        calls.append(1)
        if len(calls) == 1:
            raise TypeError("boom")
        real()

    d.uploads.save_now = broken
    d.write_file("/Home/a.txt", b"a")
    deadline = time.time() + 5
    while not calls and time.time() < deadline:
        time.sleep(0.05)
    d.uploads.set_telegram_ready(True)
    d.settle()
    assert calls and [j.status for j in d.uploads.all()] == [DONE]
    d.close()


def test_half_sent_parts_are_kept_across_a_restart(tmp_path):
    tg = FakeTelegram()
    server = FakeServer(tg)
    path = str(tmp_path / "uploads.json")
    up = Uploads(server, tg, None, path)
    job = up.add(str(tmp_path / "f"), "/Home", "big.bin", 10)
    job.status = "uploading"
    # What the upload itself puts there: the queue's own method (copying it used to crash the save)
    job.resume["1"] = {"file_id": 42, "total": 9, "done": [0, 1, 2], "changed": up._changed}
    up.save_now()
    again = Uploads(server, tg, None, path)
    (loaded,) = again.all()
    assert loaded.status == "waiting"  # the PC stopped during it: it carries on
    assert loaded.resume == {"1": {"file_id": 42, "total": 9, "done": [0, 1, 2]}}


def test_time_left_reads_well():
    assert eta_text(30) == "less than a minute left"
    assert eta_text(600) == "about 11 min left"
    assert eta_text(2 * 3600 + 300) == "about 2 h 5 min left"
    assert eta_text(0) == ""


def test_group_counts_and_sizes():
    jobs = [Job("l", "/Home/T", "a", 100, group="g", group_name="T", group_root="/Home/T", status=DONE),
            Job("l", "/Home/T", "b", 300, group="g", group_name="T", group_root="/Home/T", sent=150, speed=50.0,
                status="uploading")]
    (g,) = group_stats(jobs)
    assert (g["files"], g["done"], g["size"], g["sent"], g["state"]) == (2, 1, 400, 250, "uploading")


def test_changing_the_cache_folder_moves_waiting_uploads(tmp_path, monkeypatch):
    from telestore_drive import service as svc
    old, new = tmp_path / "old", tmp_path / "new"
    settings = Settings(cache_folder=str(old))
    first = svc.DriveService(FakeServer(FakeTelegram()), settings, 1, "h")
    first._move_cache()
    staged = os.path.join(first.staging, "abc")
    os.makedirs(first.staging, exist_ok=True)
    with open(staged, "wb") as f:
        f.write(b"waiting")
    first.uploads.add(staged, "/Home", "w.txt", 7)
    first.uploads.save_now()
    first.cache.put("f1", 0, 0, b"piece")
    first.bg.stop()

    settings.cache_folder = str(new)
    second = svc.DriveService(FakeServer(FakeTelegram()), settings, 1, "h")
    second._move_cache()
    (job,) = second.uploads.all()
    assert job.local.startswith(str(new)) and open(job.local, "rb").read() == b"waiting"
    assert not os.path.exists(old / "blocks") and not os.path.exists(staged)
    assert settings.cache_folder_used == str(new)
    second.bg.stop()


def test_a_cache_folder_that_cant_be_used_falls_back_for_now(tmp_path):
    from telestore_drive import service as svc
    blocker = tmp_path / "file"
    blocker.write_text("x")
    folder, problem = svc.choose_cache_folder(str(blocker / "sub"))
    assert problem and folder != str(blocker / "sub")


def test_a_resumed_part_doesnt_wait_for_the_speed_cap(tmp_path):
    # The first report of a part is what went before (here all of it): with a 1 KB/s cap the old code
    # waited 100 s for it before sending anything
    d = Drive(tmp_path)
    d.uploads.set_speed_limit(1)
    d.write_file("/Home/a.bin", b"a" * 100_000)
    d.settle(5)
    d.close()


def test_no_speed_is_shown_once_nothing_moves():
    job = Job(local="x", dest="/Home", name="a", size=10, status=UPLOADING, speed=5000.0)
    job.moved = time.time()
    assert job.live_speed() == 5000.0
    job.moved = time.time() - 30  # a wait, or a lost connection
    assert job.live_speed() == 0.0
    assert group_stats([job])[0]["speed"] == 0.0


def test_a_copy_that_is_gone_says_to_copy_the_file_again(tmp_path):
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    d.write_file("/Home/a.txt", b"a")
    (job,) = d.uploads.all()
    os.remove(job.local)
    d.uploads.set_telegram_ready(True)
    deadline = time.time() + 5
    while job.status != FAILED and time.time() < deadline:
        time.sleep(0.05)
    assert job.status == FAILED and job.error == GONE  # not tried again and again
    d.close()


def test_stopping_an_upload_without_waiting_takes_it_off_at_once(tmp_path):
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    d.write_file("/Home/a.txt", b"a")
    (job,) = d.uploads.all()
    t = time.monotonic()
    d.uploads.cancel(job.id, wait=False)
    assert time.monotonic() - t < 0.5 and d.uploads.all() == []
    d.uploads.set_telegram_ready(True)
    time.sleep(0.3)
    assert d.tg.sent == []  # it never started
    d.close()
