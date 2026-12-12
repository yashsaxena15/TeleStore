"""Reading your files straight from Telegram, for the drive.

The server only says which messages of your storage channel hold a file (/direct/locate); the bytes
come from Telegram with your own account, in 1 MB blocks that are kept in the BlockCache.

A file read in order (a copy, a video playing) streams the way Telegram's own apps download: a Stream
keeps up to STREAM_DEPTH pieces in flight, always ahead of where the file is being read, so Telegram
never waits for File Explorer and File Explorer seldom waits for Telegram. How far ahead it goes
grows with what has been read: File Explorer peeks at the start of every video in a folder it shows
(for thumbnails and lengths), and those peeks fetch only a couple of blocks, so the file being
copied keeps most of the connections. The block the reader is waiting for goes ahead of read-ahead.
A jump (seeking in a video) fetches only what's needed there, and a stream starts again from there
if reading carries on in order. Each file read from Telegram leaves one line in the log saying how
fast it came.
"""

import asyncio
import logging
import threading
import time
from typing import Dict, Optional, Tuple

from telestore_drive.blockcache import BLOCK, BlockCache

log = logging.getLogger("telestore.reader")
LOCATE_SECONDS = 600
AHEAD_RANDOM = 2  # blocks fetched for a read that jumped somewhere
NEAR = 16  # blocks: a read this close to where the last one ended still counts as "in order"
STREAM_DEPTH = 24  # pieces in flight for one file being read in order
STREAM_AHEAD_FIRST = 2  # blocks fetched ahead of the reader at first (a peek gets no more)...
STREAM_AHEAD_MAX = 96  # ...growing with what it reads, up to this
STREAM_AHEAD_MIN = 8  # blocks near the reader that count as "ahead" (see _keep_streaming)
SUMMARY_MIN = 8 * BLOCK  # a stream that brought at least this much says how fast in the log
WARN_AGAIN = 300  # seconds before the same file's read failure is logged again
STREAM_IDLE = 15  # seconds without the reader moving on before its stream stops
BIG_ENOUGH = 10 * BLOCK  # files at least this big can be used for the speed test
READ_TIMEOUT = 180


class ReadError(OSError):
    pass


