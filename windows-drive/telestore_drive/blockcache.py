"""Pieces of opened files kept on this PC, like Google Drive's "stream files" cache.

Files are read from Telegram in 1 MB blocks. Each block read is kept on disk (and the most recent
ones in memory too) up to a size limit; the least recently used go first when it's full. Opening the
same video or document again reads it from here instead of Telegram.
"""

import os
import threading
from collections import OrderedDict
from typing import Optional

BLOCK = 1024 * 1024  # Telegram's largest piece; every block starts at a multiple of it
MEMORY_BLOCKS = 48  # about 48 MB of the newest blocks also stay in memory


class BlockCache:
    def __init__(self, folder: str, limit_bytes: int):
        self.folder = folder
        self.limit = max(BLOCK * 8, int(limit_bytes))
        self.lock = threading.Lock()
        self.index: "OrderedDict[str, int]" = OrderedDict()  # key -> size, least recently used first
        self.total = 0
        self.memory: "OrderedDict[str, bytes]" = OrderedDict()
        os.makedirs(folder, exist_ok=True)
        self._scan()

    @staticmethod
    def key(file_id: str, part: int, block: int) -> str:
        return f"{file_id}_{part}_{block}"

    def _path(self, key: str) -> str:
        return os.path.join(self.folder, key[:2], key)

    def _scan(self) -> None:
        """What's on disk from earlier runs, oldest used first."""
        found = []
        for root, _dirs, files in os.walk(self.folder):
            for name in files:
                path = os.path.join(root, name)
                if name.endswith(".tmp"):
                    _remove(path)
                    continue
                try:
                    st = os.stat(path)
                except OSError:
                    continue
                found.append((st.st_mtime, name, st.st_size))
        for _, name, size in sorted(found):
            self.index[name] = size
            self.total += size
        self._evict()

    def has(self, file_id: str, part: int, block: int) -> bool:
        """Whether the block is here (without reading it)."""
        key = self.key(file_id, part, block)
        with self.lock:
            return key in self.memory or key in self.index

    def get(self, file_id: str, part: int, block: int) -> Optional[bytes]:
        key = self.key(file_id, part, block)
        with self.lock:
            data = self.memory.get(key)
            if data is not None:
                self.memory.move_to_end(key)
                if key in self.index:
                    self.index.move_to_end(key)
                return data
            if key not in self.index:
                return None
            self.index.move_to_end(key)
        try:
            with open(self._path(key), "rb") as f:
                data = f.read()
            os.utime(self._path(key))  # keeps its place across restarts
        except OSError:
            with self.lock:
                self.total -= self.index.pop(key, 0)
            return None
        self._remember(key, data)
        return data

    def put(self, file_id: str, part: int, block: int, data: bytes) -> None:
        key = self.key(file_id, part, block)
        path = self._path(key)
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = f"{path}.{threading.get_ident()}.tmp"
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, path)
        except OSError:
            return  # a full disk only means it isn't kept
        with self.lock:
            self.total -= self.index.pop(key, 0)
            self.index[key] = len(data)
            self.total += len(data)
        self._remember(key, data)
        self._evict()

    def _remember(self, key: str, data: bytes) -> None:
        with self.lock:
            self.memory[key] = data
            self.memory.move_to_end(key)
            while len(self.memory) > MEMORY_BLOCKS:
                self.memory.popitem(last=False)

    def _evict(self) -> None:
        drop = []
        with self.lock:
            while self.total > self.limit and self.index:
                key, size = self.index.popitem(last=False)
                self.total -= size
                self.memory.pop(key, None)
                drop.append(key)
        for key in drop:
            _remove(self._path(key))

    def forget_file(self, file_id: str) -> None:
        """Drops every block of one file (it was deleted or replaced)."""
        prefix = f"{file_id}_"
        with self.lock:
            keys = [k for k in self.index if k.startswith(prefix)]
            for k in keys:
                self.total -= self.index.pop(k)
                self.memory.pop(k, None)
        for k in keys:
            _remove(self._path(k))

    def set_limit(self, limit_bytes: int) -> None:
        self.limit = max(BLOCK * 8, int(limit_bytes))
        self._evict()

    def clear(self) -> None:
        with self.lock:
            keys = list(self.index)
            self.index.clear()
            self.memory.clear()
            self.total = 0
        for k in keys:
            _remove(self._path(k))


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass

