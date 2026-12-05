"""Starting with Windows (like Google Drive): a value in the user's Run key, no administrator needed."""

import sys

RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
NAME = "TeleStore Drive"


def command() -> str:
    return f'"{sys.executable}" --background'


def available() -> bool:
    """Only the installed app (a frozen .exe) on Windows can start itself."""
    return sys.platform == "win32" and bool(getattr(sys, "frozen", False))


def set_enabled(on: bool) -> None:
    if not available():
        return
    import winreg
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as key:
        if on:
            winreg.SetValueEx(key, NAME, 0, winreg.REG_SZ, command())
        else:
            try:
                winreg.DeleteValue(key, NAME)
            except FileNotFoundError:
                pass


def enabled() -> bool:
    if not available():
        return False
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_READ) as key:
            return bool(winreg.QueryValueEx(key, NAME)[0])
    except OSError:
        return False