class Stream:
    """One part of a file coming from Telegram in order, ahead of where it's being read. Runs on the
    background loop; touch() and the attributes it reads are safe from File Explorer's threads."""

    def __init__(self, reader: "RemoteReader", file_id: str, name: str, part: dict, index: int, first: int):
        self.reader, self.file_id, self.name, self.index = reader, file_id, name, index
        self.chat, self.message = int(part["chat_id"]), int(part["message_id"])
        self.last = (int(part["size"]) - 1) // BLOCK
        self.start = first
        self.pos = first  # the block the reader has got to
        self.next = first  # the next block to ask Telegram for
        self.flight: Dict[int, asyncio.Task] = {}  # block -> its piece on the way
        self.touched = time.monotonic()
        self.stopping = False
        self.done = False
        self.wake: Optional[asyncio.Event] = None
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.future = None  # run() on the background loop
        self.got = 0  # bytes brought, for the line in the log
        self.began = time.monotonic()

    def ahead(self) -> int:
        """Blocks to keep ahead of the reader: a few at first, more the longer it reads in order."""
        room = max(STREAM_AHEAD_MIN, self.reader.cache.limit // BLOCK // 4)  # never pushing out what's next
        return min(STREAM_AHEAD_MAX, room, max(STREAM_AHEAD_FIRST, 2 * (self.pos - self.start)))

    def near(self, block: int) -> bool:
        return not self.done and not self.stopping and self.pos - NEAR <= block <= self.pos + STREAM_AHEAD_MAX

    def touch(self, block: int) -> None:
        """The reader is at [block] now (any thread)."""
        if block > self.pos:
            self.pos = block
        self.touched = time.monotonic()
        self._poke()

    def stop(self) -> None:
        self.stopping = True
        self._poke()

    def _poke(self) -> None:
        loop, wake = self.loop, self.wake
        if loop is not None and wake is not None:
            try:
                loop.call_soon_threadsafe(wake.set)
            except RuntimeError:  # the loop has stopped (the app is closing)
                pass

    async def run(self) -> None:
        self.loop = asyncio.get_running_loop()
        self.wake = asyncio.Event()
        cache, fid, index = self.reader.cache, self.file_id, self.index
        self.reader._note(fid, self.name, 0, +1)
        try:
            while not self.stopping:
                if not self.flight and time.monotonic() - self.touched > STREAM_IDLE:
                    break  # nobody is reading it any more
                limit = min(self.last, self.pos + self.ahead())
                while self.next <= limit and len(self.flight) < STREAM_DEPTH:
                    block = self.next
                    self.next += 1
                    if not cache.has(fid, index, block):
                        self.flight[block] = asyncio.ensure_future(self._get(block))
                if not self.flight and self.next > self.last:
                    break  # all of this part is here
                self.wake.clear()
                waker = asyncio.ensure_future(self.wake.wait())
                try:
                    await asyncio.wait(set(self.flight.values()) | {waker}, timeout=1,
                                       return_when=asyncio.FIRST_COMPLETED)
                finally:
                    waker.cancel()
                for block, task in list(self.flight.items()):
                    if task.done():
                        del self.flight[block]
                        error = task.exception() if not task.cancelled() else None
                        if error is not None:
                            # Already tried for a good while (see fast_download): the reader fetches it
                            # itself now, and reports the problem if it still can't
                            log.info(f"Streaming {self.name} stopped at block {block} "
                                     f"({type(error).__name__}: {error})")
                            self.stopping = True
        finally:
            self.done = True
            for task in self.flight.values():
                task.cancel()
            if self.flight:
                await asyncio.gather(*self.flight.values(), return_exceptions=True)
            self.flight.clear()
            self.reader._note(fid, self.name, 0, -1)
            self._summary()

    def _summary(self) -> None:
        if self.got < SUMMARY_MIN:
            return  # a peek or a few blocks: not worth a line
        took = max(0.1, time.monotonic() - self.began)
        mb = self.got / BLOCK
        where = ""
        try:
            dc = self.reader.account.dc_of(self.chat, self.message)
            where = f", data centre {dc}" if dc else ""
        except Exception:
            pass
        part = f" (part {self.index + 1})" if self.index else ""
        log.info(f"Streamed {mb:.0f} MB of {self.name}{part} from Telegram in {took:.0f} s "
                 f"({mb / took:.1f} MB/s){where}")

    def _waited_for(self, block: int) -> bool:
        """The reader is (about to be) waiting for [block]: it goes ahead of read-ahead."""
        return block <= self.pos + 1

    async def _get(self, block: int) -> None:
        data = await self.reader.account.piece(self.chat, self.message, block, lambda: self._waited_for(block))
        if data:
            self.got += len(data)
            # Written to disk off the loop: the loop keeps every connection's bytes moving meanwhile
            await asyncio.to_thread(self.reader.cache.put, self.file_id, self.index, block, data)
            self.reader._note(self.file_id, self.name, len(data))

    async def wait_block(self, block: int) -> None:
        """Returns once [block] is here, or once this stream won't bring it (the caller fetches it)."""
        cache = self.reader.cache
        while not cache.has(self.file_id, self.index, block):
            if self.done:
                return
            task = self.flight.get(block)
            if task is not None and not task.done():
                await asyncio.wait({task})  # (doesn't cancel the piece if this wait is given up)
                continue
            if task is not None:
                return  # it came (or failed) but isn't in the cache (a full disk): the caller fetches it
            if block < self.next or block > self.last:
                return  # asked for already and gone (failed, or evicted), or not in this part
            await asyncio.sleep(0.02)  # not asked for yet: the stream gets to it (the reader moved there)


class RemoteReader:
    def __init__(self, api, account, background, cache: BlockCache):
        self.api, self.account, self.bg, self.cache = api, account, background, cache
        self.places: Dict[str, tuple] = {}
        self.locks: Dict[str, threading.Lock] = {}
        self.next_offset: Dict[str, int] = {}  # where the last read of each file ended
        self.activity: Dict[str, dict] = {}  # file id -> {name, bytes, started, at}: what's coming from Telegram
        self.guard = threading.Lock()
        self.fetching: Dict[str, int] = {}  # file id -> fetches and streams running now (for Transfers)
        self.streams: Dict[Tuple[str, int], Stream] = {}  # (file id, part) -> its stream
        self.last_big: Optional[Tuple[str, str]] = None  # (file id, name): the last big file read (speed test)
        self.warned: Dict[str, float] = {}  # file id -> when its read failure was last logged

    def place(self, file_id: str) -> dict:
        known = self.places.get(file_id)
        if known and time.monotonic() - known[0] < LOCATE_SECONDS:
            return known[1]
        place = self.api.locate(file_id)
        self.places[file_id] = (time.monotonic(), place)
        return place

    def forget(self, file_id: str) -> None:
        self.places.pop(file_id, None)
        with self.guard:
            for key in [k for k in self.streams if k[0] == file_id]:
                self.streams.pop(key).stop()
        self.cache.forget_file(file_id)

    def _in_order(self, file_id: str, offset: int) -> bool:
        """A read at the start, or near where the last one ended (File Explorer has several reads of
        a copy going at once, so they don't arrive exactly one after another)."""
        if offset == 0:
            return True
        known = self.next_offset.get(file_id)
        return known is not None and abs(offset - known) <= NEAR * BLOCK

    def read(self, file_id: str, name: str, offset: int, size: int) -> bytes:
        place = self.place(file_id)
        total = int(place.get("size") or 0)
        if offset >= total or size <= 0:
            return b""
        if total >= BIG_ENOUGH:
            self.last_big = (file_id, name)
        end = min(total, offset + size) - 1
        in_order = self._in_order(file_id, offset)
        out = bytearray()
        for index, part in enumerate(place.get("parts") or []):
            p_start, p_size = int(part["start"]), int(part["size"])
            p_end = p_start + p_size - 1
            if p_end < offset or p_start > end:
                continue
            lo, hi = max(offset, p_start) - p_start, min(end, p_end) - p_start
            for block in range(lo // BLOCK, hi // BLOCK + 1):
                data = self.cache.get(file_id, index, block)
                if data is None:
                    data = self._fetch(file_id, name, part, index, block, hi // BLOCK, in_order)
                b_lo = lo - block * BLOCK if block == lo // BLOCK else 0
                b_hi = hi - block * BLOCK + 1 if block == hi // BLOCK else len(data)
                out += data[b_lo:b_hi]
        self.next_offset[file_id] = max(offset + len(out), self.next_offset.get(file_id, 0)) \
            if in_order else offset + len(out)
        if in_order and out:
            self._keep_streaming(file_id, name, place, offset + len(out))
        return bytes(out)

    # ── Streams ──
    def _stream(self, file_id: str, name: str, part: dict, index: int, block: int) -> Stream:
        """The stream for this part that's near [block], or a new one from there."""
        key = (file_id, index)
        with self.guard:
            stream = self.streams.get(key)
            if stream is not None and stream.near(block):
                return stream
            if stream is not None:
                stream.stop()  # it jumped far away: that one isn't needed any more
            for old in [k for k, s in self.streams.items() if s.done]:  # finished ones aren't kept
                del self.streams[old]
            stream = self.streams[key] = Stream(self, file_id, name, part, index, block)
        stream.future = self.bg.submit(stream.run())
        stream.future.add_done_callback(_quiet)
        return stream

    def stop_all(self, timeout: float = 5) -> None:
        """Stops every stream and waits for them (before the background loop stops)."""
        with self.guard:
            streams = list(self.streams.values())
            self.streams.clear()
        for stream in streams:
            stream.stop()
        deadline = time.monotonic() + timeout
        for stream in streams:
            if stream.future is not None:
                try:
                    stream.future.result(max(0.0, deadline - time.monotonic()))
                except Exception:
                    pass

    def _keep_streaming(self, file_id: str, name: str, place: dict, position: int) -> None:
        """After a read in order: the stream carries on ahead of [position] (started if blocks ahead
        are missing), and the next part's starts as this one nears its end."""
        parts = place.get("parts") or []
        for index, part in enumerate(parts):
            p_start, p_size = int(part["start"]), int(part["size"])
            if not p_start <= position < p_start + p_size:
                continue
            block = (position - p_start) // BLOCK
            last = (p_size - 1) // BLOCK
            with self.guard:
                stream = self.streams.get((file_id, index))
            if stream is not None and stream.near(block):
                stream.touch(block)
            elif any(not self.cache.has(file_id, index, b) for b in range(block, min(last, block + STREAM_AHEAD_MIN) + 1)):
                stream = self._stream(file_id, name, part, index, block)
                stream.touch(block)
            # The next part starts early only once this one is really streaming (not for a peek)
            ahead = stream.ahead() if stream is not None else STREAM_AHEAD_MIN
            if last - block < ahead and index + 1 < len(parts):
                following = parts[index + 1]
                with self.guard:
                    next_stream = self.streams.get((file_id, index + 1))
                if next_stream is None or not next_stream.near(0):
                    if not self.cache.has(file_id, index + 1, 0):
                        self._stream(file_id, name, following, index + 1, 0).touch(0)
            return

    # ── Fetching what isn't here ──
    def _fetch(self, file_id: str, name: str, part: dict, index: int, block: int, wanted_last: int,
               in_order: bool) -> bytes:
        with self.guard:
            lock = self.locks.setdefault(file_id, threading.Lock())
        with lock:  # two readers of the same blocks wait for one fetch
            data = self.cache.get(file_id, index, block)
            if data is not None:
                return data
            if in_order:
                stream = self._stream(file_id, name, part, index, block)
            else:
                with self.guard:
                    stream = self.streams.get((file_id, index))
                if stream is not None and block not in stream.flight:
                    stream = None  # a jump: only a piece already on its way is waited for
            if stream is not None:
                if in_order:
                    stream.touch(block)
                try:
                    self.bg.run(stream.wait_block(block), READ_TIMEOUT)
                except Exception:
                    pass  # fetched below instead
                data = self.cache.get(file_id, index, block)
                if data is not None:
                    return data
            return self._fetch_range(file_id, name, part, index, block, wanted_last)

    def _fetch_range(self, file_id: str, name: str, part: dict, index: int, block: int, wanted_last: int) -> bytes:
        """[block] (and a little after it) straight from Telegram, kept in the cache."""
        p_size = int(part["size"])
        last_block = (p_size - 1) // BLOCK
        last = min(last_block, max(wanted_last, block + AHEAD_RANDOM - 1))
        for b in range(block + 1, last + 1):  # stop before a block that's here already
            if self.cache.has(file_id, index, b):
                last = b - 1
                break
        start, stop = block * BLOCK, min(p_size, (last + 1) * BLOCK) - 1
        self._note(file_id, name, 0, +1)
        try:
            data = self.bg.run(self.account.read(int(part["chat_id"]), int(part["message_id"]), start, stop),
                               READ_TIMEOUT)
        except Exception as e:
            now = time.monotonic()
            if now - self.warned.get(file_id, -WARN_AGAIN) >= WARN_AGAIN:  # File Explorer asks again and again
                self.warned[file_id] = now
                log.warning(f"Reading {name} from Telegram failed: {type(e).__name__}: {e}")
            raise ReadError(f"Couldn't read {name} from Telegram: {e}") from e
        finally:
            self._note(file_id, name, 0, -1)
        self._note(file_id, name, len(data))
        for b in range(block, last + 1):
            piece = data[(b - block) * BLOCK:(b - block + 1) * BLOCK]
            if piece:
                self.cache.put(file_id, index, b, piece)
        return data[:BLOCK]

    # ── For Transfers ──
    def _note(self, file_id: str, name: str, size: int, running: int = 0) -> None:
        now = time.time()
        with self.guard:
            if running:
                left = self.fetching.get(file_id, 0) + running
                if left > 0:
                    self.fetching[file_id] = left
                else:
                    self.fetching.pop(file_id, None)
            seen = self.activity.get(file_id)
            if not seen or now - seen["at"] > 30:
                seen = self.activity[file_id] = {"name": name, "bytes": 0, "started": now, "at": now}
            seen["bytes"] += size
            seen["at"] = now

    def recent(self, seconds: float = 6) -> list:
        """Files being read from Telegram right now: [{name, bytes, speed}] for Transfers."""
        now = time.time()
        with self.guard:
            for key in [k for k, v in self.activity.items() if now - v["at"] > 60 and k not in self.fetching]:
                del self.activity[key]
            out = []
            for key, v in self.activity.items():
                if now - v["at"] <= seconds or key in self.fetching:  # a long fetch still shows
                    took = max(1.0, v["at"] - v["started"])
                    out.append({"name": v["name"], "bytes": v["bytes"], "speed": v["bytes"] / took})
            return out

    def copy_to(self, file_id: str, name: str, target: str, progress: Optional[callable] = None) -> None:
        """The whole file into [target] (before changing a file that's only on Telegram)."""
        total = int(self.place(file_id).get("size") or 0)
        done = 0
        with open(target, "wb") as f:
            while done < total:
                data = self.read(file_id, name, done, 8 * BLOCK)
                if not data:
                    raise ReadError(f"{name} ended early")
                f.write(data)
                done += len(data)
                if progress:
                    progress(done, total)


def _quiet(future) -> None:
    """A stream's own failure only means the reader fetches its blocks itself."""
    if not future.cancelled():
        future.exception()
