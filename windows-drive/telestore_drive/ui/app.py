"""Start-up: one copy only, sign in to TeleStore and Telegram, mount the drive, then live in the tray."""

import logging
import os
import sys
import threading
import time
import traceback
from logging.handlers import RotatingFileHandler

from PySide6.QtCore import QEventLoop, QLockFile, QTimer
from PySide6.QtGui import QIcon
from PySide6.QtNetwork import QLocalServer, QLocalSocket
from PySide6.QtWidgets import QApplication, QMenu, QMessageBox, QProgressDialog, QSystemTrayIcon

from telestore_drive import APP_NAME, __version__, autostart, logs, paths, secure_store, updates
from telestore_drive import telegram as tg
from telestore_drive.api import ApiError, TeleStoreApi
from telestore_drive.mount import WINFSP_URL, winfsp_installed
from telestore_drive.service import LOW_SPACE, DriveService
from telestore_drive.uploads import group_stats
from telestore_drive.settings import Settings
from telestore_drive.ui import dialogs
from telestore_drive.ui.panel import Panel, TransfersTab, relaunch, size_text
from telestore_drive.ui.runner import Runner

AUTH_FILE = "telestore.auth"
CONFIG_FILE = "telegram.config"  # the Telegram app id the server gave (so the drive starts offline too)
SOCKET = "TeleStoreDrive-" + (os.getenv("USERNAME") or os.getenv("USER") or "user")
UPDATE_HOURS = 6
log = logging.getLogger("telestore")


