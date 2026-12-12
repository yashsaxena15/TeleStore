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

from telestore_drive import logs, paths
from telestore_drive.api import ApiError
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
MB = 1024 ** 2
RECONNECT_SECONDS = 30
SPEED_TEST_PIECES = 64  # MB fetched by the speed test (at most)
LOW_SPACE = 2 * GB  # warn when the cache folder's drive has less free
LOG_PARENT, LOG_FOLDER_NAME = "/Home", "TeleStore Drive Logs"
LOG_FOLDER = f"{LOG_PARENT}/{LOG_FOLDER_NAME}"  # where Settings → Log → Send to TeleStore puts the log


def choose_cache_folder(wanted: str) -> tuple:
    """(the folder to use, a problem to show or ""): the chosen folder, or the default when it can't be
    used now (a USB drive that isn't plugged in)."""
    if wanted:
        try:
            os.makedirs(wanted, exist_ok=True)
            probe = os.path.join(wanted, ".telestore-write-test")
            with open(probe, "wb") as f:
                f.write(b"ok")
            os.remove(probe)
            return wanted, ""
        except OSError as e:
            return paths.cache_dir(), (f"The cache folder {wanted} can't be used ({e.strerror or e}); "
                                       "using the default folder on this PC for now.")
    return paths.cache_dir(), ""


class DriveService:
    def __init__(self, api, settings, api_id: int, api_hash: str):
        self.api, self.settings = api, settings
        self.bg = Background()
        self.account = tg.TelegramAccount(api_id, api_hash)
        cache, self.cache_problem = choose_cache_folder(settings.cache_folder)
        self.cache_folder = cache
        self.staging = os.path.join(cache, "staging")
        self.cache = BlockCache(os.path.join(cache, "blocks"), settings.cache_gb * GB)
        self.tree = Tree(api)
        self.reader = RemoteReader(api, self.account, self.bg, self.cache)
        self.uploads = Uploads(api, self.account, self.bg, paths.path("uploads.json"), settings.parallel,
                               settings.speed_limit_kb, on_failed=self._failed)
        self.fs = DriveFS(api, self.tree, self.reader, self.uploads, self.staging, on_problem=self._problem)
        self.uploads.on_done = self._uploaded
        self.mount: Optional[Mount] = None
        self.letter = ""
        self.telegram = "connecting"  # connecting, connected, signed out, or what's wrong
        self.problems = deque(maxlen=50)  # (time, text) for the tray
        self._connecting = threading.Lock()
        self._stopped = False

    # ── Start and stop ──
    def start(self) -> None:
        if self.cache_problem:
            self._problem(self.cache_problem)
        self._move_cache()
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
        self.reader.stop_all()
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

    def _move_cache(self) -> None:
        """After the cache folder changed: files waiting to upload move to the new one (none is lost);
        pieces of opened files are only a speed-up, so the old ones are deleted, not copied."""
        old = self.settings.cache_folder_used
        if self.cache_problem:
            return  # the chosen folder is away for now: keep the record of it
        if old and os.path.normcase(os.path.abspath(old)) != os.path.normcase(os.path.abspath(self.cache_folder)):
            old_staging = os.path.normcase(os.path.abspath(os.path.join(old, "staging")))
            moved = 0
            for job in self.uploads.all():
                if os.path.normcase(os.path.abspath(job.local)).startswith(old_staging + os.sep) and os.path.isfile(job.local):
                    target = os.path.join(self.staging, os.path.basename(job.local))
                    try:
                        shutil.move(job.local, target)
                        job.local = target
                        moved += 1
                    except OSError as e:
                        log.warning(f"Couldn't move {job.name} to the new cache folder: {e}")
            self.uploads.save_now()
            for sub in ("blocks", "staging"):
                shutil.rmtree(os.path.join(old, sub), ignore_errors=True)
            log.info(f"Cache folder moved from {old} to {self.cache_folder} ({moved} waiting uploads moved)")
        if self.settings.cache_folder_used != self.cache_folder:
            self.settings.cache_folder_used = self.cache_folder
            self.settings.save()

    def speed_test(self) -> str:
        """Fetches up to 64 MB of the last big file read through the drive straight from Telegram (as a
        copy does, nothing kept) and says how fast it came. Slow: call it off the window's thread."""
        last = self.reader.last_big
        if not last:
            return "Open or copy a file bigger than 10 MB from the drive first, then test with it."
        if self.telegram != "connected":
            return "Telegram isn't connected."
        file_id, name = last
        try:
            parts = self.reader.place(file_id).get("parts") or []
            if not parts:
                return f"{name} has no parts to read."
            part = max(parts, key=lambda p: int(p["size"]))
            pieces = min(SPEED_TEST_PIECES, -(-int(part["size"]) // MB))
            got, took = self.bg.run(self.account.speed_test(int(part["chat_id"]), int(part["message_id"]), pieces), 600)
        except Exception as e:
            log.warning(f"Speed test: {type(e).__name__}: {e}")
            return f"The test couldn't finish: {e}"
        speed = got / max(took, 0.001)
        text = f"{speed / MB:.1f} MB/s straight from Telegram ({got / MB:.0f} MB of {name} in {took:.1f} s)"
        log.info(f"Speed test: {text}")
        return text

    def send_logs(self) -> str:
        """Uploads every log file, as one text file, to TeleStore's "TeleStore Drive Logs" folder (through
        the upload queue, like a file copied into the drive). Says what happened."""
        if self.telegram != "connected":
            return "Telegram isn't connected, so the log can't be uploaded."
        name = time.strftime("drive-log %Y-%m-%d %H-%M-%S.txt")
        local = os.path.join(self.staging, f"log-{int(time.time() * 1000)}.txt")
        try:
            os.makedirs(self.staging, exist_ok=True)
            size = logs.bundle(local)
        except OSError as e:
            return f"Couldn't gather the log: {e}"
        try:
            self.api.create_folder(LOG_FOLDER_NAME, LOG_PARENT)
            self.tree.invalidate(LOG_PARENT)
        except ApiError as e:
            if e.status not in (400, 409):  # (it's there already)
                _remove(local)
                return f"Couldn't make the {LOG_FOLDER_NAME} folder: {e}"
        self.uploads.add(local, LOG_FOLDER, name, size)
        log.info(f"Sending the log to TeleStore as {LOG_FOLDER}/{name}")
        return f"Uploading {name} to {LOG_FOLDER_NAME} in TeleStore (see Transfers)."

    def _uploaded(self, job, file) -> None:
        self.fs.uploaded(job, file)
        if job.dest == LOG_FOLDER:  # a log sent from Settings: not a file of the drive's own
            _remove(job.local)
            self.tree.invalidate(LOG_FOLDER)

    def free_space(self) -> int:
        try:
            return shutil.disk_usage(self.cache_folder).free
        except OSError:
            return 0

    def waiting_bytes(self) -> int:
        return sum(j.size - min(j.sent, j.size) for j in self.uploads.pending())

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
        shutil.rmtree(self.staging, ignore_errors=True)
        for name in ("uploads.json",):
            try:
                os.remove(paths.path(name))
            except OSError:
                pass


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass
