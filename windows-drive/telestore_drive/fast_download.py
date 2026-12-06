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

A connection counts as broken only when nothing at all has come back on it for DEAD_AFTER seconds
(the library would retry it for minutes); then it's closed and the piece asked for on a fresh one.
A slow piece on a connection that's still answering is left to arrive: Telegram serves a free
account slowly at times, and a piece queued behind others can take a while without anything being
wrong. While the network is down a piece keeps being tried for PATIENCE seconds, so a short drop of
the internet only pauses a copy.
"""

import asyncio
import logging
import time
from typing import AsyncIterator, Dict, List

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
DEAD_AFTER = 20  # seconds with nothing back on a connection before it counts as broken
CHECK_EVERY = 2.0
SLOW_PIECE = 90  # a piece still not back after this is asked for again (its connection stays open)
PIECE_LIMIT = 600  # the library's own time limit for one piece (the check above comes first)
OPEN_TIMEOUT = 30
PATIENCE = 120  # seconds a piece keeps being tried while the network is down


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


class FastReader:
    def __init__(self, client, connections: int = CONNECTIONS, window: int = 16, max_in_flight: int = MOST_IN_FLIGHT):
        self.client = client
        self.connections = max(1, connections)
        self.window = max(1, window)
        self.gate = Gate(max(1, max_in_flight), min(LEAST_IN_FLIGHT, max(1, max_in_flight)), "asking for")
        self.pools: Dict[int, List[Session]] = {}
        self.turn: Dict[int, int] = {}
        self.locks: Dict[int, asyncio.Lock] = {}
        self.heard: Dict[int, float] = {}  # id(session) -> when something last came back on it
        self.keys: Dict[int, bytes] = {}  # data centre -> the key made (and logged in) for it, once

    async def _session(self, dc_id: int) -> Session:
        """One of the open connections to [dc_id], in turn (opened the first time they're needed)."""
        lock = self.locks.setdefault(dc_id, asyncio.Lock())
        async with lock:
            pool = self.pools.setdefault(dc_id, [])
            if len(pool) < self.connections:
                pool.append(await self._open(dc_id))
            n = self.turn.get(dc_id, 0)
            self.turn[dc_id] = n + 1
            return pool[n % len(pool)]

    async def _open(self, dc_id: int) -> Session:
        """A new connection to [dc_id] (called with that data centre's lock held)."""
        storage = self.client.storage
        home = await storage.dc_id()
        test = await storage.test_mode()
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

    async def _drop(self, dc_id: int, session: Session) -> None:
        """Forgets a connection that broke (a new one opens next time)."""
        pool = self.pools.get(dc_id) or []
        if session in pool:
            pool.remove(session)
        self.heard.pop(id(session), None)
        await self._stop(session)

    async def _piece(self, dc_id: int, location, index: int) -> bytes:
        give_up_at = time.monotonic() + PATIENCE
        attempt = 0
        while True:
            attempt += 1
            session = None
            try:
                session = await self._session(dc_id)
                await self.gate.enter()
                try:
                    r = await self._ask(session, raw.functions.upload.GetFile(
                        location=location, offset=index * CHUNK, limit=CHUNK, precise=False, cdn_supported=False))
                finally:
                    self.gate.leave()
                if isinstance(r, raw.types.upload.File):
                    self.gate.ok()
                    return r.bytes
                raise Unsupported(type(r).__name__)  # e.g. FileCdnRedirect
            except (Unsupported, asyncio.CancelledError):
                raise
            except tg_errors.FileReferenceExpired as e:
                raise ReferenceExpired() from e
            except (tg_errors.FloodWait, tg_errors.FloodPremiumWait) as e:
                seconds = int(e.value or 0)
                self.gate.wait_asked(seconds)  # fewer pieces at once from now on
                await asyncio.sleep(seconds + 1)  # a wait isn't a failed attempt
            except Exception as e:
                if isinstance(e, tg_errors.Unauthorized):
                    self.keys.pop(dc_id, None)  # the key for that data centre: made again next time
                network = isinstance(e, (OSError, ConnectionError, TimeoutError, asyncio.TimeoutError))
                if attempt >= ATTEMPTS and (not network or time.monotonic() >= give_up_at):
                    raise
                log.info(f"Piece {index} failed ({type(e).__name__}: {e}); trying again")
                if session is not None and not isinstance(e, SlowPiece) and (
                        network or isinstance(e, tg_errors.Unauthorized)):
                    await self._drop(dc_id, session)  # the next try opens a fresh connection
                await asyncio.sleep(min(8, attempt * 1.5))

    async def _ask(self, session: Session, request):
        """[request] on [session], waiting as long as the connection keeps answering (other pieces
        coming back on it); TimeoutError once nothing has come back on it for DEAD_AFTER seconds."""
        started = time.monotonic()
        key = id(session)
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
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    @staticmethod
    def _where(message):
        media = media_of(message)
        if media is None:
            raise Unsupported("no file in the message")
        file_id = FileId.decode(media.file_id)
        return file_id.dc_id, location_of(file_id)

    async def piece(self, message, index: int) -> bytes:
        """Piece [index] (bytes index x 1 MB onwards, 1 MB or what's left) of the message's file."""
        dc_id, location = self._where(message)
        return await self._piece(dc_id, location, index)

    async def read(self, message, start: int, end: int) -> AsyncIterator[bytes]:
        """Bytes [start, end] of the message's file, in order, several pieces fetched at once."""
        dc_id, location = self._where(message)
        first, last = start // CHUNK, end // CHUNK
        ahead: Dict[int, asyncio.Task] = {}
        nxt = first
        try:
            for index in range(first, last + 1):
                while nxt <= last and nxt < index + self.window:
                    ahead[nxt] = asyncio.ensure_future(self._piece(dc_id, location, nxt))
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
        for dc_id, pool in list(self.pools.items()):
            for session in list(pool):
                await self._drop(dc_id, session)
        self.pools.clear()