def _logging() -> None:
    handler = RotatingFileHandler(logs.log_path(), maxBytes=5 * 1024 * 1024, backupCount=logs.OLD_LOGS, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s"))
    handler.addFilter(logs.Noise())
    root = logging.getLogger()
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    logging.getLogger("pyrogram").setLevel(logging.WARNING)

    def unhandled(kind, value, tb):  # the windowed app has no console: errors go to the log
        log.error("Unhandled error:\n" + "".join(traceback.format_exception(kind, value, tb)))
    sys.excepthook = unhandled
    threading.excepthook = lambda a: unhandled(a.exc_type, a.exc_value, a.exc_traceback)


def _icon() -> QIcon:
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return QIcon(os.path.join(here, "assets", "logo.svg"))


def _wait(runner: Runner, work):
    """Runs [work] in the background while windows stay responsive; returns its result or raises."""
    box = {}
    loop = QEventLoop()

    def done(value):
        box["value"] = value
        loop.quit()

    runner.run(work, done, done)
    loop.exec()
    if isinstance(box.get("value"), Exception):
        raise box["value"]
    return box.get("value")


class App:
    def __init__(self, background: bool):
        self.qt = QApplication.instance() or QApplication(sys.argv)
        self.qt.setApplicationName(APP_NAME)
        self.qt.setApplicationVersion(__version__)
        self.qt.setStyle("Fusion")
        self.qt.setQuitOnLastWindowClosed(False)  # it lives in the tray
        self.qt.setWindowIcon(_icon())
        self.qt.setStyleSheet("QLabel#muted { color: palette(placeholder-text); }")
        self.background = background
        self.runner = Runner()
        self.settings = Settings.load()
        self.service = None
        self.panel = None
        self.tray = None
        self.lock = None
        self.server = None
        self._shown_problem = 0.0
        self._seen_notifications = None
        self._quitting = False
        self._group_states = {}  # group id -> its state at the last tick (to notice one finishing)
        self._space_warned = 0.0

    # ── One copy ──
    def single(self) -> bool:
        self.lock = QLockFile(paths.path("drive.lock"))
        self.lock.setStaleLockTime(0)
        if self.lock.tryLock(8000):  # (a relaunch waits for the copy that's quitting)
            QLocalServer.removeServer(SOCKET)
            self.server = QLocalServer()
            self.server.newConnection.connect(self._other_copy)
            self.server.listen(SOCKET)
            return True
        sock = QLocalSocket()  # already running: show its window instead
        sock.connectToServer(SOCKET)
        if sock.waitForConnected(2000):
            sock.write(b"show")
            sock.waitForBytesWritten(2000)
        return False

    def _other_copy(self) -> None:
        conn = self.server.nextPendingConnection()
        if conn:
            conn.close()
        self.show_panel()

    # ── Sign-in ──
    def telestore(self):
        saved = secure_store.load(AUTH_FILE) or {}
        if saved.get("token") and saved.get("server") == self.settings.server:
            api = TeleStoreApi(self.settings.server, saved["token"])
            try:
                _wait(self.runner, api.check)
                return api
            except ApiError as e:
                if e.status != 401:
                    log.warning(f"TeleStore not reachable at start ({e}); starting with the saved sign-in")
                    return api  # no network yet (e.g. right after Windows starts): carry on
                secure_store.forget(AUTH_FILE)
        d = dialogs.LoginDialog(self.runner, self.settings.server, self.settings.username)
        if not d.exec():
            return None
        self.settings.server = d.api.server
        self.settings.username = d.username.text().strip()
        self.settings.save()
        secure_store.save(AUTH_FILE, {"server": d.api.server, "token": d.api.token})
        return d.api

    def telegram_config(self, api):
        try:
            config = _wait(self.runner, api.direct_config)
            secure_store.save(CONFIG_FILE, {"api_id": config["api_id"], "api_hash": config["api_hash"]})
            return config
        except ApiError as e:
            saved = secure_store.load(CONFIG_FILE)
            if saved and e.status not in (401, 403):
                return saved
            if e.status == 403:
                QMessageBox.critical(None, APP_NAME, "This TeleStore account can't upload, so it can't use "
                                     "TeleStore Drive. Ask the admin to turn uploads on for it.")
            else:
                QMessageBox.critical(None, APP_NAME, f"TeleStore Drive can't start: {e}")
            return None

    def connect_telegram(self, parent=None) -> bool:
        config = secure_store.load(CONFIG_FILE) or {}
        d = dialogs.TelegramDialog(self.runner, int(config["api_id"]), config["api_hash"], parent)
        return bool(d.exec())

    # ── Running ──
    def run(self) -> int:
        _logging()
        log.info(f"TeleStore Drive {__version__} starting")
        if not self.single():
            return 0
        if not winfsp_installed():
            QMessageBox.critical(None, APP_NAME, "TeleStore Drive needs WinFsp, the free driver that puts the drive in "
                                 f"File Explorer. Install TeleStore Drive again, or get WinFsp from {WINFSP_URL}")
            return 1
        while True:
            api = self.telestore()
            if api is None:
                return 0
            config = self.telegram_config(api)
            if config is None:
                return 1
            break
        if not tg.has_saved_session():
            self.connect_telegram()  # (it can be skipped and done later in Settings)

        self.service = DriveService(api, self.settings, int(config["api_id"]), config["api_hash"])
        self.service.start()
        problem = self.service.mount_drive()
        if problem:
            QMessageBox.critical(None, APP_NAME, f"The drive couldn't be added to File Explorer: {problem}")
        if self.settings.start_with_windows and autostart.available() and not autostart.enabled():
            try:
                autostart.set_enabled(True)
            except OSError:
                pass

        self.panel = Panel(self.service, self.settings, self.runner, api)
        self.panel.quit_button.clicked.connect(self.quit)
        self.panel.settings_tab.changed.connect(self._setting)
        self._tray()
        # Windows shutting down or signing out: save where every upload is, so it carries on after
        self.qt.commitDataRequest.connect(lambda *_: self.service.uploads.save_now())
        self.qt.aboutToQuit.connect(self.service.uploads.save_now)
        if not self.background:
            self.show_panel()
            self.panel.open_drive()

        self.timer = QTimer()
        self.timer.timeout.connect(self._tick)
        self.timer.start(5000)
        self.notify_timer = QTimer()
        self.notify_timer.timeout.connect(self._poll_notifications)
        self.notify_timer.start(60_000)
        QTimer.singleShot(3000, self._poll_notifications)
        if self.settings.check_updates:
            QTimer.singleShot(20_000, lambda: self.check_updates(quiet=True))
            self.update_timer = QTimer()
            self.update_timer.timeout.connect(lambda: self.check_updates(quiet=True))
            self.update_timer.start(UPDATE_HOURS * 3600 * 1000)
        return self.qt.exec()

    def _tray(self) -> None:
        self.tray = QSystemTrayIcon(_icon())
        self.tray.setToolTip(APP_NAME)
        menu = QMenu()
        menu.addAction("Open drive", self.panel.open_drive)
        menu.addAction("Show TeleStore Drive", self.show_panel)
        menu.addAction("Open the website", lambda: __import__("webbrowser").open(self.settings.server))
        menu.addSeparator()
        menu.addAction("Pause all uploads", self.service.uploads.pause_all)
        menu.addAction("Resume all uploads", self.service.uploads.resume_all)
        menu.addSeparator()
        menu.addAction("Quit", self.quit)
        self.tray.setContextMenu(menu)
        self.tray.activated.connect(lambda reason: self.show_panel() if reason in (
            QSystemTrayIcon.Trigger, QSystemTrayIcon.DoubleClick) else None)
        self.tray.show()

    def show_panel(self) -> None:
        if not self.panel:
            return
        self.panel.show()
        self.panel.raise_()
        self.panel.activateWindow()

    def message(self, text: str, title: str = APP_NAME) -> None:
        if self.tray:
            self.tray.showMessage(title, text, QSystemTrayIcon.Information, 8000)

    def _tick(self) -> None:
        """Problems (a file that couldn't open or upload) show as a tray message, at most one every half minute."""
        s = self.service
        if s.problems and time.time() - self._shown_problem > 30:
            when, text = s.problems[-1]
            if when > self._shown_problem:
                self._shown_problem = time.time()
                self.message(text)
        groups = group_stats(s.uploads.all())
        self.tray.setToolTip(f"{APP_NAME}\n" + TransfersTab.summary_text(groups))
        self._finished(groups)
        self._space()

    def _finished(self, groups) -> None:
        """A tray message when a folder (or a batch of files) has finished uploading."""
        for g in groups:
            before = self._group_states.get(g["id"])
            if before and before != "done" and g["state"] == "done":
                what = g["name"] if g["single"] or g["folder"] else f"{g['files']} files to {g['name']}"
                more = "" if g["single"] else f" ({g['files']} files, {size_text(g['size'])})"
                self.message(f"{what}{more} is uploaded.", "Upload finished")
            elif before and before != "failed" and g["state"] == "failed":
                self.message(f"{g['failed']} file(s) of {g['name']} couldn't be uploaded. Open Transfers to retry.",
                             "Upload failed")
        self._group_states = {g["id"]: g["state"] for g in groups}

    def _space(self) -> None:
        """Warns (every 10 minutes at most) when the cache folder's drive is nearly full while files wait."""
        s = self.service
        waiting = s.waiting_bytes()
        free = s.free_space()
        if waiting and free and free < LOW_SPACE and time.time() - self._space_warned > 600:
            self._space_warned = time.time()
            self.message(f"Only {size_text(free)} is free where TeleStore Drive keeps files waiting to upload "
                         f"({s.cache_folder}). Free some space or choose another cache folder in Settings.",
                         "Low disk space")

    def _poll_notifications(self) -> None:
        def shown(body):
            if isinstance(body, Exception) or not isinstance(body, dict):
                return
            items = body.get("items") or []
            ids = {n.get("id") for n in items}
            if self._seen_notifications is not None:
                for n in items:
                    if n.get("id") not in self._seen_notifications and not n.get("read"):
                        self.message(n.get("body") or "", n.get("title") or APP_NAME)
                        break
            self._seen_notifications = (self._seen_notifications or set()) | ids
        self.runner.run(lambda: self.service.api.notifications(30), shown, lambda e: None)

    # ── Settings' actions ──
    def _setting(self, what: str) -> None:
        if what == "telegram":
            if self.service.telegram == "connected":
                if dialogs.confirm(self.panel, "Disconnect Telegram", "Disconnect Telegram? The drive can't open "
                                   "or upload files until you connect again."):
                    self.service.disconnect_telegram()
            elif tg.has_saved_session() and self.service.telegram != "signed out":
                self.service.connect_telegram()
            elif self.connect_telegram(self.panel):
                self.service.telegram = "connecting"
                self.service.connect_telegram()
            self.panel.settings_tab.refresh()
        elif what == "restart":
            if dialogs.confirm(self.panel, "Restart", "Restart TeleStore Drive now to use the new setting? "
                               "Uploads carry on after it starts again."):
                self.quit(restart=True)
        elif what == "signout":
            if dialogs.confirm(self.panel, "Sign out", "Sign out of TeleStore Drive? The drive is removed from this PC, "
                               "uploads that haven't finished are cancelled, and the files kept on this PC are "
                               "deleted. Your files in TeleStore stay as they are."):
                self.sign_out()
        elif what == "update":
            self.check_updates(quiet=False)

    def sign_out(self) -> None:
        self.service.forget_everything()
        self.service.disconnect_telegram()
        try:
            self.service.api.logout()
        finally:
            secure_store.forget(AUTH_FILE)
            secure_store.forget(CONFIG_FILE)
        self.quit(restart=True, ask=False)

    def check_updates(self, quiet: bool) -> None:
        def found(release):
            if isinstance(release, Exception):
                if not quiet:
                    QMessageBox.warning(self.panel, "Updates", str(release))
                return
            if release is None:
                if not quiet:
                    QMessageBox.information(self.panel, "Updates", f"TeleStore Drive {__version__} is the newest.")
                return
            if not updates.installed():
                if not quiet:
                    QMessageBox.information(self.panel, "Updates", f"TeleStore Drive {release.version} is out: "
                                            f"{release.page_url}")
                return
            if quiet:
                self.message(f"TeleStore Drive {release.version} is ready to install. Open Settings › Check now.")
                return
            if dialogs.confirm(self.panel, "Update", f"Install TeleStore Drive {release.version} now? "
                               "The drive closes for a moment and opens again."):
                self.install(release)
        self.runner.run(lambda: updates.check(self.settings.update_channel), found, found)

    def install(self, release) -> None:
        bar = QProgressDialog("Downloading the update…", "Cancel", 0, 100, self.panel)
        bar.setWindowTitle("Update")
        bar.show()
        state = {"cancel": False}
        bar.canceled.connect(lambda: state.update(cancel=True))

        def progress(done, total):
            return not state["cancel"]

        def downloaded(path):
            bar.close()
            if isinstance(path, Exception):
                if not state["cancel"]:
                    QMessageBox.warning(self.panel, "Update", str(path))
                return
            try:
                updates.run_installer(path, quiet=True)
            except OSError as e:  # the installer didn't start: keep running as before
                QMessageBox.warning(self.panel, "Update", f"The installer didn't start: {e}")
                return
            self.quit(ask=False)
        self.runner.run(lambda: updates.download(release, progress), downloaded, downloaded)

    def quit(self, restart: bool = False, ask: bool = True) -> None:
        if self._quitting:
            return
        waiting = [j for j in self.service.uploads.all() if j.status != "done"] if self.service else []
        if ask and waiting and not dialogs.confirm(
                self.panel, "Quit", f"{len(waiting)} file(s) haven't finished uploading. They carry on the next time "
                "TeleStore Drive starts, but the drive closes now. Quit?"):
            return
        self._quitting = True
        if self.tray:
            self.tray.hide()
        if self.service:
            self.service.stop()
        if restart:
            relaunch()
        if self.lock:
            self.lock.unlock()
        logging.shutdown()
        os._exit(0)  # the drive's threads are blocked in WinFsp: ending the process removes the drive


def main() -> None:
    if os.name == "nt":
        try:  # its own taskbar icon and name instead of python's
            import ctypes
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("TeleStore.Drive")
        except Exception:
            pass
    sys.exit(App(background="--background" in sys.argv).run())
