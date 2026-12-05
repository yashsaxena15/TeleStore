"""Phase 8: one file over several connections, with every piece retried until it's in."""

import asyncio
import io

import pytest
from pyrogram import errors as tg_errors
from pyrogram import raw

from telestore_drive import fast_upload as fu


class FakeSession:
    def __init__(self, log, fail=None, flood_once=False):
        self.log, self.fail, self.flood_once, self.stopped = log, fail or {}, flood_once, False
        self.busy = 0

    async def invoke(self, rpc, **_kw):
        self.busy += 1
        FakeSession.most = max(getattr(FakeSession, "most", 0), FakeSession.total() + 1)
        FakeSession.running += 1
        try:
            await asyncio.sleep(0.001)
            if self.flood_once:
                self.flood_once = False
                raise tg_errors.FloodWait(value=0)
            left = self.fail.get(rpc.file_part, 0)
            if left:
                self.fail[rpc.file_part] = left - 1
                raise ConnectionError("reset")
            self.log.append((rpc.file_part, rpc.file_total_parts, len(rpc.bytes), rpc.file_id))
            return True
        finally:
            FakeSession.running -= 1

    running = 0

    @classmethod
    def total(cls):
        return cls.running

    async def stop(self):
        self.stopped = True


class FakeClient:
    me = type("Me", (), {"is_premium": False})()

    def __init__(self):
        self.original_calls = []

    def rnd_id(self):
        return 777

    async def save_file(self, path, file_id=None, file_part=0, progress=None, progress_args=()):
        self.original_calls.append(path)
        return "original"


async def _no_wait(*_a, **_k):
    return None


def _run(data, sessions, **kw):
    made = iter(sessions)

    async def make():
        return next(made)
    return asyncio.run(fu.save_big_file(FakeClient(), io.BytesIO(data), len(data), "big.bin.part1",
                                        make_session=make, **kw))


def test_every_piece_once_and_in_the_right_place(monkeypatch):
    monkeypatch.setattr(fu, "PIECE", 1000)
    data = bytes(range(256)) * 40  # 10,240 bytes -> 11 pieces
    log = []
    sessions = [FakeSession(log) for _ in range(3)]
    result = _run(data, sessions, connections=3, per_connection=4)
    assert isinstance(result, raw.types.InputFileBig) and result.parts == 11 and result.id == 777
    assert sorted(p for p, *_ in log) == list(range(11))
    assert all(total == 11 and fid == 777 for _, total, _, fid in log)
    assert sum(n for _, _, n, _ in log) == len(data)
    assert all(s.stopped for s in sessions)


def test_many_pieces_at_once(monkeypatch):
    monkeypatch.setattr(fu, "PIECE", 100)
    FakeSession.most = 0
    log = []
    _run(b"x" * 10_000, [FakeSession(log) for _ in range(3)], connections=3, per_connection=4)
    assert FakeSession.most > 4  # more than the library's 4


def test_a_failed_piece_is_sent_again(monkeypatch):
    monkeypatch.setattr(fu, "PIECE", 1000)
    monkeypatch.setattr(fu.asyncio, "sleep", _fast_sleep())
    log = []
    _run(b"y" * 5000, [FakeSession(log, fail={2: 2}, flood_once=True)], connections=1, per_connection=2)
    assert sorted(p for p, *_ in log) == [0, 1, 2, 3, 4]


def test_a_piece_that_never_goes_fails_the_file(monkeypatch):
    monkeypatch.setattr(fu, "PIECE", 1000)
    monkeypatch.setattr(fu.asyncio, "sleep", _fast_sleep())
    with pytest.raises(fu.FastUploadError):
        _run(b"z" * 5000, [FakeSession([], fail={3: 99})], connections=1, per_connection=2)


def test_progress_goes_to_the_whole_size(monkeypatch):
    monkeypatch.setattr(fu, "PIECE", 1000)
    seen = []

    async def progress(cur, tot):
        seen.append((cur, tot))
    _run(b"p" * 2500, [FakeSession([])], connections=1, per_connection=1, progress=progress)
    assert seen[-1] == (2500, 2500) and len(seen) == 3


