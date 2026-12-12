"""Faster reading of files from Telegram, the way Telegram's own apps do it.

Telegram hands a file out only in pieces (upload.getFile, at most 1 MB each). Its client library
(Pyrogram) reads them one after another, over a brand-new connection for every read, and makes a new
key and login for every connection to another data centre: from a PC that comes to 1-2 MB/s whatever
the line. Telegram Desktop instead keeps several connections open per data centre, keeps many pieces
in flight on them, and makes the key for another data centre once.

This does the same: up to [connections] connections per data centre, kept open; the key (and login)
for another data centre made once and used by every connection to it; and one Gate for every read
together, which lets more pieces go at once while Telegram is happy and fewer after it asks to wait.
piece() gets one piece (reader.py keeps a file streaming with it); read() a range, several pieces at
once, handed back in order. Anything this can't read (a file served from Telegram's CDN) raises
Unsupported, and the caller reads it the library's way.

Stuck pieces: now and then Telegram doesn't answer some pieces for a long time while it answers
others on the same connection. Waiting for them held a copy up for up to a minute and a half, so a
piece that takes much longer than pieces usually do (HEDGE_FACTOR x the usual time, at least
HEDGE_MIN seconds) is asked for again on another connection, and whichever answer comes first is
used. A connection that keeps being the slow one is retired: it takes no new pieces, and closes once
the ones on it are back. New pieces go to the connection with the fewest on it.

A connection counts as broken when nothing at all has come back on it for DEAD_AFTER seconds; then
it's closed and the piece asked for on a fresh one. While the network is down a piece keeps being
tried for PATIENCE seconds, so a short drop of the internet only pauses a copy.

Every minute that pieces came, one line in the log says how fast and what went wrong (see _report).
"""

import asyncio
import logging
import statistics
import time
from collections import deque
from typing import AsyncIterator, Dict, List, Optional, Set

from pyrogram import raw
from pyrogram import errors as tg_errors
from pyrogram.file_id import FileId, FileType
from pyrogram.session import Auth, Session

from telestore_drive.fast_upload import Gate

log = logging.getLogger("telestore.fast_download")
CHUNK = 1024 * 1024  # Telegram's largest piece; offsets stay multiples of it
ATTEMPTS = 5
CONNECTIONS = 8  # per data centre
MOST_IN_FLIGHT = 32  # pieces asked for at once by every read together, at most...
LEAST_IN_FLIGHT = 4  # ...and at least, after Telegram asks to wait
URGENT_RESERVE = 8  # of those, places kept for pieces someone is waiting for right now
DEAD_AFTER = 20  # seconds with nothing back on a connection before it counts as broken
CHECK_EVERY = 0.5
SLOW_PIECE = 60  # one ask still not back after this is given up (its connection stays open)
PIECE_LIMIT = 600  # the library's own time limit for one piece (the checks above come first)
OPEN_TIMEOUT = 30
PATIENCE = 120  # seconds a piece keeps being tried while the network is down
HEDGE_FACTOR = 3  # a piece taking this many times the usual time is asked for again elsewhere...
HEDGE_MIN = 4.0  # ...but never sooner than this...
HEDGE_MAX = 15.0  # ...nor later than this
HEDGE_FIRST = 6.0  # the usual time, until enough pieces have come to know it
HEDGES = 2  # extra asks for one piece, at most
HEDGE_BUDGET = 8  # extra asks on the way at once, for every read together
SAMPLES = 64  # recent piece times the usual time is worked out from
STRIKES = 2  # a connection that was the slow one this many times...
STRIKE_SECONDS = 60  # ...within this long is retired
RETIRE_WAIT = 30  # a retired connection closes once its pieces are back, or after this
RETIRE_GAP = 10  # seconds between two retirements per data centre (when all are slow, it's not them)
REPORT_EVERY = 60  # seconds between the speed lines in the log


class Unsupported(Exception):
    """This file can't be read the fast way (read it the library's way instead)."""


