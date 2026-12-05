"""Putting the drive in File Explorer.

On Windows the drive is served through WinFsp (https://winfsp.dev), a free file system driver that the
installer adds once. It's mounted as a network drive (like a mapped drive): Windows then deletes from
it without trying to keep its own Recycle Bin on it, so a delete reaches TeleStore and goes to its
Trash. Elsewhere (the tests on Linux) the same code is mounted with libfuse.

The drive goes away when the app quits (WinFsp removes it when the process ends).
"""

import logging
import os
import string
import subprocess
import sys
import threading
import time
from typing import Optional

log = logging.getLogger("telestore.mount")
LABEL = "TeleStore"
WINFSP_URL = "https://winfsp.dev/rel/"


def winfsp_installed() -> bool:
    if sys.platform != "win32":
        return True
    import winreg
    for flags in (winreg.KEY_WOW64_32KEY, winreg.KEY_WOW64_64KEY):
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WinFsp", 0, winreg.KEY_READ | flags) as key:
                folder = str(winreg.QueryValueEx(key, "InstallDir")[0])
                if os.path.isfile(os.path.join(folder, "bin", "winfsp-x64.dll")):
                    return True
        except OSError:
            continue
    return False


def letter_in_use(letter: str) -> bool:
    return os.path.exists(f"{letter}:\\")


def free_letters(preferred: str = "") -> list:
    """Drive letters nothing uses now, the preferred one first."""
    from telestore_drive.settings import LETTERS
    order = ([preferred] if preferred else []) + [c for c in LETTERS if c != preferred]
    return [c for c in order if c in string.ascii_uppercase and not letter_in_use(c)]


def options(label: str = LABEL) -> dict:
    if sys.platform == "win32":
        # uid/gid -1: files belong to whoever runs the app
        return {"uid": -1, "gid": -1, "volname": label}
    return {}


def extra_args(label: str = LABEL) -> list:
    """Arguments mfusepy can't pass as -o options. WinFsp takes the network drive's prefix only as
    "--VolumePrefix=…" (as "-o VolumePrefix=…" it refuses to mount: STATUS_INVALID_PARAMETER)."""
    if sys.platform == "win32":
        return [rf"--VolumePrefix=\{label}\Drive"]
    return []


def _with_args(mfusepy, extra: list) -> None:
    """Adds [extra] to the arguments mfusepy hands to fuse_main (it builds them itself)."""
    if not extra or getattr(mfusepy.fuse_main_real, "telestore_extra", None) == extra:
        return
    import ctypes
    real = mfusepy.fuse_main_real

    def fuse_main_real(argc, argv, *rest):
        args = [argv[i] for i in range(argc)]
        args = args[:1] + [a.encode("utf-8") for a in extra] + args[1:]
        return real(len(args), (ctypes.c_char_p * len(args))(*args), *rest)
    fuse_main_real.telestore_extra = extra
    mfusepy.fuse_main_real = fuse_main_real


class Mount:
    def __init__(self, fs, mountpoint: str, label: str = LABEL):
        self.fs, self.mountpoint, self.label = fs, mountpoint, label
        self.thread: Optional[threading.Thread] = None
        self.error: Optional[str] = None
        self.finished = threading.Event()

    def start(self, wait: float = 15) -> bool:
        """Mounts in the background; True once the drive answers."""
        self.thread = threading.Thread(target=self._run, name="drive", daemon=True)
        self.thread.start()
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline:
            if self.finished.is_set():
                return False
            if self.mounted():
                return True
            time.sleep(0.2)
        return self.mounted()

    def mounted(self) -> bool:
        if sys.platform == "win32":
            return os.path.isdir(self.mountpoint + "\\")
        return os.path.ismount(self.mountpoint)

    def _run(self) -> None:
        try:
            import mfusepy  # loads WinFsp's (or libfuse's) library: only once it's needed
            _with_args(mfusepy, extra_args(self.label))
            mfusepy.FUSE(self.fs, self.mountpoint, foreground=True, nothreads=False, encoding="utf-8",
                         **options(self.label))
        except BaseException as e:  # never kill the app
            self.error = f"{type(e).__name__}: {e}"
            log.error(f"The drive stopped: {self.error}")
        finally:
            self.finished.set()

    def stop(self, wait: float = 10) -> None:
        """Takes the drive away (on Windows the app ending does it; this is for Linux and tests)."""
        if sys.platform == "win32" or not self.thread:
            return
        for tool in ("fusermount3", "fusermount"):
            try:
                if subprocess.run([tool, "-u", "-z", self.mountpoint], capture_output=True, timeout=10).returncode == 0:
                    break
            except (OSError, subprocess.TimeoutExpired):
                continue
        self.finished.wait(wait)
