"""Reading your files straight from Telegram, for the drive.

The server only says which messages of your storage channel hold a file (/direct/locate); the bytes
come from Telegram with your own account, in 1 MB blocks that are kept in the BlockCache. A file read
from start to end (a copy, a video playing) is fetched several blocks ahead, so it streams at the
line's speed; a jump (seeking in a video) fetches only what's needed there.
"""

import logging
import threading
import time
from typing import Dict, Optional

from telestore_drive.blockcache import BLOCK, BlockCache

log = logging.getLogger("telestore.reader")
LOCATE_SECONDS = 600
AHEAD_SEQUENTIAL = 16  # blocks fetched at once while a file is read in order
AHEAD_RANDOM = 2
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
        return bytes(out)

    def _fetch(self, file_id: str, name: str, part: dict, index: int, block: int, wanted_last: int,
               sequential: bool) -> bytes:
        with self.guard:
            lock = self.locks.setdefault(file_id, threading.Lock())
        with lock:  # two readers of the same blocks wait for one fetch
            data = self.cache.get(file_id, index, block)
            if data is not None:
                return data
            p_size = int(part["size"])
            last_block = (p_size - 1) // BLOCK
            ahead = AHEAD_SEQUENTIAL if sequential else AHEAD_RANDOM
            last = min(last_block, max(wanted_last, block + ahead - 1))
            for b in range(block + 1, last + 1):  # stop before a block that's here already
                if self.cache.get(file_id, index, b) is not None:
                    last = b - 1
                    break
            start, stop = block * BLOCK, min(p_size, (last + 1) * BLOCK) - 1
            self._note(file_id, name, 0)
            try:
                data = self.bg.run(self.account.read(int(part["chat_id"]), int(part["message_id"]), start, stop),
                                   READ_TIMEOUT)
            except Exception as e:
                log.warning(f"Reading {name} from Telegram failed: {type(e).__name__}: {e}")
                raise ReadError(f"Couldn't read {name} from Telegram: {e}") from e
            self._note(file_id, name, len(data))
            for b in range(block, last + 1):
                piece = data[(b - block) * BLOCK:(b - block + 1) * BLOCK]
                if piece:
                    self.cache.put(file_id, index, b, piece)
            return data[:BLOCK]

    def _note(self, file_id: str, name: str, size: int) -> None:
        now = time.time()
        with self.guard:
            seen = self.activity.get(file_id)
            if not seen or now - seen["at"] > 30:
                seen = self.activity[file_id] = {"name": name, "bytes": 0, "started": now, "at": now}
            seen["bytes"] += size
            seen["at"] = now

    def recent(self, seconds: float = 6) -> list:
        """Files being read from Telegram right now: [{name, bytes, speed}] for Transfers."""
        now = time.time()
        with self.guard:
            for key in [k for k, v in self.activity.items() if now - v["at"] > 60]:
                del self.activity[key]
            out = []
            for v in self.activity.values():
                if now - v["at"] <= seconds:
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
