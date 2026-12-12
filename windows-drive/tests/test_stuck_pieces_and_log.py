"""Stuck pieces asked for again elsewhere, slow connections replaced, urgent pieces first, peeks kept
small, and the log: its noise left out, and read back for Settings → Log."""

import asyncio
import logging
import os
import time
from types import SimpleNamespace

import pytest
from pyrogram import raw

from telestore_drive import fast_download as fd
from telestore_drive import logs
from telestore_drive.api import POOL, TeleStoreApi
from telestore_drive.fast_upload import Gate
from test_drive import drive  # noqa: F401  (the fixture)
from test_fast_download import DATA, _all

BLOCK = fd.CHUNK


class _Conn:
    """A connection: answers every piece, except the ones [stuck] says never come back on it."""

    def __init__(self, name, stuck=lambda offset: False):
        self.name, self.stuck, self.asked, self.stopped = name, stuck, [], False

    async def invoke(self, req, **_kw):
        self.asked.append(req.offset)
        if self.stuck(req.offset):
            await asyncio.Event().wait()  # Telegram never answers this one here
        await asyncio.sleep(0.001)
        return raw.types.upload.File(type=raw.types.storage.FilePartial(), mtime=0,
                                     bytes=DATA[req.offset:req.offset + req.limit])

    async def stop(self):
        self.stopped = True


def _quick(monkeypatch):
    monkeypatch.setattr(fd, "HEDGE_MIN", 0.05)
    monkeypatch.setattr(fd, "HEDGE_MAX", 0.05)
    monkeypatch.setattr(fd, "CHECK_EVERY", 0.01)


def _reader_on(*conns, **kw):
    r = fd.FastReader(client=None, connections=len(conns), **kw)
    r.pools[4] = list(conns)
    return r


def test_a_stuck_piece_is_asked_for_again_on_another_connection_and_the_first_answer_wins(monkeypatch):
    # Telegram left a few pieces unanswered for 90 s while answering others: a copy stood still that long
    _quick(monkeypatch)
    slow = _Conn("slow", stuck=lambda offset: offset == BLOCK)
    fast = _Conn("fast")
    r = _reader_on(slow, fast)
    started = time.monotonic()
    assert asyncio.run(_all(r, 0, len(DATA) - 1)) == DATA
    assert time.monotonic() - started < 2  # not the 20 s (or 90 s) it waited before
    assert BLOCK in slow.asked and BLOCK in fast.asked
    assert r.stats["hedged"] >= 1 and r.stats["hedge_won"] >= 1
    assert r.hedging == 0  # every extra ask is accounted for


def test_a_piece_answered_in_the_usual_time_is_asked_for_once(monkeypatch):
    monkeypatch.setattr(fd, "HEDGE_MIN", 5)
    a, b = _Conn("a"), _Conn("b")
    r = _reader_on(a, b)
    assert asyncio.run(_all(r, 0, len(DATA) - 1)) == DATA
    assert sorted(a.asked + b.asked) == [i * BLOCK for i in range(4)]
    assert r.stats["hedged"] == 0


def test_a_connection_that_keeps_being_the_slow_one_is_replaced(monkeypatch):
    monkeypatch.setattr(fd, "RETIRE_WAIT", 0.2)
    a, b = _Conn("a"), _Conn("b")
    r = _reader_on(a, b)

    async def go():
        r._strike(4, a)
        assert a in r.pools[4]  # once may be bad luck
        r._strike(4, a)
        assert a not in r.pools[4] and b in r.pools[4]  # twice in a minute: no new pieces on it
        await asyncio.gather(*r.retiring)
    asyncio.run(go())
    assert a.stopped and not b.stopped and r.stats["retired"] == 1


def test_new_pieces_go_to_the_least_busy_connection():
    a, b = _Conn("a"), _Conn("b")
    r = _reader_on(a, b)
    r.load[id(a)] = 3

    async def go():
        return await r._session(4), await r._session(4, avoid={id(b)})
    least, other = asyncio.run(go())
    assert least is b and other is a


