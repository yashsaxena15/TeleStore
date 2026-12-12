"""Reading files from Telegram several pieces at once, in order, with retries and the fallbacks."""

import asyncio
import random
from types import SimpleNamespace

import pytest
from pyrogram import errors as tg_errors
from pyrogram import raw
from pyrogram.file_id import FileId, FileType

from telestore_drive import fast_download as fd

DATA = random.Random(1).randbytes(int(fd.CHUNK * 3.5))


def _message():
    fid = FileId(file_type=FileType.DOCUMENT, dc_id=4, media_id=1, access_hash=2, file_reference=b"ref").encode()
    return SimpleNamespace(document=SimpleNamespace(file_id=fid))


class _Session:
    def __init__(self, behaviour=None):
        self.asked, self.in_flight, self.most = [], 0, 0
        self.behaviour = behaviour or (lambda req: None)

    async def invoke(self, req, **_kw):
        self.asked.append(req.offset)
        self.in_flight += 1
        self.most = max(self.most, self.in_flight)
        try:
            await asyncio.sleep(random.random() / 200)  # pieces come back out of order
            special = self.behaviour(req)
            if special is not None:
                return special
            return raw.types.upload.File(type=raw.types.storage.FilePartial(), mtime=0,
                                         bytes=DATA[req.offset:req.offset + req.limit])
        finally:
            self.in_flight -= 1


def _reader(session, **kw):
    r = fd.FastReader(client=None, **kw)

    async def one(dc_id, avoid=frozenset()):
        assert dc_id == 4
        return session
    r._session = one
    return r


async def _all(reader, start, end):
    return b"".join([p async for p in reader.read(_message(), start, end)])


def test_reads_any_range_in_order_several_pieces_at_once():
    s = _Session()
    r = _reader(s, window=4)
    assert asyncio.run(_all(r, 0, len(DATA) - 1)) == DATA
    assert asyncio.run(_all(r, 123, fd.CHUNK * 2 + 77)) == DATA[123:fd.CHUNK * 2 + 78]
    assert asyncio.run(_all(r, len(DATA) - 10, len(DATA) - 1)) == DATA[-10:]
    assert s.most > 1  # several pieces were asked for at once
    assert all(off % fd.CHUNK == 0 for off in s.asked)


def test_a_failed_piece_is_tried_again(monkeypatch):
    monkeypatch.setattr(fd.asyncio, "sleep", _no_wait())
    tries = {"n": 0}

    def flaky(req):
        if req.offset == fd.CHUNK and tries["n"] < 2:
            tries["n"] += 1
            raise RuntimeError("connection reset")
    assert asyncio.run(_all(_reader(_Session(flaky)), 0, len(DATA) - 1)) == DATA


def _no_wait():
    real = asyncio.sleep

    async def short(delay, *a, **k):
        await real(0)
    return short


def test_cdn_files_go_the_usual_way():
    redirect = raw.types.upload.FileCdnRedirect(dc_id=1, file_token=b"t", encryption_key=b"k", encryption_iv=b"i",
                                                file_hashes=[])
    with pytest.raises(fd.Unsupported):
        asyncio.run(_all(_reader(_Session(lambda req: redirect)), 0, 10))


def test_an_old_file_reference_asks_for_the_message_again():
    def expired(req):
        raise tg_errors.FileReferenceExpired()
    with pytest.raises(fd.ReferenceExpired):
        asyncio.run(_all(_reader(_Session(expired)), 0, 10))


def test_stopping_early_cancels_the_pieces_ahead():
    s = _Session()
    r = _reader(s, window=3)

    async def first_only():
        async for piece in r.read(_message(), 0, len(DATA) - 1):
            return piece
    assert asyncio.run(first_only()) == DATA[:fd.CHUNK]


def test_a_connection_that_stops_answering_is_given_up_on_and_the_piece_fetched_again(monkeypatch):
    monkeypatch.setattr(fd, "DEAD_AFTER", 0.1)
    monkeypatch.setattr(fd, "CHECK_EVERY", 0.02)
    hung = {"n": 0}
    s = _Session()
    real_invoke = s.invoke

    async def invoke(req, **kw):
        assert kw.get("retries") == 0  # not the library's minutes of retries on a dead connection
        if req.offset == fd.CHUNK and hung["n"] == 0:
            hung["n"] += 1
            await asyncio.Event().wait()  # never answers
        return await real_invoke(req, **kw)
    s.invoke = invoke
    dropped = []
    r = _reader(s, window=1)  # one piece at a time: nothing else comes back on the connection meanwhile

    async def drop(dc_id, session):
        dropped.append(session)
    r._drop = drop
    assert asyncio.run(_all(r, 0, len(DATA) - 1)) == DATA
    assert dropped == [s]  # a fresh connection is opened for the next try


def test_a_network_drop_is_waited_out_but_other_errors_are_not(monkeypatch):
    monkeypatch.setattr(fd.asyncio, "sleep", _no_wait())
    down = {"n": 0}

    def offline(req):
        if req.offset == 0 and down["n"] < fd.ATTEMPTS + 3:  # more tries than ATTEMPTS: within PATIENCE
            down["n"] += 1
            raise ConnectionError("The network location cannot be reached")
    assert asyncio.run(_all(_reader(_Session(offline)), 0, len(DATA) - 1)) == DATA

    def refused(req):
        raise RuntimeError("FILE_ID_INVALID")
    with pytest.raises(RuntimeError):
        asyncio.run(_all(_reader(_Session(refused)), 0, 10))


def test_a_slow_piece_on_a_connection_that_keeps_answering_is_waited_for(monkeypatch):
    # What 1.0.20 got wrong: Telegram serving a free account slowly made pieces take over 15 s, and
    # each such piece closed its connection (losing the other pieces on it) and was asked for again
    monkeypatch.setattr(fd, "DEAD_AFTER", 0.15)
    monkeypatch.setattr(fd, "CHECK_EVERY", 0.02)
    s = _Session()
    real_invoke = s.invoke
    asked = []

    async def invoke(req, **kw):
        asked.append(req.offset)
        if req.offset == 0:
            await asyncio.sleep(0.5)  # well over DEAD_AFTER, while the other pieces keep coming back
        else:
            await asyncio.sleep(0.03)
        return await real_invoke(req, **kw)
    s.invoke = invoke
    dropped = []
    r = _reader(s, window=4)

    async def drop(dc_id, session):
        dropped.append(session)
    r._drop = drop

    async def go():
        stop = asyncio.Event()

        async def others():  # other reads keep the connection busy (and answering) meanwhile
            while not stop.is_set():
                assert await _all(r, fd.CHUNK, 2 * fd.CHUNK - 1) == DATA[fd.CHUNK:2 * fd.CHUNK]
        busy = asyncio.ensure_future(others())
        first = await _all(r, 0, fd.CHUNK - 1)
        stop.set()
        await busy
        return first
    assert asyncio.run(go()) == DATA[:fd.CHUNK]
    assert dropped == [] and asked.count(0) == 1  # not closed, not asked for twice


def test_a_piece_that_never_comes_back_is_asked_again_on_the_same_connection(monkeypatch):
    monkeypatch.setattr(fd, "SLOW_PIECE", 0.2)
    monkeypatch.setattr(fd, "CHECK_EVERY", 0.02)
    s = _Session()
    real_invoke = s.invoke
    lost = {"n": 0}

    async def invoke(req, **kw):
        if req.offset == 0 and lost["n"] == 0:
            lost["n"] += 1
            await asyncio.Event().wait()  # this one answer never comes
        return await real_invoke(req, **kw)
    s.invoke = invoke
    dropped = []
    r = _reader(s, window=1)
    r.heard[id(s)] = 10 ** 9  # the connection keeps answering

    async def drop(dc_id, session):
        dropped.append(session)
    r._drop = drop
    assert asyncio.run(_all(r, 0, 10)) == DATA[:11]
    assert dropped == []


class _Storage:
    async def dc_id(self):
        return 2

    async def test_mode(self):
        return False

    async def auth_key(self):
        return b"home-key"


class _Client:
    storage = _Storage()

    def __init__(self):
        self.exports = 0

    async def invoke(self, req):
        self.exports += 1
        return SimpleNamespace(id=1, bytes=b"login")


def _fake_sessions(monkeypatch, keys_made):
    opened = []

    class Session:
        def __init__(self, client, dc_id, key, test, is_media=False):
            self.dc_id, self.key, self.imports = dc_id, key, 0
            opened.append(self)

        async def start(self):
            pass

        async def stop(self):
            pass

        async def invoke(self, req, **kw):
            if isinstance(req, raw.functions.auth.ImportAuthorization):
                self.imports += 1
                return True
            return raw.types.upload.File(type=raw.types.storage.FilePartial(), mtime=0,
                                         bytes=DATA[req.offset:req.offset + req.limit])

    class Auth:
        def __init__(self, client, dc_id, test):
            self.dc_id = dc_id

        async def create(self):
            keys_made.append(self.dc_id)
            return f"key-{self.dc_id}".encode()
    monkeypatch.setattr(fd, "Session", Session)
    monkeypatch.setattr(fd, "Auth", Auth)
    return opened


def test_another_data_centre_gets_its_key_and_login_once_for_every_connection(monkeypatch):
    # Pyrogram made a new key (and login) for every connection to another data centre: seconds each
    keys_made = []
    opened = _fake_sessions(monkeypatch, keys_made)
    client = _Client()
    r = fd.FastReader(client, connections=8)

    async def go():
        for _ in range(8):
            session = await r._session(4)  # the file's data centre (the account's own is 2)
            r.load[id(session)] = 1  # busy: the next piece gets a connection of its own
    asyncio.run(go())
    assert len(opened) == 8 and keys_made == [4]  # one key for all eight
    assert client.exports == 1 and sum(s.imports for s in opened) == 1
    assert all(s.key == b"key-4" for s in opened)


def test_the_accounts_own_data_centre_needs_no_new_key(monkeypatch):
    keys_made = []
    opened = _fake_sessions(monkeypatch, keys_made)
    r = fd.FastReader(_Client(), connections=3)

    async def go():
        for _ in range(3):
            await r._session(2)
    asyncio.run(go())
    assert keys_made == [] and all(s.key == b"home-key" for s in opened)


def test_reads_use_eight_connections_by_default():
    assert fd.FastReader(None).connections == 8


def test_a_wait_from_telegram_sends_fewer_pieces_at_once(monkeypatch):
    monkeypatch.setattr(fd.asyncio, "sleep", _no_wait())
    waited = {"n": 0}

    def flood(req):
        if req.offset == fd.CHUNK and not waited["n"]:
            waited["n"] = 1
            raise tg_errors.FloodPremiumWait(value=2)  # how Telegram slows a free account's downloads
    r = _reader(_Session(flood))
    before = r.gate.limit
    assert asyncio.run(_all(r, 0, len(DATA) - 1)) == DATA
    assert r.gate.limit < before


def test_one_piece_on_its_own(monkeypatch):
    r = _reader(_Session())
    assert asyncio.run(r.piece(_message(), 2)) == DATA[2 * fd.CHUNK:3 * fd.CHUNK]
    assert asyncio.run(r.piece(_message(), 3)) == DATA[3 * fd.CHUNK:]  # the last, shorter
