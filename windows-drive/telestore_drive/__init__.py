"""TeleStore Drive for Windows: your TeleStore as a drive in File Explorer, like Google Drive for desktop.

A background app (tray icon, starts with Windows) mounts a drive such as T: with three folders: Home,
Starred and Trash. File contents come straight from your own Telegram storage channel and go straight
to it; the TeleStore server only keeps the list of files (names, folders, which messages hold them).
See windows-drive/README.md.
"""

__version__ = "1.0.0"
APP_NAME = "TeleStore Drive"
DEFAULT_SERVER = "https://telegram.backendforge.qd.je"