def test_a_piece_someone_waits_for_goes_ahead_of_read_ahead():
    gate = Gate(most=8, least=2, doing="asking for", reserve=4)

    async def go():
        for _ in range(4):
            await gate.enter()  # read-ahead fills what it may
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(gate.enter(), 0.2)  # more read-ahead waits...
        await asyncio.wait_for(gate.enter(urgent=True), 0.2)  # ...but what File Explorer waits for goes
    asyncio.run(go())
    assert gate.busy == 5


def test_uploads_keep_every_place_of_their_gate():
    gate = Gate(most=4, least=1)

    async def go():
        for _ in range(4):
            await asyncio.wait_for(gate.enter(), 0.2)
    asyncio.run(go())


def test_a_line_in_the_log_says_how_fast_pieces_came(monkeypatch, caplog):
    monkeypatch.setattr(fd, "REPORT_EVERY", 0)
    r = _reader_on(_Conn("a"))
    r._reset_stats()
    with caplog.at_level(logging.INFO, logger="telestore.fast_download"):
        asyncio.run(_all(r, 0, len(DATA) - 1))
    line = next(m for m in caplog.messages if m.startswith("From Telegram:"))
    assert "MB/s" in line and "data centre 4" in line


def test_a_peek_at_the_start_of_a_big_file_brings_only_a_few_blocks(drive):  # noqa: F811 (the fixture)
    # File Explorer reads the start of every video in a folder it shows: each pulled 8 MB before
    data = os.urandom(3 * 1024 * 1024)
    drive.server.add_file("/Home", "big.mp4", data * 8)
    fh = drive.fs.open("/Home/big.mp4", os.O_RDONLY)
    assert drive.fs.read("/Home/big.mp4", 65536, 0, fh) == data[:65536]
    time.sleep(0.5)
    drive.fs.release("/Home/big.mp4", fh)
    assert len(drive.tg.pieces) <= 3


def test_the_same_problem_is_reported_once_in_a_while(drive, caplog):  # noqa: F811 (the fixture)
    with caplog.at_level(logging.WARNING, logger="telestore.fs"):
        for _ in range(5):
            drive.fs._problem("Couldn't read x.mkv from Telegram: gone")
        drive.fs._problem("Something else")
    assert caplog.messages == ["Couldn't read x.mkv from Telegram: gone", "Something else"]


def test_a_message_without_its_file_isnt_asked_for_again_and_again():
    from telestore_drive import telegram as tg

    class Client:
        asked = 0

        async def get_messages(self, chat, message):
            Client.asked += 1
            return SimpleNamespace(empty=False)  # the message is there, its file isn't
    account = tg.TelegramAccount(1, "h")
    account.client = Client()
    account.known_chats.add(-100)

    async def go():
        for _ in range(4):
            with pytest.raises(tg.TelegramError) as e:
                await account._message(-100, 7)
            assert "no file in it" in str(e.value)
    asyncio.run(go())
    assert Client.asked == 1


def test_many_folders_at_once_have_room_on_the_server_connection():
    api = TeleStoreApi("https://example.invalid")
    assert api.http.get_adapter("https://example.invalid/files")._pool_maxsize == POOL >= 32


# ── The log ──
def _record(name, text, exc=None):
    return logging.LogRecord(name, logging.ERROR, __file__, 1, text, None, exc)


def test_the_noise_of_a_dropped_connection_stays_out_of_the_log():
    noise = logs.Noise()
    assert not noise.filter(_record("asyncio", "socket.send() raised exception."))
    trace = ("Task exception was never retrieved\nfuture: <Task finished coro=<Session.recv_worker() "
             "done, defined at pyrogram\\session\\session.py:307>>")
    assert not noise.filter(_record("asyncio", trace))
    assert noise.filter(_record("asyncio", "Task exception was never retrieved\nfuture: <Task coro=<mine()>>"))
    assert noise.filter(_record("telestore.reader", "socket.send() raised exception."))


def _write_log(home, lines, name="drive.log"):
    os.makedirs(home, exist_ok=True)
    with open(os.path.join(home, name), "w", encoding="utf-8") as f:
        f.write("".join(line + "\n" for line in lines))


def test_the_last_minutes_of_the_log_keep_their_tracebacks(home):
    old = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(time.time() - 3600))
    new = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(time.time() - 60))
    _write_log(home, [f"{old},000 [INFO] a: an hour ago", f"{new},000 [ERROR] b: just now",
                      "Traceback (most recent call last):", "ValueError: x"])
    text = logs.since(30)
    assert "an hour ago" not in text
    assert "just now" in text and "ValueError: x" in text


def test_the_whole_log_goes_out_oldest_first(home, tmp_path):
    _write_log(home, ["older"], "drive.log.1")
    _write_log(home, ["newest"])
    size = logs.bundle(str(tmp_path / "out.txt"))
    data = (tmp_path / "out.txt").read_bytes()  # (bytes: Windows writes a log's lines with \r\n)
    assert size == len(data) and data.index(b"older") < data.index(b"newest")
    assert logs.read_tail(1024).splitlines() == ["older", "newest"]


def test_the_log_window_finds_lines_and_problems():
    from telestore_drive.ui.logview import keep_lines
    text = "a [INFO] fine\nb [WARNING] Piece 3 failed\nc [INFO] Streamed 40 MB of film.mkv"
    assert keep_lines(text, "FILM", False) == "c [INFO] Streamed 40 MB of film.mkv"
    assert keep_lines(text, "", True) == "b [WARNING] Piece 3 failed"
    assert keep_lines(text, "", False) == text


def test_send_to_telestore_uploads_the_log_into_its_folder(home, tmp_path):
    from telestore_drive import service as sv
    _write_log(home, ["a line"])
    made, added, invalid = [], [], []
    s = object.__new__(sv.DriveService)
    s.telegram = "connected"
    s.staging = str(tmp_path / "staging")
    s.api = SimpleNamespace(create_folder=lambda name, parent: made.append((name, parent)))
    s.tree = SimpleNamespace(invalidate=lambda *k: invalid.extend(k))
    s.uploads = SimpleNamespace(add=lambda local, dest, name, size: added.append((local, dest, name, size)))
    text = s.send_logs()
    assert "Uploading" in text and made == [("TeleStore Drive Logs", "/Home")]
    local, dest, name, size = added[0]
    assert dest == "/Home/TeleStore Drive Logs" and name.startswith("drive-log ") and name.endswith(".txt")
    assert os.path.getsize(local) == size and "a line" in open(local).read()
    # Once it's up, its copy on this PC goes
    s.fs = SimpleNamespace(uploaded=lambda job, file: None)
    s._uploaded(SimpleNamespace(dest=dest, local=local), {"id": "f1"})
    assert not os.path.exists(local)


def test_read_ahead_that_the_reader_catches_up_with_goes_ahead_too():
    gate = Gate(most=4, least=1, doing="asking for", reserve=2)
    caught_up = {"now": False}

    async def go():
        await gate.enter()
        await gate.enter()  # read-ahead has what it may
        waiting = asyncio.ensure_future(gate.enter(lambda: caught_up["now"]))
        await asyncio.sleep(0.1)
        assert not waiting.done()
        caught_up["now"] = True  # File Explorer got to that block
        await asyncio.wait_for(waiting, 0.5)
    asyncio.run(go())


def test_when_every_connection_is_slow_they_arent_all_replaced_at_once():
    conns = [_Conn(str(n)) for n in range(4)]
    r = _reader_on(*conns)

    async def go():
        for c in conns:
            r._strike(4, c)
            r._strike(4, c)
        await asyncio.gather(*r.retiring)
    asyncio.run(go())
    assert r.stats["retired"] == 1 and len(r.pools[4]) == 3
