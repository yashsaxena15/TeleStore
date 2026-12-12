"""The drive's log (drive.log in the app's folder, with up to three older ones next to it): keeping the
noise out of it, and reading it back for Settings → Log (view, copy the last minutes, send to TeleStore).
"""

import logging
import os
import re
import time
from datetime import datetime
from typing import List

from telestore_drive import paths

LOG_NAME = "drive.log"
OLD_LOGS = 3  # drive.log.1 … drive.log.3
_STAMP = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})")


class Noise(logging.Filter):
    """Leaves out what a dropped connection makes the libraries say over and over: asyncio's
    "socket.send() raised exception" (a dozen lines every few seconds while the network is down) and
    the "Task exception was never retrieved" tracebacks of Pyrogram's own connection tasks. Neither is
    something to act on, and they buried the lines that matter."""

    def filter(self, record: logging.LogRecord) -> bool:
        if record.name != "asyncio":
            return True
        try:
            text = record.getMessage()
        except Exception:
            return True
        if text.startswith("socket.send() raised exception"):
            return False
        if text.startswith("Task exception was never retrieved") and "pyrogram" in _context(record, text):
            return False
        return True


def _context(record: logging.LogRecord, text: str) -> str:
    """The message with its traceback, where the library that failed shows."""
    extra = ""
    if record.exc_info:
        try:
            extra = logging.Formatter().formatException(record.exc_info)
        except Exception:
            pass
    return text + extra


def log_path() -> str:
    return paths.path(LOG_NAME)


def log_files() -> List[str]:
    """The log files there are, oldest first."""
    base = log_path()
    names = [f"{base}.{n}" for n in range(OLD_LOGS, 0, -1)] + [base]
    return [n for n in names if os.path.isfile(n)]


def read_tail(max_bytes: int = 512 * 1024) -> str:
    """The end of the log (at most [max_bytes], from the start of a line), the older files first if
    the newest is shorter than that."""
    parts, left = [], max_bytes
    for name in reversed(log_files()):
        try:
            size = os.path.getsize(name)
            with open(name, "rb") as f:
                if size > left:
                    f.seek(size - left)
                    data = f.read()
                    cut = data.find(b"\n")
                    data = data[cut + 1:] if cut >= 0 else data
                else:
                    data = f.read()
        except OSError:
            continue
        parts.append(data)
        left -= len(data)
        if left <= 0:
            break
    return b"".join(reversed(parts)).decode("utf-8", "replace")


def since(minutes: float, now: float = None) -> str:
    """Everything logged in the last [minutes] (a traceback stays with the line it belongs to)."""
    cutoff = (now if now is not None else time.time()) - minutes * 60
    out, keep = [], False
    for name in log_files():
        try:
            with open(name, "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    m = _STAMP.match(line)
                    if m:
                        try:
                            keep = datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S").timestamp() >= cutoff
                        except ValueError:
                            pass
                    if keep:
                        out.append(line)
        except OSError:
            continue
    return "".join(out)


def bundle(target: str) -> int:
    """Every log file, oldest first, into [target]; returns its size."""
    with open(target, "wb") as out:
        for name in log_files():
            try:
                with open(name, "rb") as f:
                    out.write(f"===== {os.path.basename(name)} =====\n".encode())
                    while True:
                        data = f.read(1024 * 1024)
                        if not data:
                            break
                        out.write(data)
            except OSError:
                continue
    return os.path.getsize(target)
