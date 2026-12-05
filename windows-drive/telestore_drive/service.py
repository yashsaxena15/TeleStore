"""Everything behind the drive, put together: the Telegram connection, the piece cache, the upload
queue, the file tree and the mounted drive. The tray app (ui/) starts it and shows its state."""

import asyncio
import logging
import os
import shutil
import sys
import threading
import time
from collections import deque
from typing import Optional

from telestore_drive import paths
from telestore_drive import telegram as tg
from telestore_drive.background import Background
from telestore_drive.blockcache import BlockCache
from telestore_drive.fs import DriveFS
from telestore_drive.mount import Mount, free_letters
from telestore_drive.reader import RemoteReader
from telestore_drive.tree import Tree
from telestore_drive.uploads import Uploads

log = logging.getLogger("telestore.service")
GB = 1024 ** 3
RECONNECT_SECONDS = 30


class DriveService:
    def __init__(self, api, settings, api_id: int, api_hash: str):
        self.api, self.settings = api, settings
        self.bg = Background()
        self.account = tg.TelegramAccount(api_id, api_hash)
        cache = paths.cache_dir()
        self.cache = BlockCache(os.path.join(cache, "blocks"), settings.cache_gb * GB)
        self.tree = Tree(api)
        self.reader = RemoteReader(api, self.account, self.bg, self.cache)
        self.uploads = Uploads(api, self.account, self.bg, paths.path("uploads.json"), settings.parallel,
                               settings.speed_limit_kb, on_failed=self._failed)
        self.fs = DriveFS(api, self.tree, self.reader, self.uploads, os.path.join(cache, "staging"),
                          on_problem=self._problem)
        self.uploads.on_done = self.fs.uploaded
        self.mount: Optional[Mount] = None
        self.letter = ""
        self.telegram = "connecting"  # connecting, connected, signed out, or what's wrong
        self.problems = deque(maxlen=50)  # (time, text) for the tray
        self._connecting = threading.Lock()
        self._stopped = False

    # ── Start and stop ──
    def start(self) -> None:
        self.fs.restore_pending()
        self.uploads.start()
        self.connect_telegram()

    def mount_drive(self) -> Optional[str]:
        """Mounts the drive; returns what went wrong, or None."""
        if sys.platform == "win32":
            letters = free_letters(self.settings.drive_letter)
            if not letters:
                return "No drive letter is free."
            self.letter = letters[0]
            point = f"{self.letter}:"
        else:
            point = os.path.join(paths.data_dir(), "mnt")
            os.makedirs(point, exist_ok=True)
            self.letter = point
        self.mount = Mount(self.fs, point)
        if self.mount.start():
            log.info(f"The drive is at {point}")
            return None
        return self.mount.error or "The drive didn't start."

    @property
    def root(self) -> str:
        return f"{self.letter}:\\" if sys.platform == "win32" else self.letter

    def stop(self) -> None:
        self._stopped = True
        self.uploads.stop()
        try:
            self.bg.run(self.account.stop(), 10)
        except Exception:
            pass
        if self.mount:
            self.mount.stop()

    # ── Telegram ──
    def connect_telegram(self) -> None:
        """Connects in the background, trying again every half minute (no network yet after Windows starts)."""
        if self._connecting.acquire(blocking=False):
            self.bg.submit(self._connect())

    async def _connect(self) -> None:
        try:
            while not self._stopped:
                if not tg.has_saved_session():
                    self.telegram = "signed out"
                    return
                try:
                    await self.account.start()
                except tg.TelegramError as e:  # signed out by Telegram: needs signing in again
                    self.telegram = str(e)
                    return
                except Exception as e:
                    self.telegram = f"Can't reach Telegram ({type(e).__name__}); trying again"
                    log.warning(f"Connecting to Telegram: {e}")
                    await asyncio.sleep(RECONNECT_SECONDS)
                    continue
                self.telegram = "connected"
                self.uploads.set_telegram_ready(True)
                return
        finally:
            self._connecting.release()

    def telegram_name(self) -> str:
        from telestore_drive import secure_store
        return (secure_store.load(tg.SESSION_FILE) or {}).get("name") or ""

    def disconnect_telegram(self) -> None:
        self.uploads.set_telegram_ready(False)
        try:
            self.bg.run(self.account.stop(), 10)
        except Exception:
            pass
        self.account.client = None
        self.account.fast = None
        tg.forget_session()
        self.telegram = "signed out"

    # ── For the tray ──
    def _problem(self, text: str) -> None:
        self.problems.append((time.time(), text))

    def _failed(self, job) -> None:
        self.problems.append((time.time(), f"Couldn't upload {job.name}: {job.error}"))

    def set_cache_gb(self, gb: int) -> None:
        self.cache.set_limit(gb * GB)

    def forget_everything(self) -> None:
        """Signing out: waiting uploads, the cache and this PC's copies all go."""
        for job in self.uploads.all():
            self.uploads.cancel(job.id)
        self.uploads.save_now()
        self.cache.clear()
        shutil.rmtree(os.path.join(paths.cache_dir(), "staging"), ignore_errors=True)
        for name in ("uploads.json",):
            try:
                os.remove(paths.path(name))
            except OSError:
                pass
