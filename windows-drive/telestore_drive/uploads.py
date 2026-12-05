"""Files copied or saved into the drive, uploaded in the background straight to your Telegram channel.

File Explorer finishes a copy as soon as the file is on this PC (in the drive's cache folder); then
each file goes up like on the website: the server says where it goes (/direct/prepare), its parts go
to Telegram with your own account, and the server records it (/direct/complete). The list is kept on
disk, so uploads carry on after a restart (parts already sent aren't sent again). A failed upload is
tried again a few times, waiting longer each time.
"""

import asyncio
import json
import logging
import os
import threading
import time
import uuid
from dataclasses import asdict, dataclass, field, fields
from typing import Callable, Dict, List, Optional

from telestore_drive.api import ApiError
from telestore_drive.parts import PartReader
from telestore_drive.ratelimit import RateLimit
from telestore_drive.telegram import TelegramError

log = logging.getLogger("telestore.uploads")
WAITING, UPLOADING, SAVING, DONE, FAILED = "waiting", "uploading", "saving", "done", "failed"
BACKOFF = (30, 60, 120, 300, 600)  # seconds before each retry; then it stays failed
KEEP_DONE = 100  # finished uploads kept in the list for Transfers


@dataclass
class Job:
    local: str  # the copy on this PC (in the drive's cache folder)
    dest: str  # its TeleStore folder ("/Home/…")
    name: str
    size: int
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    status: str = WAITING
    sent: int = 0
    speed: float = 0.0
    error: str = ""
    done_parts: Dict[str, int] = field(default_factory=dict)  # part number -> its Telegram message
    replaces: Optional[str] = None  # the server file this new version replaces
    attempts: int = 0
    retry_at: float = 0.0
    created: float = field(default_factory=time.time)
    finished: float = 0.0
    file_id: Optional[str] = None  # the server's id once saved


class Uploads:
    def __init__(self, api, account, background, store_path: str, parallel: int = 2, speed_limit_kb: int = 0,
                 on_done: Optional[Callable[[Job, Optional[dict]], None]] = None,
                 on_failed: Optional[Callable[[Job], None]] = None):
        self.api, self.account, self.bg = api, account, background
        self.store_path = store_path
        self.parallel = max(1, parallel)
        self.limit = RateLimit(speed_limit_kb * 1024)
        self.on_done, self.on_failed = on_done, on_failed
        self.lock = threading.Lock()
        self.jobs: Dict[str, Job] = {}
        self.tasks: Dict[str, asyncio.Task] = {}
        self.telegram_ready = False  # set once the Telegram account is connected
        self._dirty = False
        self._wake: Optional[asyncio.Event] = None
        self._stopping = False
        self._load()

    # ── The list on disk ──
    def _load(self) -> None:
        try:
            with open(self.store_path, encoding="utf-8") as f:
                raw = json.load(f)
        except (OSError, ValueError):
            raw = []
        known = {f.name for f in fields(Job)}
        for d in raw if isinstance(raw, list) else []:
            try:
                job = Job(**{k: v for k, v in d.items() if k in known})
            except TypeError:
                continue
            if job.status in (UPLOADING, SAVING):
                job.status = WAITING  # the app closed during it: carry on
            job.speed = 0.0
            self.jobs[job.id] = job

    def save_now(self) -> None:
        with self.lock:
            data = [asdict(j) for j in self.jobs.values()]
            self._dirty = False
        tmp = self.store_path + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f)
            os.replace(tmp, self.store_path)
        except OSError as e:
            log.warning(f"Couldn't save the upload list: {e}")

    def _changed(self) -> None:
        self._dirty = True  # saved within a second by the loop (not on every change)

    # ── From any thread ──
    def add(self, local: str, dest: str, name: str, size: int, replaces: Optional[str] = None) -> Job:
        job = Job(local=local, dest=dest, name=name, size=size, replaces=replaces)
        with self.lock:
            self.jobs[job.id] = job
        self._changed()
        self._poke()
        return job

    def get(self, job_id: Optional[str]) -> Optional[Job]:
        return self.jobs.get(job_id) if job_id else None

    def all(self) -> List[Job]:
        with self.lock:
            return list(self.jobs.values())

    def pending(self) -> List[Job]:
        """Uploads not finished yet (the drive shows their files from this PC)."""
        return [j for j in self.all() if j.status != DONE]

    def cancel(self, job_id: str, timeout: float = 30) -> None:
        """Stops an upload and takes it off the list (its file on this PC is left to the caller)."""
        if self._wake is not None:
            try:
                self.bg.run(self._cancel(job_id), timeout)
                return
            except Exception as e:
                log.warning(f"Cancelling an upload: {e}")
        with self.lock:
            self.jobs.pop(job_id, None)
        self._changed()

    def retry(self, job_id: str) -> None:
        job = self.jobs.get(job_id)
        if job and job.status == FAILED:
            job.status, job.error, job.attempts, job.retry_at = WAITING, "", 0, 0.0
            self._changed()
            self._poke()

    def clear_finished(self) -> None:
        with self.lock:
            for key in [k for k, j in self.jobs.items() if j.status == DONE]:
                del self.jobs[key]
        self._changed()

    def set_parallel(self, count: int) -> None:
        self.parallel = max(1, count)
        self._poke()

    def set_speed_limit(self, kb: int) -> None:
        self.limit.rate = max(0, kb) * 1024

    def set_telegram_ready(self, ready: bool) -> None:
        self.telegram_ready = ready
        self._poke()

    def _poke(self) -> None:
        if self._wake is not None:
            self.bg.loop.call_soon_threadsafe(self._wake.set)

    # ── The loop ──
    def start(self) -> None:
        self._main_future = self.bg.submit(self._main())

    def stop(self, timeout: float = 15) -> None:
        if self._wake is None:
            self.save_now()
            return
        try:
            self.bg.run(self._stop(), timeout)
        except Exception:
            pass
        self.save_now()

    async def _stop(self) -> None:
        self._stopping = True
        for task in list(self.tasks.values()):
            task.cancel()
        await asyncio.gather(*self.tasks.values(), return_exceptions=True)
        self._wake.set()
        main = getattr(self, "_main_future", None)
        if main is not None:
            await asyncio.wrap_future(main)

    async def _cancel(self, job_id: str) -> None:
        task = self.tasks.get(job_id)
        if task:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        with self.lock:
            self.jobs.pop(job_id, None)
        self._changed()

    async def _main(self) -> None:
        self._wake = asyncio.Event()
        last_save = time.monotonic()
        while not self._stopping:
            if self.telegram_ready:
                now = time.time()
                for job in sorted(self.all(), key=lambda j: j.created):
                    if len(self.tasks) >= self.parallel:
                        break
                    if job.status == WAITING and job.retry_at <= now and job.id not in self.tasks:
                        self.tasks[job.id] = asyncio.create_task(self._run(job))
            if self._dirty and time.monotonic() - last_save >= 1:
                await asyncio.to_thread(self.save_now)
                last_save = time.monotonic()
            self._wake.clear()
            try:
                await asyncio.wait_for(self._wake.wait(), 1)
            except asyncio.TimeoutError:
                pass

    async def _run(self, job: Job) -> None:
        try:
            file = await self._upload(job)
        except asyncio.CancelledError:
            if job.status != DONE:
                job.status, job.speed = WAITING, 0.0
            raise
        except Exception as e:
            job.attempts += 1
            job.speed = 0.0
            text = str(e) or type(e).__name__
            if not isinstance(e, (ApiError, TelegramError, OSError)):
                log.exception(f"Uploading {job.name} failed")
            if job.attempts < len(BACKOFF) and os.path.isfile(job.local):
                wait = BACKOFF[job.attempts - 1]
                job.status, job.retry_at, job.error = WAITING, time.time() + wait, f"{text} (trying again in {wait} s)"
            else:
                job.status, job.error = FAILED, text
                if self.on_failed:
                    self.on_failed(job)
            log.warning(f"Upload of {job.name} failed: {text}")
        else:
            job.status, job.error, job.speed, job.finished, job.sent = DONE, "", 0.0, time.time(), job.size
            job.file_id = (file or {}).get("id")
            self._prune()
            if self.on_done:  # on a worker thread: it may wait for the drive's lock, the loop mustn't
                asyncio.get_running_loop().run_in_executor(None, self._after, job, file)
        finally:
            self.tasks.pop(job.id, None)
            self._changed()
            if self._wake:
                self._wake.set()

    def _after(self, job: Job, file: Optional[dict]) -> None:
        try:
            self.on_done(job, file)
        except Exception:
            log.exception("After an upload")

    def _prune(self) -> None:
        with self.lock:
            done = sorted((j for j in self.jobs.values() if j.status == DONE), key=lambda j: j.finished)
            for job in done[:-KEEP_DONE]:
                del self.jobs[job.id]

    async def _upload(self, job: Job) -> Optional[dict]:
        if not os.path.isfile(job.local) or os.path.getsize(job.local) != job.size:
            raise OSError("The file on this PC changed or isn't there any more.")
        job.status, job.error = UPLOADING, ""
        plan = await asyncio.to_thread(self.api.prepare, job.dest, job.name, job.size)
        chat_id = int(plan["chat_id"])
        parts = plan["parts"]
        await self.account.ensure_chat(chat_id)
        done_before = sum(p["length"] for p in parts if str(p["part_index"]) in job.done_parts)
        meter = {"t": time.monotonic(), "bytes": done_before}

        for part in parts:
            key = str(part["part_index"])
            if key in job.done_parts:
                continue
            seen = {"n": 0}

            async def progress(current: int, total: int, base=done_before) -> None:
                await self.limit.take(max(0, current - seen["n"]))  # waiting here keeps the speed cap
                seen["n"] = current
                job.sent = base + current
                now = time.monotonic()
                if now - meter["t"] >= 1:
                    rate = max(0.0, (job.sent - meter["bytes"]) / (now - meter["t"]))
                    job.speed = rate if job.speed == 0 else job.speed * 0.6 + rate * 0.4
                    meter.update(t=now, bytes=job.sent)

            def reader(part=part):
                seen["n"] = 0
                return PartReader(job.local, part["start"], part["length"], part["file_name"])

            message_id = await self.account.send(chat_id, reader, part["file_name"], part["caption"], None, progress,
                                                 on_wait=lambda text: setattr(job, "error", text))
            job.done_parts[key] = message_id
            done_before += part["length"]
            self._changed()

        job.status, job.speed, job.sent = SAVING, 0.0, job.size
        ids = [(p["part_index"], job.done_parts[str(p["part_index"])]) for p in parts]
        try:
            body = await asyncio.to_thread(self.api.complete, job.dest, job.name, job.size, ids)
        except ApiError as e:
            if e.status == 409:  # saved already (the app closed right after saving it)
                return None
            if e.status == 400 and "part" in str(e).lower():
                job.done_parts = {}  # the parts sent before can't be used: send them again
            raise
        return (body or {}).get("file")