class TestInstall:
    def test_small_files_and_thumbnails_go_the_usual_way(self):
        client = FakeClient()
        fu.install(client)
        assert asyncio.run(client.save_file(io.BytesIO(b"small"))) == "original"
        assert len(client.original_calls) == 1

    def test_big_files_go_the_fast_way(self, monkeypatch):
        client = FakeClient()
        fu.install(client)
        called = []

        async def fast(c, fp, size, name, *a, **k):
            called.append(size)
            return "fast"
        monkeypatch.setattr(fu, "save_big_file", fast)
        big = io.BytesIO(b"b" * (fu.BIG + 1))
        assert asyncio.run(client.save_file(big)) == "fast" and called == [fu.BIG + 1]
        assert client.original_calls == []

    def test_any_problem_falls_back_to_the_usual_way(self, monkeypatch):
        client = FakeClient()
        fu.install(client)

        async def broken(*a, **k):
            raise fu.FastUploadError("nope")
        monkeypatch.setattr(fu, "save_big_file", broken)
        assert asyncio.run(client.save_file(io.BytesIO(b"b" * (fu.BIG + 1)))) == "original"

    def test_too_big_for_the_account(self, monkeypatch):
        client = FakeClient()
        fu.install(client)

        class Huge(io.RawIOBase):
            def seekable(self):
                return True

            def seek(self, off, whence=0):
                self.pos = 2001 * 1024 * 1024 if whence == io.SEEK_END else off
                return self.pos

            def tell(self):
                return self.pos
        with pytest.raises(ValueError, match="2000 MiB"):
            asyncio.run(client.save_file(Huge()))


def _fast_sleep():
    real = asyncio.sleep

    async def sleep(seconds, *a, **k):
        return await real(0)
    return sleep


def test_every_connection_failing_fails_the_file_instead_of_hanging(monkeypatch):
    # The audit's hang: with every worker gone, the reader waited forever on a full queue
    monkeypatch.setattr(fu, "PIECE", 100)
    monkeypatch.setattr(fu.asyncio, "sleep", _fast_sleep())
    fail_all = {i: 99 for i in range(200)}
    sessions = [FakeSession([], fail=dict(fail_all)) for _ in range(2)]

    async def go():
        made = iter(sessions)

        async def make():
            return next(made)
        return await asyncio.wait_for(fu.save_big_file(FakeClient(), io.BytesIO(b"q" * 20_000), 20_000, "f",
                                                       connections=2, per_connection=2, make_session=make), 10)
    with pytest.raises(fu.FastUploadError):
        asyncio.run(go())
    assert all(s.stopped for s in sessions)


def test_a_connection_that_cant_open_closes_the_ones_already_open(monkeypatch):
    opened = [FakeSession([])]

    async def go():
        calls = iter([opened[0], None])

        async def make():
            s = next(calls)
            if s is None:
                raise ConnectionError("can't connect")
            return s
        await fu.save_big_file(FakeClient(), io.BytesIO(b"x" * 10), 10, "f", connections=2, make_session=make)
    with pytest.raises(ConnectionError):
        asyncio.run(go())
    assert opened[0].stopped


def test_an_interrupted_upload_continues_with_only_the_missing_pieces(monkeypatch):
    monkeypatch.setattr(fu, "PIECE", 100)
    data = bytes(range(250)) * 4  # 1000 bytes -> 10 pieces
    saves = []
    resume = {"changed": lambda: saves.append(1)}
    first = []

    async def interrupted():
        made = iter([FakeSession(first)])

        async def make():
            return next(made)
        task = asyncio.ensure_future(fu.save_big_file(FakeClient(), io.BytesIO(data), len(data), "f", connections=1,
                                                      per_connection=1, make_session=make, resume=resume))
        while len(first) < 6:  # the PC shuts down (or Pause) part-way
            await asyncio.sleep(0.0005)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(interrupted())
    sent_before = sorted(p for p, *_ in first)
    assert resume["file_id"] == 777 and resume["total"] == 10 and sorted(resume["done"]) == sent_before
    assert saves  # each piece is noted for saving to disk

    class OtherId(FakeClient):
        def rnd_id(self):
            return 999  # a new upload would get a new id

    second = []

    async def go():
        made = iter([FakeSession(second)])

        async def make():
            return next(made)
        return await fu.save_big_file(OtherId(), io.BytesIO(data), len(data), "f", connections=1, per_connection=1,
                                      make_session=make, resume=resume)
    result = asyncio.run(go())
    assert result.id == 777  # the same upload as before
    assert sorted(p for p, *_ in second) == [i for i in range(10) if i not in sent_before]  # only what was missing
    assert all(fid == 777 for *_, fid in second)


def test_forget_starts_a_resumable_upload_over():
    resume = {"file_id": 5, "total": 3, "done": [0, 1]}
    fu.forget(resume)
    assert resume["file_id"] is None and resume["done"] == []


def test_the_gate_sends_fewer_after_a_wait_and_more_once_calm():
    g = fu.Gate(most=12, least=3)
    g.wait_asked(3)
    assert g.limit == 8
    g.wait_asked(3)  # the other pieces in flight hear the same wait: one cut only
    assert g.limit == 8
    for _ in range(fu.CALM_PIECES):
        g.ok()
    assert g.limit == 9
    for _ in range(20):
        g.quiet_at = 0
        g.wait_asked(1)
    assert g.limit == 3  # never below the least


def test_a_wait_from_telegram_slows_the_account_and_is_shown(monkeypatch):
    monkeypatch.setattr(fu, "PIECE", 1000)
    monkeypatch.setattr(fu.asyncio, "sleep", _fast_sleep())
    client, log, shown, asked = FakeClient(), [], [], []
    session = FakeSession(log, flood_once=True)
    real_invoke = session.invoke

    async def invoke(rpc, **kw):
        asked.append(kw)
        return await real_invoke(rpc)
    session.invoke = invoke

    async def go():
        fu.ON_WAIT.set(shown.append)

        async def make():
            return session
        return await fu.save_big_file(client, io.BytesIO(b"w" * 5000), 5000, "f", connections=1, per_connection=2,
                                      make_session=make)
    asyncio.run(go())
    assert sorted(p for p, *_ in log) == [0, 1, 2, 3, 4]
    assert shown == ["Telegram asks to wait 0 s"]
    assert client._telestore_gate.limit < fu.ACCOUNT_MOST
    assert all(kw.get("sleep_threshold") == 0 and kw.get("retries") == 0 for kw in asked)


def test_a_network_problem_doesnt_start_the_file_over_the_slow_way(monkeypatch):
    client = FakeClient()
    fu.install(client)

    async def offline(*a, **k):
        raise fu.FastUploadError("A piece couldn't be sent") from ConnectionError("no network")
    monkeypatch.setattr(fu, "save_big_file", offline)
    resume = {"file_id": 5, "total": 3, "done": [0, 1]}

    async def go():
        fu.RESUME.set(resume)
        await client.save_file(io.BytesIO(b"b" * (fu.BIG + 1)))
    with pytest.raises(fu.FastUploadError):
        asyncio.run(go())
    assert client.original_calls == [] and resume["done"] == [0, 1]  # the pieces sent are kept


def test_a_resumed_upload_reports_where_it_starts_and_never_goes_back(monkeypatch):
    monkeypatch.setattr(fu, "PIECE", 100)
    seen = []

    async def progress(cur, tot):
        seen.append(cur)
    resume = {"file_id": 777, "total": 10, "done": [0, 1, 2, 3, 5, 6]}
    _run(b"r" * 1000, [FakeSession([])], connections=1, per_connection=1, progress=progress, resume=resume)
    assert seen[0] == 600 and seen == sorted(seen) and seen[-1] == 1000