class SlowPiece(TimeoutError):
    """One piece took too long while its connection kept answering: ask again, keep the connection."""


class ReferenceExpired(Exception):
    """The message's file reference is old: fetch the message again and retry."""


def media_of(message):
    for kind in ("document", "video", "audio", "voice", "animation", "video_note", "photo", "sticker"):
        media = getattr(message, kind, None)
        if media is not None and getattr(media, "file_id", None):
            return media
    return None


def dc_of(message) -> Optional[int]:
    """The Telegram data centre the message's file is kept in (None if it has no file)."""
    media = media_of(message)
    if media is None:
        return None
    try:
        return FileId.decode(media.file_id).dc_id
    except Exception:
        return None


def location_of(file_id: FileId):
    if file_id.file_type == FileType.PHOTO:
        return raw.types.InputPhotoFileLocation(id=file_id.media_id, access_hash=file_id.access_hash,
                                                file_reference=file_id.file_reference,
                                                thumb_size=file_id.thumbnail_size)
    if file_id.file_type == FileType.CHAT_PHOTO:
        raise Unsupported("chat photos")
    return raw.types.InputDocumentFileLocation(id=file_id.media_id, access_hash=file_id.access_hash,
                                               file_reference=file_id.file_reference,
                                               thumb_size=file_id.thumbnail_size)


def _network(e: BaseException) -> bool:
    return isinstance(e, (OSError, ConnectionError, TimeoutError, asyncio.TimeoutError))


