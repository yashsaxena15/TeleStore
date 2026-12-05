"""The app's own settings (not secret)."""

import json
import os
from dataclasses import asdict, dataclass, fields

from telestore_drive import DEFAULT_SERVER, paths

LETTERS = "TSRQPONMLKJIHGFEDUVWXYZ"  # T: first (for TeleStore), then the usual free ones


def _int(value, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


@dataclass
class Settings:
    server: str = DEFAULT_SERVER
    username: str = ""
    drive_letter: str = "T"
    cache_gb: int = 10  # how much of opened files is kept on this PC
    cache_folder: str = ""  # where opened files' pieces and files waiting to upload are kept ("" = the default)
    cache_folder_used: str = ""  # the folder the last run used (to move waiting uploads when it changes)
    start_with_windows: bool = True
    parallel: int = 2  # files uploaded at once
    speed_limit_kb: int = 0  # 0 = no cap
    check_updates: bool = True
    update_channel: str = "beta"  # beta (every new build) or stable (tested releases only)

    @classmethod
    def load(cls) -> "Settings":
        try:
            with open(paths.path("settings.json"), encoding="utf-8") as f:
                raw = json.load(f)
            if not isinstance(raw, dict):
                raw = {}
        except (OSError, ValueError):
            raw = {}
        known = {f.name for f in fields(cls)}
        s = cls(**{k: v for k, v in raw.items() if k in known})
        s.drive_letter = str(s.drive_letter or "T").strip(":").upper()[:1]
        if s.drive_letter not in LETTERS:
            s.drive_letter = "T"
        s.cache_gb = min(500, max(1, _int(s.cache_gb, 10)))
        s.parallel = min(6, max(1, _int(s.parallel, 2)))
        s.speed_limit_kb = max(0, _int(s.speed_limit_kb, 0))
        s.cache_folder = str(s.cache_folder or "").strip()
        s.cache_folder_used = str(s.cache_folder_used or "").strip()
        s.start_with_windows = bool(s.start_with_windows)
        s.check_updates = bool(s.check_updates)
        s.update_channel = s.update_channel if s.update_channel in ("beta", "stable") else "beta"
        return s

    def save(self) -> None:
        target = paths.path("settings.json")
        with open(target + ".tmp", "w", encoding="utf-8") as f:
            json.dump(asdict(self), f, indent=2)
        os.replace(target + ".tmp", target)
