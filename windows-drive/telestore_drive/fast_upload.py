"""Faster uploads of one file: several connections to Telegram, a few pieces on each.

Telegram's client library (Pyrogram) sends a big file over one connection, 4 pieces of 512 KB at a
time, which comes to about 5 MB/s whatever the line. Telegram accepts the pieces of one file over
several connections at once, in any order, so this sends [connections] x [per_connection] pieces at a
time (12 by default). Each piece is tried again when it fails (Pyrogram only logs a failed piece,
which leaves a hole in the file).

It replaces the client's save_file for big files (over 10 MB); small files and thumbnails still go
the library's way. Anything unexpected makes that file go the library's way too (see install()).

Resuming: Telegram keeps the pieces of an unfinished upload for a while, under the upload's own id.
When the caller sets RESUME (a dict) around send_document, the id and the pieces already sent are
kept in it, so after a pause, a lost connection or a restart of the PC the same upload carries on
with only the missing pieces. If Telegram has forgotten them by then, the caller starts over.

Telegram slows a free account down by asking it to wait a few seconds ("FloodWait") when too many
pieces arrive at once. The pieces in flight for the whole account go through one Gate, which sends
fewer at a time after such a wait and goes back up slowly while Telegram is happy. A connection that
stops answering fails within seconds instead of being retried for minutes, and a network problem
fails the upload (the caller tries again, keeping the pieces sent) rather than starting it over.
"""

import asyncio
import contextvars
import inspect
import io
import logging
import math
import time
from pathlib import PurePath

from pyrogram import StopTransmission, raw
from pyrogram import errors as tg_errors
from pyrogram.session import Session

log = logging.getLogger("telestore.fast_upload")
PIECE = 512 * 1024
BIG = 10 * 1024 * 1024
PIECE_ATTEMPTS = 5
PIECE_TIMEOUT = 20  # seconds for Telegram to take one piece before its connection counts as broken
ACCOUNT_MOST = 24  # pieces in flight for the whole account, at most
ACCOUNT_LEAST = 3
CALM_PIECES = 40  # pieces sent without a wait before one more may go at once
# {"file_id": int, "total": int, "done": [piece numbers], "changed": callable}: see the module's notes
RESUME: contextvars.ContextVar = contextvars.ContextVar("telestore_resume", default=None)
# Called with a short text when Telegram asks to wait (shown on the upload's row)
ON_WAIT: contextvars.ContextVar = contextvars.ContextVar("telestore_on_wait", default=None)