class FastReader:
    def __init__(self, client, connections: int = CONNECTIONS, window: int = 16, max_in_flight: int = MOST_IN_FLIGHT):
        self.client = client
        self.connections = max(1, connections)
        self.window = max(1, window)
        most = max(1, max_in_flight)
        self.gate = Gate(most, min(LEAST_IN_FLIGHT, most), "asking for", reserve=min(URGENT_RESERVE, most // 4))
        self.pools: Dict[int, List[Session]] = {}
        self.locks: Dict[int, asyncio.Lock] = {}
        self.heard: Dict[int, float] = {}  # id(session) -> when something last came back on it
        self.load: Dict[int, int] = {}  # id(session) -> pieces asked for on it and not back yet
        self.strikes: Dict[int, deque] = {}  # id(session) -> when it was the slow one
        self.keys: Dict[int, bytes] = {}  # data centre -> the key made (and logged in) for it, once
        self.times: deque = deque(maxlen=SAMPLES)  # seconds recent pieces took
        self.hedging = 0  # extra asks on the way now
        self.retiring: Set[asyncio.Task] = set()
        self.retired_at: Dict[int, float] = {}  # data centre -> when a connection to it was last retired
        self._reset_stats()

    # ── Connections ──
    async def _session(self, dc_id: int, avoid: Set[int] = frozenset()) -> Optional[Session]:
        """The open connection to [dc_id] with the fewest pieces on it (one more is opened while every
        one has some, up to [connections]); None if every one is in [avoid] and no more may open."""
        lock = self.locks.setdefault(dc_id, asyncio.Lock())
        async with lock:
            pool = self.pools.setdefault(dc_id, [])
            choices = [s for s in pool if id(s) not in avoid]
            if len(pool) < self.connections and (not choices or all(self.load.get(id(s), 0) for s in choices)):
                session = await self._open(dc_id, first=not pool)
                pool.append(session)
                return session
            if not choices:
                return None
            return min(choices, key=lambda s: self.load.get(id(s), 0))

    async def _open(self, dc_id: int, first: bool = False) -> Session:
        """A new connection to [dc_id] (called with that data centre's lock held)."""
        storage = self.client.storage
        home = await storage.dc_id()
        test = await storage.test_mode()
        if first:
            log.info(f"Connecting to Telegram data centre {dc_id}" + (" (your account's)" if dc_id == home else ""))
        if dc_id == home:
            session = Session(self.client, dc_id, await storage.auth_key(), test, is_media=True)
            await asyncio.wait_for(session.start(), OPEN_TIMEOUT)
            return session
        key = self.keys.get(dc_id)
        if key is not None:
            session = Session(self.client, dc_id, key, test, is_media=True)
            try:
                await asyncio.wait_for(session.start(), OPEN_TIMEOUT)
                return session
            except tg_errors.Unauthorized:
                self.keys.pop(dc_id, None)  # Telegram forgot it: make a new one below
                await self._stop(session)
        # Another data centre, the first time: a key of its own, logged in with this account's login
        key = await asyncio.wait_for(Auth(self.client, dc_id, test).create(), OPEN_TIMEOUT)
        session = Session(self.client, dc_id, key, test, is_media=True)
        try:
            await asyncio.wait_for(session.start(), OPEN_TIMEOUT)
            exported = await self.client.invoke(raw.functions.auth.ExportAuthorization(dc_id=dc_id))
            await session.invoke(raw.functions.auth.ImportAuthorization(id=exported.id, bytes=exported.bytes))
        except BaseException:
            await self._stop(session)
            raise
        self.keys[dc_id] = key  # the next connections to it open at once
        return session

    @staticmethod
    async def _stop(session: Session) -> None:
        try:
            await asyncio.wait_for(session.stop(), 5)  # a broken connection mustn't hold this up
        except Exception:
            pass

    def _forget(self, dc_id: int, session: Session) -> bool:
        pool = self.pools.get(dc_id) or []
        if session not in pool:
            return False
        pool.remove(session)
        self.strikes.pop(id(session), None)
        return True

    async def _drop(self, dc_id: int, session: Session) -> None:
        """Forgets a connection that broke (a new one opens next time)."""
        self._forget(dc_id, session)
        self.heard.pop(id(session), None)
        self.load.pop(id(session), None)
        await self._stop(session)

    def _strike(self, dc_id: int, session: Session) -> None:
        """[session] was the slow one for a piece: retired after STRIKES times in STRIKE_SECONDS."""
        now = time.monotonic()
        marks = self.strikes.setdefault(id(session), deque())
        marks.append(now)
        while marks and now - marks[0] > STRIKE_SECONDS:
            marks.popleft()
        if len(marks) < STRIKES or now - self.retired_at.get(dc_id, -RETIRE_GAP) < RETIRE_GAP:
            return
        if self._forget(dc_id, session):
            self.retired_at[dc_id] = now
            self.stats["retired"] += 1
            log.info(f"A connection to data centre {dc_id} keeps being slow: using a fresh one instead")
            task = asyncio.ensure_future(self._retire(session))
            self.retiring.add(task)
            task.add_done_callback(self.retiring.discard)

    async def _retire(self, session: Session) -> None:
        """Closes a retired connection once the pieces on it are back (or given up)."""
        give_up = time.monotonic() + RETIRE_WAIT
        while self.load.get(id(session), 0) and time.monotonic() < give_up:
            await asyncio.sleep(1)
        self.heard.pop(id(session), None)
        self.load.pop(id(session), None)
        await self._stop(session)

    # ── Pieces ──
    def _usual(self) -> float:
        return statistics.median(self.times) if len(self.times) >= 8 else HEDGE_FIRST

    def _hedge_after(self) -> float:
        return min(HEDGE_MAX, max(HEDGE_MIN, HEDGE_FACTOR * self._usual()))

    async def _piece(self, dc_id: int, location, index: int, urgent=False) -> bytes:
        give_up_at = time.monotonic() + PATIENCE
        attempt = 0
        while True:
            attempt += 1
            try:
                await self.gate.enter(urgent)
                try:
                    r = await self._race(dc_id, raw.functions.upload.GetFile(
                        location=location, offset=index * CHUNK, limit=CHUNK, precise=False, cdn_supported=False))
                finally:
                    self.gate.leave()
                if isinstance(r, raw.types.upload.File):
                    self.gate.ok()
                    self._count(dc_id, len(r.bytes))
                    return r.bytes
                raise Unsupported(type(r).__name__)  # e.g. FileCdnRedirect
            except (Unsupported, asyncio.CancelledError):
                raise
            except tg_errors.FileReferenceExpired as e:
                raise ReferenceExpired() from e
            except (tg_errors.FloodWait, tg_errors.FloodPremiumWait) as e:
                seconds = int(e.value or 0)
                self.stats["waits"] += 1
                self.gate.wait_asked(seconds)  # fewer pieces at once from now on
                await asyncio.sleep(seconds + 1)  # a wait isn't a failed attempt
            except Exception as e:
                if isinstance(e, tg_errors.Unauthorized):
                    self.keys.pop(dc_id, None)  # the key for that data centre: made again next time
                network = _network(e)
                if attempt >= ATTEMPTS and (not network or time.monotonic() >= give_up_at):
                    raise
                self.stats["failed"] += 1
                log.info(f"Piece {index} failed ({type(e).__name__}: {e}); trying again")
                session = getattr(e, "session", None)
                if session is not None and not isinstance(e, SlowPiece) and (
                        network or isinstance(e, tg_errors.Unauthorized)):
                    await self._drop(dc_id, session)  # the next try opens a fresh connection
                await asyncio.sleep(min(8, attempt * 1.5))

    async def _race(self, dc_id: int, request):
        """[request] on one connection; if it takes much longer than pieces usually do, asked for
        again on another one too (up to HEDGES more), and the first answer wins. A failure carries its
        connection as .session (the caller may drop it)."""
        asks: Dict[asyncio.Task, tuple] = {}  # ask -> (session, started, extra?)
        struck: Set[int] = set()

        def launch(session: Session, extra: bool) -> None:
            asks[asyncio.ensure_future(self._ask(session, request))] = (session, time.monotonic(), extra)

        def finished(info: tuple) -> None:
            if info[2]:
                self.hedging -= 1

        launch(await self._session(dc_id), False)
        extras = 0
        error: Optional[BaseException] = None
        try:
            while asks:
                done, _ = await asyncio.wait(set(asks), timeout=self._hedge_after() if extras < HEDGES else None,
                                             return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    info = asks.pop(task)
                    finished(info)
                    session, started, extra = info
                    if task.cancelled():
                        continue
                    e = task.exception()
                    if e is None:
                        self.times.append(time.monotonic() - started)
                        if extra:
                            self.stats["hedge_won"] += 1
                        return task.result()
                    try:
                        e.session = session
                    except AttributeError:
                        pass
                    error = e
                    if asks:  # another ask is still on its way: this one's problem is dealt with here
                        if isinstance(e, (tg_errors.FloodWait, tg_errors.FloodPremiumWait)):
                            self.gate.wait_asked(int(e.value or 0))
                        elif _network(e) and not isinstance(e, SlowPiece):
                            await self._drop(dc_id, session)
                if done or extras >= HEDGES or self.hedging >= HEDGE_BUDGET:
                    continue
                busy = {id(s) for s, _, _ in asks.values()}
                for s, _, _ in asks.values():
                    if id(s) not in struck:
                        struck.add(id(s))
                        self._strike(dc_id, s)
                other = await self._session(dc_id, avoid=busy)
                if other is None:
                    continue
                extras += 1
                self.hedging += 1
                self.stats["hedged"] += 1
                launch(other, True)
            raise error if error is not None else TimeoutError("no answer")
        finally:
            for task, info in asks.items():
                finished(info)
                task.cancel()
            if asks:
                await asyncio.gather(*asks, return_exceptions=True)

    async def _ask(self, session: Session, request):
        """[request] on [session], waiting as long as the connection keeps answering (other pieces
        coming back on it); TimeoutError once nothing has come back on it for DEAD_AFTER seconds, and
        SlowPiece after SLOW_PIECE seconds however it's doing."""
        started = time.monotonic()
        key = id(session)
        self.load[key] = self.load.get(key, 0) + 1
        task = asyncio.ensure_future(session.invoke(request, retries=0, timeout=PIECE_LIMIT, sleep_threshold=0))
        try:
            while True:
                done, _ = await asyncio.wait({task}, timeout=CHECK_EVERY)
                if done:
                    result = task.result()
                    self.heard[key] = time.monotonic()
                    return result
                now = time.monotonic()
                if now - max(self.heard.get(key, 0.0), started) > DEAD_AFTER:
                    raise TimeoutError(f"nothing back on this connection for {DEAD_AFTER} s")
                if now - started > SLOW_PIECE:
                    raise SlowPiece(f"no answer for {SLOW_PIECE} s")
        finally:
            if key in self.load:
                self.load[key] = max(0, self.load[key] - 1)
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    # ── The speed line in the log ──
    def _reset_stats(self) -> None:
        self.stats = {"bytes": 0, "pieces": 0, "hedged": 0, "hedge_won": 0, "failed": 0, "retired": 0,
                      "waits": 0, "first": 0.0, "last": 0.0}
        self.stat_dcs: Set[int] = set()
        self.report_at = time.monotonic() + REPORT_EVERY

    def _count(self, dc_id: int, size: int) -> None:
        now = time.monotonic()
        s = self.stats
        s["first"] = s["first"] or now
        s["last"] = now
        s["bytes"] += size
        s["pieces"] += 1
        self.stat_dcs.add(dc_id)
        if now >= self.report_at:
            self._report()

    def _report(self) -> None:
        """One line: how much came from Telegram since the last one, how fast, and what went wrong."""
        s = self.stats
        if s["pieces"]:
            took = max(1.0, s["last"] - s["first"])
            mb = s["bytes"] / CHUNK
            centres = ", ".join(str(d) for d in sorted(self.stat_dcs))
            log.info(f"From Telegram: {mb:.0f} MB in {took:.0f} s ({mb / took:.1f} MB/s), data centre {centres}; "
                     f"a piece usually takes {self._usual():.1f} s; {s['hedged']} asked for again "
                     f"({s['hedge_won']} came faster that way), {s['failed']} failed, {s['waits']} waits, "
                     f"{s['retired']} slow connections replaced; up to {self.gate.limit} at once")
        self._reset_stats()

    # ── For the reader ──
    @staticmethod
    def _where(message):
        media = media_of(message)
        if media is None:
            raise Unsupported("no file in the message")
        file_id = FileId.decode(media.file_id)
        return file_id.dc_id, location_of(file_id)

    async def piece(self, message, index: int, urgent=False) -> bytes:
        """Piece [index] (bytes index x 1 MB onwards, 1 MB or what's left) of the message's file.
        [urgent]: someone is waiting for it right now (it goes ahead of read-ahead); a function is
        asked again while the piece waits for its turn."""
        dc_id, location = self._where(message)
        return await self._piece(dc_id, location, index, urgent)

    async def read(self, message, start: int, end: int) -> AsyncIterator[bytes]:
        """Bytes [start, end] of the message's file, in order, several pieces fetched at once (all
        urgent: the caller is waiting for them)."""
        dc_id, location = self._where(message)
        first, last = start // CHUNK, end // CHUNK
        ahead: Dict[int, asyncio.Task] = {}
        nxt = first
        try:
            for index in range(first, last + 1):
                while nxt <= last and nxt < index + self.window:
                    ahead[nxt] = asyncio.ensure_future(self._piece(dc_id, location, nxt, True))
                    nxt += 1
                data = await ahead.pop(index)
                lo = start - index * CHUNK if index == first else 0
                hi = end - index * CHUNK + 1 if index == last else len(data)
                piece = data[lo:hi]
                if not piece:
                    break
                yield piece
        finally:
            for task in ahead.values():
                task.cancel()
            if ahead:
                await asyncio.gather(*ahead.values(), return_exceptions=True)

    async def close(self) -> None:
        for task in list(self.retiring):
            task.cancel()
        if self.retiring:
            await asyncio.gather(*self.retiring, return_exceptions=True)
        for dc_id, pool in list(self.pools.items()):
            for session in list(pool):
                await self._drop(dc_id, session)
        self.pools.clear()
