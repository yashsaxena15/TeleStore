"""Reading your files straight from Telegram, for the drive.

The server only says which messages of your storage channel hold a file (/direct/locate); the bytes
come from Telegram with your own account, in 1 MB blocks that are kept in the BlockCache. A file read
from start to end (a copy, a video playing) is fetched several blocks ahead, so it streams at the
line's speed; a jump (seeking in a video) fetches only what's needed there.

While a file is read in order, the blocks after the current position are fetched in the background
before they're asked for (read-ahead), so bytes keep coming from Telegram while File Explorer takes
the ones already here: a copy runs smoothly instead of stopping every 16 MB to wait for the next ones.
"""

import logging
import threading
import time
from concurrent.futures import Future
from typing import Dict, Optional, Tuple

from telestore_drive.blockcache import BLOCK, BlockCache

log = logging.getLogger("telestore.reader")
LOCATE_SECONDS = 600
AHEAD_SEQUENTIAL = 16  # blocks fetched at once while a file is read in order
AHEAD_RANDOM = 2
KEEP_AHEAD = 8  # read-ahead starts when fewer blocks than this are here after the current position
READ_TIMEOUT = 180


class ReadError(OSError):
    pass


class RemoteReader:
    def __init__(self, api, account, background, cache: BlockCache):
        self.api, self.account, self.bg, self.cache = api, account, background, cache
        self.places: Dict[str, tuple] = {}
        self.locks: Dict[str, threading.Lock] = {}
        self.next_offset: Dict[str, int] = {}  # where the last read of each file ended
        self.activity: Dict[str, dict] = {}  # file id -> {name, bytes, started, at}: what's coming from Telegram
        self.guard = threading.Lock()
        self.fetching: Dict[str, int] = {}  # file id -> fetches from Telegram running now (for Transfers)
        # (file id, part) -> (first block, last block, its fetch): the read-ahead running for each file
        self.ahead: Dict[Tuple[str, int], Tuple[int, int, Future]] = {}

    def place(self, file_id: str) -> dict:
        known = self.places.get(file_id)
        if known and time.monotonic() - known[0] < LOCATE_SECONDS:
            return known[1]
        place = self.api.locate(file_id)
        self.places[file_id] = (time.monotonic(), place)
        return place

    def forget(self, file_id: str) -> None:
        self.places.pop(file_id, None)
        self.cache.forget_file(file_id)

    def read(self, file_id: str, name: str, offset: int, size: int) -> bytes:
        place = self.place(file_id)
        total = int(place.get("size") or 0)
        if offset >= total or size <= 0:
            return b""
        end = min(total, offset + size) - 1
        sequential = self.next_offset.get(file_id) == offset or offset == 0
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
                    data = self._fetch(file_id, name, part, index, block, hi // BLOCK, sequential)
                b_lo = lo - block * BLOCK if block == lo // BLOCK else 0
                b_hi = hi - block * BLOCK + 1 if block == hi // BLOCK else len(data)
                out += data[b_lo:b_hi]
        self.next_offset[file_id] = offset + len(out)
        if sequential and out:
            self._read_ahead(file_id, name, place, offset + len(out))
        return bytes(out)

    def _read_ahead(self, file_id: str, name: str, place: dict, position: int) -> None:
        """Starts fetching the next blocks after [position] in the background when few are here."""
        for index, part in enumerate(place.get("parts") or []):
            p_start, p_size = int(part["start"]), int(part["size"])
            if not p_start <= position < p_start + p_size:
                continue
            first = (position - p_start) // BLOCK
            last_block = (p_size - 1) // BLOCK
            missing = next((b for b in range(first, min(last_block, first + KEEP_AHEAD - 1) + 1)
                            if not self.cache.has(file_id, index, b)), None)
            if missing is None:
                return
            key = (file_id, index)
            with self.guard:
                running = self.ahead.get(key)
                if running and not running[2].done():
                    return
                last = min(last_block, missing + AHEAD_SEQUENTIAL - 1)
                for b in range(missing + 1, last + 1):  # stop before a block that's here already
                    if self.cache.has(file_id, index, b):
                        last = b - 1
                        break
                future = self.bg.submit(self._fetch_ahead(file_id, name, part, index, missing, last))
                self.ahead[key] = (missing, last, future)
            future.add_done_callback(lambda f: f.exception())  # its failure only means no read-ahead this time
            return

    async def _fetch_ahead(self, file_id: str, name: str, part: dict, index: int, first: int, last: int) -> None:
        p_size = int(part["size"])
        start, stop = first * BLOCK, min(p_size, (last + 1) * BLOCK) - 1
        self._note(file_id, name, 0, +1)
        try:
            data = await self.account.read(int(part["chat_id"]), int(part["message_id"]), start, stop)
        except Exception as e:
            log.info(f"Reading ahead in {name} failed ({type(e).__name__}: {e})")
            return
        finally:
            self._note(file_id, name, 0, -1)
        self._note(file_id, name, len(data))
        for b in range(first, last + 1):
            piece = data[(b - first) * BLOCK:(b - first + 1) * BLOCK]
            if piece:
                self.cache.put(file_id, index, b, piece)

    def _wait_ahead(self, file_id: str, index: int, block: int) -> None:
        """When the read-ahead is already fetching [block], waits for it instead of asking twice."""
        with self.guard:
            running = self.ahead.get((file_id, index))
        if running and running[0] <= block <= running[1] and not running[2].done():
            try:
                running[2].result(READ_TIMEOUT)
            except Exception:
                pass  # fetched below instead

    def _fetch(self, file_id: str, name: str, part: dict, index: int, block: int, wanted_last: int,
               sequential: bool) -> bytes:
        with self.guard:
            lock = self.locks.setdefault(file_id, threading.Lock())
        with lock:  # two readers of the same blocks wait for one fetch
            data = self.cache.get(file_id, index, block)
            if data is not None:
                return data
            self._wait_ahead(file_id, index, block)
            data = self.cache.get(file_id, index, block)
            if data is not None:
                return data
            p_size = int(part["size"])
            last_block = (p_size - 1) // BLOCK
            ahead = AHEAD_SEQUENTIAL if sequential else AHEAD_RANDOM
            last = min(last_block, max(wanted_last, block + ahead - 1))
            for b in range(block + 1, last + 1):  # stop before a block that's here already
                if self.cache.has(file_id, index, b):
                    last = b - 1
                    break
            with self.guard:
                running = self.ahead.get((file_id, index))
            if running and not running[2].done() and block < running[0] <= last:
                last = running[0] - 1  # the read-ahead is fetching from there
            start, stop = block * BLOCK, min(p_size, (last + 1) * BLOCK) - 1
            self._note(file_id, name, 0, +1)
            try:
                data = self.bg.run(self.account.read(int(part["chat_id"]), int(part["message_id"]), start, stop),
                                   READ_TIMEOUT)
            except Exception as e:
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