class Gate:
    """How many pieces may be in flight for the account: fewer after Telegram asks to wait, then
    one more after every CALM_PIECES pieces that went through without a wait.

    [reserve] places are kept for urgent pieces (ones someone is waiting for right now): the others
    wait while fewer than that are free, so read-ahead never holds up what File Explorer asked for."""

    def __init__(self, most: int = ACCOUNT_MOST, least: int = ACCOUNT_LEAST, doing: str = "sending",
                 reserve: int = 0):
        self.most, self.least, self.doing, self.reserve = most, least, doing, reserve
        self.limit, self.busy, self.calm = most, 0, 0
        self.quiet_at = 0.0  # one cut per wait: the pieces in flight all hear the same one

    def _room(self, urgent) -> int:
        if urgent() if callable(urgent) else urgent:
            return self.limit
        return max(1, self.limit - min(self.reserve, self.limit // 2))

    async def enter(self, urgent=False) -> None:
        """[urgent]: True/False, or a function saying so (asked again while waiting: read-ahead
        that File Explorer has caught up with becomes urgent)."""
        while self.busy >= self._room(urgent):
            await asyncio.sleep(0.02)
        self.busy += 1

    def leave(self) -> None:
        self.busy = max(0, self.busy - 1)

    def ok(self) -> None:
        self.calm += 1
        if self.calm >= CALM_PIECES and self.limit < self.most:
            self.limit, self.calm = self.limit + 1, 0

    def wait_asked(self, seconds: float) -> None:
        self.calm = 0
        now = time.monotonic()
        if now >= self.quiet_at:
            self.limit = max(self.least, self.limit * 2 // 3)
            log.info(f"Telegram asked to wait {seconds} s; {self.doing} {self.limit} pieces at once now")
        self.quiet_at = max(self.quiet_at, now + seconds + 1)


def gate_for(client) -> Gate:
    gate = getattr(client, "_telestore_gate", None)
    if gate is None:
        gate = Gate()
        try:
            client._telestore_gate = gate
        except AttributeError:
            pass
    return gate


class FastUploadError(Exception):
    pass


async def save_big_file(client, fp, file_size: int, file_name: str, progress=None, progress_args=(),
                        connections: int = 3, per_connection: int = 4, make_session=None, resume=None):
    """Uploads [fp] (a seekable binary file of [file_size] bytes) and returns its InputFileBig.
    With [resume], an earlier unfinished upload of the same file continues (see RESUME)."""
    total = math.ceil(file_size / PIECE)
    if resume is not None and resume.get("file_id") and resume.get("total") == total:
        file_id = int(resume["file_id"])
        done = set(int(i) for i in resume.get("done") or [])
    else:
        file_id = client.rnd_id()
        done = set()
        if resume is not None:
            resume.update(file_id=file_id, total=total, done=[])
    if resume is not None:
        resume["done"] = sorted(done)
    make_session = make_session or (lambda: _media_session(client))
    sessions = []
    try:
        for _ in range(max(1, connections)):
            sessions.append(await make_session())
    except BaseException:
        for s in sessions:  # don't leave the ones already open behind
            try:
                await s.stop()
            except Exception:
                pass
        raise
    queue: asyncio.Queue = asyncio.Queue(maxsize=max(2, connections * per_connection))
    failure = []
    gate = gate_for(client)
    on_wait = ON_WAIT.get()

    async def worker(session):
        # After a failure, workers keep taking pieces off the queue (and drop them) until the end
        # marker, so the reader below never waits forever on a full queue
        while True:
            job = await queue.get()
            if job is None:
                return
            if failure:
                continue
            index, data = job
            attempt = 0
            while True:
                await gate.enter()
                try:
                    # Waits come back here (not slept through inside the library), so the gate hears them
                    ok = await session.invoke(raw.functions.upload.SaveBigFilePart(
                        file_id=file_id, file_part=index, file_total_parts=total, bytes=data),
                        retries=0, timeout=PIECE_TIMEOUT, sleep_threshold=0)
                    if ok is False:
                        raise FastUploadError(f"Telegram refused piece {index}")
                    gate.ok()
                    if resume is not None:
                        resume["done"].append(index)
                        changed = resume.get("changed")
                        if changed:
                            changed()
                    break
                except (tg_errors.FloodWait, tg_errors.FloodPremiumWait) as e:
                    seconds = int(e.value or 0)
                    gate.wait_asked(seconds)
                    if on_wait:
                        on_wait(f"Telegram asks to wait {seconds} s")
                    await asyncio.sleep(seconds + 1)  # a wait isn't a failed attempt
                except (asyncio.CancelledError, StopTransmission):
                    raise
                except Exception as e:
                    attempt += 1
                    if attempt >= PIECE_ATTEMPTS:
                        failure.append(e)
                        break
                    await asyncio.sleep(min(10, 2 * attempt))
                finally:
                    gate.leave()

    workers = [asyncio.ensure_future(worker(s)) for s in sessions for _ in range(max(1, per_connection))]
    shown = 0

    async def report(current: int) -> None:
        nonlocal shown
        if progress and current > shown:  # never backwards (pieces sent before may be ahead of the next one)
            shown = current
            result = progress(current, file_size, *progress_args)
            if inspect.isawaitable(result):
                await result
    try:
        fp.seek(0)
        if done:
            await report(min(len(done) * PIECE, file_size))  # where a resumed upload starts
        for index in range(total):
            if failure:
                break
            if index in done:
                continue  # sent before the upload was interrupted
            fp.seek(index * PIECE)
            data = fp.read(PIECE)
            if not data:
                break
            await queue.put((index, data))
            await report(min((index + 1) * PIECE, file_size))
        for _ in workers:
            await queue.put(None)
        await asyncio.gather(*workers)
    finally:
        for w in workers:
            if not w.done():
                w.cancel()
        await asyncio.gather(*workers, return_exceptions=True)
        for s in sessions:
            try:
                await s.stop()
            except Exception:
                pass
    if failure:
        raise FastUploadError(f"A piece couldn't be sent: {failure[0]}") from failure[0]
    return raw.types.InputFileBig(id=file_id, parts=total, name=file_name)


def forget(resume) -> None:
    """Starts a resumable upload over (Telegram forgot its pieces, or it went another way)."""
    if resume is not None:
        resume.update(file_id=None, total=None, done=[])
        changed = resume.get("changed")
        if changed:
            changed()


async def _media_session(client):
    session = Session(client, await client.storage.dc_id(), await client.storage.auth_key(),
                      await client.storage.test_mode(), is_media=True)
    await session.start()
    return session


def install(client, connections: int = 3, per_connection: int = 4) -> None:
    """Makes [client] send big files the fast way (its send_document etc. call client.save_file)."""
    original = client.save_file

    async def save_file(path, file_id=None, file_part=0, progress=None, progress_args=()):
        if path is None or file_id is not None or file_part:
            return await original(path, file_id=file_id, file_part=file_part, progress=progress, progress_args=progress_args)
        own = isinstance(path, (str, PurePath))
        fp = open(path, "rb") if own else path
        if not isinstance(fp, io.IOBase):
            return await original(path, progress=progress, progress_args=progress_args)
        try:
            fp.seek(0, io.SEEK_END)
            size = fp.tell()
            fp.seek(0)
            if size <= BIG:
                return await original(path, progress=progress, progress_args=progress_args)
            limit = (4000 if getattr(client.me, "is_premium", False) else 2000) * 1024 * 1024
            if size > limit:
                raise ValueError(f"Can't upload files bigger than {limit // (1024 * 1024)} MiB")
            name = getattr(fp, "name", "file")
            try:
                return await save_big_file(client, fp, size, name if isinstance(name, str) else "file", progress,
                                           progress_args, connections, per_connection, resume=RESUME.get())
            except (asyncio.CancelledError, StopTransmission, ValueError):
                raise
            except Exception as e:
                if isinstance(e, OSError) or isinstance(e.__cause__, OSError):
                    raise  # the network: the caller tries again later, with the pieces sent kept
                log.warning(f"Fast upload failed ({e}); sending this file the usual way")
                forget(RESUME.get())
                fp.seek(0)
                return await original(path, progress=progress, progress_args=progress_args)
        finally:
            if own:
                fp.close()

    client.save_file = save_file
