"""Where the app keeps its settings and sign-ins (roaming) and its cache of file pieces (local)."""

import os
import sys


def data_dir() -> str:
    """%APPDATA%\\TeleStore Drive on Windows (~/.config/telestore-drive elsewhere); TELESTORE_DRIVE_HOME overrides."""
    base = os.getenv("TELESTORE_DRIVE_HOME")
    if not base:
        if sys.platform == "win32":
            base = os.path.join(os.getenv("APPDATA") or os.path.expanduser("~"), "TeleStore Drive")
        else:
            base = os.path.join(os.path.expanduser("~"), ".config", "telestore-drive")
    os.makedirs(base, exist_ok=True)
    return base


def cache_dir() -> str:
    """The default cache folder, %LOCALAPPDATA%\\TeleStore Drive\\cache: pieces of opened files and files
    waiting to upload (Settings can put it elsewhere: see service.DriveService.cache_folder)."""
    base = os.getenv("TELESTORE_DRIVE_HOME")
    if base:
        base = os.path.join(base, "cache")
    elif sys.platform == "win32":
        base = os.path.join(os.getenv("LOCALAPPDATA") or os.path.expanduser("~"), "TeleStore Drive", "cache")
    else:
        base = os.path.join(os.path.expanduser("~"), ".cache", "telestore-drive")
    os.makedirs(base, exist_ok=True)
    return base


def path(name: str) -> str:
    return os.path.join(data_dir(), name)
