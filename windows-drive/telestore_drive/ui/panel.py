"""The window the tray icon opens, like Google Drive's: storage used, transfers, notifications and settings."""

import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone

from PySide6.QtCore import Qt, QTimer, QUrl, Signal
from PySide6.QtGui import QDesktopServices
from PySide6.QtWidgets import (QApplication, QCheckBox, QComboBox, QFileDialog, QFormLayout, QHBoxLayout, QLabel, QListWidget,
                               QListWidgetItem, QMenu, QProgressBar, QPushButton, QSpinBox, QTabWidget, QTreeWidget,
                               QTreeWidgetItem, QVBoxLayout, QWidget)

from telestore_drive import __version__, autostart, logs
from telestore_drive.mount import free_letters
from telestore_drive.uploads import DONE, FAILED, PAUSED, SAVING, UPLOADING, WAITING, eta_text, group_stats
from telestore_drive.ui.dialogs import note


def size_text(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} TB"


def ago(value) -> str:
    try:
        when = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        secs = (datetime.now(timezone.utc) - when).total_seconds()
    except (TypeError, ValueError):
        return ""
    for limit, div, unit in ((60, 1, "s"), (3600, 60, "min"), (86400, 3600, "h"), (10 ** 12, 86400, "d")):
        if secs < limit:
            return f"{int(secs // div)} {unit} ago"
    return ""


def open_folder(path: str) -> None:
    if sys.platform == "win32":
        os.startfile(path)  # type: ignore[attr-defined]
    else:
        QDesktopServices.openUrl(QUrl.fromLocalFile(path))


class TransfersTab(QWidget):
    """Uploads by folder (or by files copied in together), with files inside; the rows are updated in
    place, so the list keeps where it's scrolled to."""

    MAX_CHILDREN = 500

    def __init__(self, service):
        super().__init__()
        self.service = service
        self.summary = QLabel()
        self.summary.setWordWrap(True)
        self.pause_button = QPushButton("Pause all")
        self.pause_button.clicked.connect(self._pause_all)
        clear = QPushButton("Clear finished")
        clear.clicked.connect(lambda: (service.uploads.clear_finished(), self.refresh()))
        top = QHBoxLayout()
        top.addWidget(self.summary, 1)
        top.addWidget(self.pause_button)
        top.addWidget(clear)
        self.tree = QTreeWidget()
        self.tree.setHeaderLabels(["Name", "Progress"])
        self.tree.setColumnCount(2)
        self.tree.header().setStretchLastSection(True)
        self.tree.setColumnWidth(0, 190)
        self.tree.setUniformRowHeights(True)
        self.tree.setContextMenuPolicy(Qt.CustomContextMenu)
        self.tree.customContextMenuRequested.connect(self._menu)
        self.tree.itemExpanded.connect(lambda item: self.refresh())
        self.hint = note("Right-click a row to pause, resume, retry or cancel it.")
        layout = QVBoxLayout(self)
        layout.addLayout(top)
        layout.addWidget(self.tree, 1)
        layout.addWidget(self.hint)
        self.groups = {}  # group id -> its row
        self.files = {}  # job id -> its row
        self.reading = None  # the "Opening from Telegram" row
        self.speeds = {}  # group id -> smoothed speed (for the time left)

    # ── Summary ──
    @staticmethod
    def summary_text(groups, reading=()) -> str:
        active = [g for g in groups if g["state"] != DONE]
        if not active:
            text = "Everything is uploaded"
        else:
            files = sum(g["files"] - g["done"] for g in active)
            left = sum(g["size"] - g["sent"] for g in active)
            speed = sum(g["speed"] for g in active)
            folders = len([g for g in active if g["folder"]])
            what = f"{folders} folder{'s' if folders != 1 else ''} · " if folders else ""
            paused = all(g["state"] == PAUSED for g in active)
            text = (f"{'Paused' if paused else 'Uploading'} {what}{files} file{'s' if files != 1 else ''} · "
                    f"{size_text(left)} left")
            if speed and not paused:
                text += f" · {size_text(speed)}/s · {eta_text(left / speed)}"
        if reading:
            text += f" · opening {len(reading)} file{'s' if len(reading) != 1 else ''}"
        return text

    # ── Rows ──
    def refresh(self) -> None:
        jobs = self.service.uploads.all()
        groups = group_stats(jobs)
        reading = self.service.reader.recent()
        self.summary.setText(self.summary_text(groups, reading))
        active = [g for g in groups if g["state"] != DONE]
        all_paused = bool(active) and all(g["state"] in (PAUSED, FAILED) for g in active)
        self.pause_button.setText("Resume all" if all_paused else "Pause all")
        self.pause_button.setEnabled(bool(active))
        self._reading_row(reading)
        seen = set()
        for g in groups:
            seen.add(g["id"])
            item = self.groups.get(g["id"])
            if item is None:
                item = QTreeWidgetItem()
                item.setData(0, Qt.UserRole, ("group", g["id"]))
                if g["state"] != DONE:
                    self.tree.insertTopLevelItem(1 if self.reading is not None else 0, item)  # new ones on top
                else:
                    self.tree.addTopLevelItem(item)
                self.groups[g["id"]] = item
            self._group_row(item, g)
            if g["single"]:
                item.setChildIndicatorPolicy(QTreeWidgetItem.DontShowIndicator)
            else:
                item.setChildIndicatorPolicy(QTreeWidgetItem.ShowIndicator)
                if item.isExpanded():
                    self._children(item, g)
        for gid in [k for k in self.groups if k not in seen]:  # cleared
            item = self.groups.pop(gid)
            for i in range(item.childCount()):
                self.files.pop(item.child(i).data(0, Qt.UserRole)[1], None)
            self.tree.takeTopLevelItem(self.tree.indexOfTopLevelItem(item))
            self.speeds.pop(gid, None)

    def _reading_row(self, reading) -> None:
        if reading and self.reading is None:
            self.reading = QTreeWidgetItem()
            self.reading.setData(0, Qt.UserRole, ("reading", ""))
            self.tree.insertTopLevelItem(0, self.reading)
        if not reading and self.reading is not None:
            self.tree.takeTopLevelItem(self.tree.indexOfTopLevelItem(self.reading))
            self.reading = None
        if self.reading is None:
            return
        speed = sum(r["speed"] for r in reading)
        _set(self.reading, 0, "⬇ Opening from Telegram")
        _set(self.reading, 1, f"{len(reading)} file{'s' if len(reading) != 1 else ''} · {size_text(speed)}/s")
        while self.reading.childCount() > len(reading):
            self.reading.removeChild(self.reading.child(self.reading.childCount() - 1))
        for n, r in enumerate(reading):
            child = self.reading.child(n) if n < self.reading.childCount() else None
            if child is None:
                child = QTreeWidgetItem()
                self.reading.addChild(child)
            _set(child, 0, r["name"])
            _set(child, 1, f"{size_text(r['bytes'])} · {size_text(r['speed'])}/s")

    def _group_row(self, item, g) -> None:
        icon = "📁" if g["folder"] else "⬆"
        if g["single"]:
            name = g["name"]
        elif g["folder"]:
            name = g["name"]
        else:
            name = f"{g['files']} files to {g['name']}"
        _set(item, 0, f"{icon} {name}")
        _set(item, 1, self._progress(g))
        item.setToolTip(0, f"To {g['dest']}")
        errors = [j.error for j in g["jobs"] if j.status == FAILED and j.error]
        item.setToolTip(1, errors[0] if errors else "")

    def _progress(self, g) -> str:
        pct = int(g["sent"] * 100 / g["size"]) if g["size"] else 100
        files = "" if g["single"] else f"{g['done']} of {g['files']} files · "
        sizes = f"{size_text(g['sent'])} of {size_text(g['size'])}"
        state = g["state"]
        if state == DONE:
            return f"Uploaded · {'' if g['single'] else str(g['files']) + ' files · '}{size_text(g['size'])}"
        if state == PAUSED:
            return f"Paused · {pct}% · {files}{sizes}"
        if state == FAILED:
            return f"Failed ({g['failed']}) · {files}{sizes} · right-click › Retry"
        old = self.speeds.get(g["id"], 0.0)
        # Smoothed while bytes go; nothing going is shown at once (not as a speed that slowly fades)
        speed = 0.0 if not g["speed"] else (old * 0.7 + g["speed"] * 0.3 if old else g["speed"])
        self.speeds[g["id"]] = speed
        if state == WAITING:
            waiting = "Waiting for Telegram" if not self.service.uploads.telegram_ready else "Waiting"
            return f"{waiting} · {files}{sizes}" + (f" · {g['failed']} failed" if g["failed"] else "")
        text = f"{pct}% · {files}{sizes}"
        if speed > 0:
            text += f" · {size_text(speed)}/s · {eta_text((g['size'] - g['sent']) / speed)}"
        else:  # why nothing is going (e.g. "Telegram asks to wait 3 s")
            why = next((j.error for j in g["jobs"] if j.status == UPLOADING and j.error), "")
            if why:
                text += f" · {why}"
        if g["failed"]:
            text += f" · {g['failed']} failed"
        return text

    def _children(self, item, g) -> None:
        order = {FAILED: 0, UPLOADING: 1, SAVING: 1, WAITING: 2, PAUSED: 2, DONE: 3}
        jobs = sorted(g["jobs"], key=lambda j: (order.get(j.status, 2), j.created))[:self.MAX_CHILDREN]
        want = [j.id for j in jobs]
        have = [item.child(i).data(0, Qt.UserRole)[1] for i in range(item.childCount())]
        if have != want:  # rebuild only when the files (or their order) changed
            for job_id in have:
                self.files.pop(job_id, None)
            item.takeChildren()
            for job in jobs:
                child = QTreeWidgetItem()
                child.setData(0, Qt.UserRole, ("job", job.id))
                item.addChild(child)
                self.files[job.id] = child
        for job in jobs:
            child = self.files.get(job.id)
            if child is not None:
                _set(child, 0, job.name)
                _set(child, 1, _job_text(job, self.service.uploads.telegram_ready))
                child.setToolTip(1, job.error or "")

    # ── Actions ──
    def _jobs_of(self, item):
        kind, key = item.data(0, Qt.UserRole) or ("", "")
        if kind == "job":
            job = self.service.uploads.get(key)
            return [job] if job else []
        if kind == "group":
            return [j for j in self.service.uploads.all() if (j.group or j.id) == key]
        return []

    def _menu(self, pos) -> None:
        item = self.tree.itemAt(pos)
        jobs = self._jobs_of(item) if item else []
        if not jobs:
            return
        ids = [j.id for j in jobs]
        live = [j.id for j in jobs if j.status != DONE]
        menu = QMenu(self)
        if any(j.status in (WAITING, UPLOADING, SAVING) for j in jobs):
            menu.addAction("Pause", lambda: self._do(self.service.uploads.pause, live))
        if any(j.status in (PAUSED, FAILED) for j in jobs):
            menu.addAction("Resume" if any(j.status == PAUSED for j in jobs) else "Retry",
                           lambda: self._do(self.service.uploads.resume_jobs, ids))
        if live:
            menu.addSeparator()
            menu.addAction("Cancel (remove from the drive)", lambda: self._cancel(live))
        menu.exec(self.tree.viewport().mapToGlobal(pos))

    def _do(self, action, ids) -> None:
        action(ids)
        self.refresh()

    def _cancel(self, ids) -> None:
        from telestore_drive.ui.dialogs import confirm
        if confirm(self, "Cancel upload", f"Stop uploading {len(ids)} file{'s' if len(ids) != 1 else ''} and remove "
                   f"{'them' if len(ids) != 1 else 'it'} from the drive? Files already uploaded stay."):
            self.service.fs.cancel_jobs(ids)
            self.refresh()

    def _pause_all(self) -> None:
        if self.pause_button.text() == "Pause all":
            self.service.uploads.pause_all()
        else:
            self.service.uploads.resume_all()
        self.refresh()


def _set(item, column: int, text: str) -> None:
    if item.text(column) != text:  # (setting the same text still repaints)
        item.setText(column, text)


def _job_text(job, telegram_ready: bool) -> str:
    pct = int(job.sent * 100 / job.size) if job.size else 0
    if job.status == UPLOADING:
        speed = job.live_speed()
        text = f"{pct}% of {size_text(job.size)}" + (f" · {size_text(speed)}/s" if speed else "")
    elif job.status == WAITING:
        text = ("Waiting" if telegram_ready else "Waiting for Telegram") + f" · {size_text(job.size)}"
    else:
        text = {SAVING: "Saving", DONE: f"Uploaded · {size_text(job.size)}", PAUSED: f"Paused · {pct}%",
                FAILED: "Failed"}.get(job.status, job.status)
    if job.error and job.status != DONE:
        text += f" · {job.error}"
    return text


class NotificationsTab(QWidget):
    def __init__(self, runner, api):
        super().__init__()
        self.runner, self.api = runner, api
        self.list = QListWidget()
        self.list.setWordWrap(True)
        self.status = QLabel()
        read = QPushButton("Mark all read")
        read.clicked.connect(lambda: self.runner.run(self.api.mark_notifications_read, lambda _: self.load()))
        top = QHBoxLayout()
        top.addWidget(self.status, 1)
        top.addWidget(read)
        layout = QVBoxLayout(self)
        layout.addLayout(top)
        layout.addWidget(self.list)

    def load(self) -> None:
        self.runner.run(lambda: self.api.notifications(50), self.show_items, lambda e: self.status.setText(str(e)))

    def show_items(self, body) -> None:
        if isinstance(body, Exception):
            return
        items = body.get("items") or []
        unread = int(body.get("unread") or 0)
        self.status.setText(f"{unread} unread" if unread else "No unread notifications")
        self.list.clear()
        for n in items:
            text = f"{'● ' if not n.get('read') else ''}{n.get('title') or ''}"
            if n.get("body"):
                text += f"\n{n['body']}"
            when = ago(n.get("created_at"))
            if when:
                text += f"\n{when}"
            self.list.addItem(QListWidgetItem(text))
        if not items:
            self.list.addItem(QListWidgetItem("Nothing yet."))


class SettingsTab(QWidget):
    changed = Signal(str)  # what changed: telegram, signout, restart, update
    tested = Signal(str)  # the speed test's result (sent from its thread)
    log_sent = Signal(str)  # what Send to TeleStore did (sent from its thread)

    def __init__(self, service, settings):
        super().__init__()
        self.service, self.settings = service, settings
        self.account = QLabel(f"Signed in as {settings.username or 'you'} on {settings.server}")
        self.account.setWordWrap(True)
        sign_out = QPushButton("Sign out")
        sign_out.clicked.connect(lambda: self.changed.emit("signout"))
        self.telegram = QLabel()
        self.telegram.setWordWrap(True)
        self.telegram_button = QPushButton()
        self.telegram_button.clicked.connect(lambda: self.changed.emit("telegram"))

        self.letter = QComboBox()
        current = service.letter if sys.platform == "win32" else settings.drive_letter
        for letter in [current] + [c for c in free_letters(settings.drive_letter) if c != current]:
            if letter:
                self.letter.addItem(f"{letter}:", letter)
        self.letter.currentIndexChanged.connect(self._letter)
        self.cache = QSpinBox()
        self.cache.setRange(1, 500)
        self.cache.setSuffix(" GB")
        self.cache.setValue(settings.cache_gb)
        self.cache.valueChanged.connect(self._cache)
        clear = QPushButton("Clear now")
        clear.clicked.connect(lambda: (service.cache.clear(), self.refresh()))
        self.cache_used = QLabel()
        self.folder = QLabel()
        self.folder.setWordWrap(True)
        self.folder.setTextInteractionFlags(Qt.TextSelectableByMouse)
        change = QPushButton("Change…")
        change.clicked.connect(self._pick_folder)
        default = QPushButton("Default")
        default.setToolTip("Back to the folder on this PC's system drive")
        default.clicked.connect(lambda: self._set_folder(""))
        folder_row = QHBoxLayout()
        folder_row.addWidget(self.folder, 1)
        folder_row.addWidget(change)
        folder_row.addWidget(default)
        cache_row = QHBoxLayout()
        cache_row.addWidget(self.cache)
        cache_row.addWidget(self.cache_used, 1)
        cache_row.addWidget(clear)

        self.limit_on = QCheckBox("Limit to")
        self.limit = QSpinBox()
        self.limit.setRange(1, 1000)
        self.limit.setSuffix(" MB/s")
        self.limit_on.setChecked(settings.speed_limit_kb > 0)
        self.limit.setValue(max(1, round(settings.speed_limit_kb / 1024)) if settings.speed_limit_kb else 5)
        self.limit.setEnabled(self.limit_on.isChecked())
        self.limit_on.toggled.connect(self._speed)
        self.limit.valueChanged.connect(self._speed)
        speed_row = QHBoxLayout()
        speed_row.addWidget(self.limit_on)
        speed_row.addWidget(self.limit)
        speed_row.addStretch()

        self.test_button = QPushButton("Test")
        self.test_button.setToolTip("Fetches up to 64 MB of the last big file you opened or copied from the drive, "
                                    "straight from Telegram, and shows how fast it came")
        self.test_button.clicked.connect(self._test)
        self.test_result = QLabel("How fast files come from Telegram")
        self.test_result.setWordWrap(True)
        self.tested.connect(self._tested)
        test_row = QHBoxLayout()
        test_row.addWidget(self.test_button)
        test_row.addWidget(self.test_result, 1)

        view_log = QPushButton("View")
        view_log.setToolTip("The drive's log, kept up to date while it's open")
        view_log.clicked.connect(self._view_log)
        copy_log = QPushButton("Copy last 30 min")
        copy_log.setToolTip("Copies what the drive logged in the last 30 minutes, ready to paste")
        copy_log.clicked.connect(self._copy_log)
        self.send_log = QPushButton("Send to TeleStore")
        self.send_log.setToolTip("Uploads the whole log to the \"TeleStore Drive Logs\" folder in TeleStore")
        self.send_log.clicked.connect(self._send_log)
        log_folder = QPushButton("Open folder")
        log_folder.clicked.connect(lambda: open_folder(os.path.dirname(logs.log_path())))
        self.log_result = QLabel()
        self.log_result.setWordWrap(True)
        self.log_sent.connect(self._log_sent)
        log_row = QHBoxLayout()
        for button in (view_log, copy_log, self.send_log, log_folder):
            log_row.addWidget(button)
        log_row.addStretch()
        self.log_window = None

        self.startup = QCheckBox("Start TeleStore Drive when Windows starts")
        self.startup.setChecked(settings.start_with_windows)
        self.startup.setEnabled(autostart.available())
        self.startup.toggled.connect(self._startup)
        self.updates = QCheckBox("Check for updates automatically")
        self.updates.setChecked(settings.check_updates)
        self.updates.toggled.connect(self._updates)
        self.channel = QComboBox()
        from telestore_drive.updates import CHANNELS
        for key, text in CHANNELS.items():
            self.channel.addItem(text, key)
        self.channel.setCurrentIndex(max(0, self.channel.findData(settings.update_channel)))
        self.channel.currentIndexChanged.connect(self._updates)
        check = QPushButton("Check now")
        check.clicked.connect(lambda: self.changed.emit("update"))
        update_row = QHBoxLayout()
        update_row.addWidget(self.channel, 1)
        update_row.addWidget(check)

        form = QFormLayout()
        form.addRow("TeleStore", self.account)
        form.addRow("", sign_out)
        form.addRow("Telegram", self.telegram)
        form.addRow("", self.telegram_button)
        form.addRow("Drive letter", self.letter)
        form.addRow("Cache folder", folder_row)
        form.addRow("Keep on this PC", cache_row)
        form.addRow("Upload speed", speed_row)
        form.addRow("Download speed", test_row)
        form.addRow("Log", log_row)
        form.addRow("", self.log_result)
        form.addRow("", self.startup)
        form.addRow("Updates", self.updates)
        form.addRow("", update_row)
        layout = QVBoxLayout(self)
        layout.addLayout(form)
        layout.addWidget(note("Opened files are kept in the cache folder up to the size above, so they open at once "
                              "next time; the oldest go first. Files you copy into the drive also wait there until "
                              "they're uploaded, so pick a drive with room for what you copy in."))
        layout.addStretch()
        layout.addWidget(note(f"TeleStore Drive {__version__}"))
        self.refresh()

    def refresh(self) -> None:
        state = self.service.telegram
        name = self.service.telegram_name()
        if state == "connected":
            self.telegram.setText(f"Connected{' as ' + name if name else ''}. Your files come and go straight "
                                  "through it.")
            self.telegram_button.setText("Disconnect Telegram")
        elif state == "signed out":
            self.telegram.setText("Not connected: the drive can't open or upload files until you connect.")
            self.telegram_button.setText("Connect Telegram")
        else:
            self.telegram.setText(state.capitalize() if state == "connecting" else state)
            self.telegram_button.setText("Connect Telegram again")
        self.cache_used.setText(f"{size_text(self.service.cache.total)} used")
        folder = self.service.cache_folder
        pending = self.settings.cache_folder and os.path.normcase(self.settings.cache_folder) != os.path.normcase(folder)
        self.folder.setText(f"{folder}\n{size_text(self.service.free_space())} free"
                            + (f"\nChanges to {self.settings.cache_folder} after a restart" if pending else ""))

    def _test(self) -> None:
        self.test_button.setEnabled(False)
        self.test_result.setText("Testing…")
        threading.Thread(target=lambda: self.tested.emit(self.service.speed_test()), name="speed-test",
                         daemon=True).start()

    def _tested(self, text: str) -> None:
        self.test_button.setEnabled(True)
        self.test_result.setText(text)

    def _view_log(self) -> None:
        from telestore_drive.ui.logview import LogWindow
        if self.log_window is None or not self.log_window.isVisible():
            self.log_window = LogWindow(self)
        self.log_window.show()
        self.log_window.raise_()
        self.log_window.activateWindow()

    def _copy_log(self) -> None:
        text = logs.since(30)
        if not text:
            self.log_result.setText("Nothing was logged in the last 30 minutes.")
            return
        QApplication.clipboard().setText(text)
        self.log_result.setText(f"Copied {len(text.splitlines())} lines from the last 30 minutes: paste them "
                                "where you need them.")

    def _send_log(self) -> None:
        self.send_log.setEnabled(False)
        self.log_result.setText("Gathering the log…")
        threading.Thread(target=lambda: self.log_sent.emit(self.service.send_logs()), name="send-log",
                         daemon=True).start()

    def _log_sent(self, text: str) -> None:
        self.send_log.setEnabled(True)
        self.log_result.setText(text)

    def _letter(self) -> None:
        letter = self.letter.currentData()
        if letter and letter != self.settings.drive_letter:
            self.settings.drive_letter = letter
            self.settings.save()
            self.changed.emit("restart")

    def _pick_folder(self) -> None:
        folder = QFileDialog.getExistingDirectory(self, "Cache folder", self.service.cache_folder)
        if folder:
            self._set_folder(os.path.normpath(folder))

    def _set_folder(self, folder: str) -> None:
        letter = self.service.letter if sys.platform == "win32" else ""
        if folder and letter and os.path.splitdrive(folder)[0].upper().rstrip(":") == letter.upper():
            from PySide6.QtWidgets import QMessageBox
            QMessageBox.warning(self, "Cache folder", "The cache can't be on the TeleStore drive itself. Pick a folder "
                                "on one of this PC's own drives.")
            return
        if folder and not folder.lower().rstrip("\\/").endswith("telestore drive cache"):
            folder = os.path.join(folder, "TeleStore Drive cache")  # its own folder, never mixed with yours
        if folder == self.settings.cache_folder:
            return
        self.settings.cache_folder = folder
        self.settings.save()
        self.refresh()
        self.changed.emit("restart")

    def _cache(self, gb: int) -> None:
        self.settings.cache_gb = gb
        self.settings.save()
        self.service.set_cache_gb(gb)

    def _speed(self) -> None:
        self.limit.setEnabled(self.limit_on.isChecked())
        kb = self.limit.value() * 1024 if self.limit_on.isChecked() else 0
        self.settings.speed_limit_kb = kb
        self.settings.save()
        self.service.uploads.set_speed_limit(kb)

    def _startup(self, on: bool) -> None:
        self.settings.start_with_windows = on
        self.settings.save()
        try:
            autostart.set_enabled(on)
        except OSError:
            pass

    def _updates(self) -> None:
        self.settings.check_updates = self.updates.isChecked()
        self.settings.update_channel = self.channel.currentData()
        self.settings.save()


class Panel(QWidget):
    def __init__(self, service, settings, runner, api):
        super().__init__()
        self.service, self.settings = service, settings
        self.setWindowTitle("TeleStore Drive")
        self.resize(440, 600)
        title = QLabel("TeleStore Drive")
        title.setStyleSheet("font-size: 17px; font-weight: 600;")
        self.status = note("")
        self.open_button = QPushButton("Open drive")
        self.open_button.clicked.connect(self.open_drive)
        head = QHBoxLayout()
        names = QVBoxLayout()
        names.addWidget(title)
        names.addWidget(self.status)
        head.addLayout(names, 1)
        head.addWidget(self.open_button)
        self.storage = QLabel()
        self.storage_bar = QProgressBar()
        self.storage_bar.setTextVisible(False)
        self.storage_bar.setFixedHeight(6)
        self.tabs = QTabWidget()
        self.transfers = TransfersTab(service)
        self.notifications = NotificationsTab(runner, api)
        self.settings_tab = SettingsTab(service, settings)
        self.tabs.addTab(self.transfers, "Transfers")
        self.tabs.addTab(self.notifications, "Notifications")
        self.tabs.addTab(self.settings_tab, "Settings")
        self.tabs.currentChanged.connect(self._tab)
        self.quit_button = QPushButton("Quit TeleStore Drive")
        layout = QVBoxLayout(self)
        layout.addLayout(head)
        layout.addWidget(self.storage)
        layout.addWidget(self.storage_bar)
        layout.addWidget(self.tabs, 1)
        layout.addWidget(self.quit_button, 0, Qt.AlignRight)
        self.timer = QTimer(self)
        self.timer.setInterval(1000)
        self.timer.timeout.connect(self.refresh)
        self.runner, self.api = runner, api
        self._storage_at = 0.0

    def open_drive(self) -> None:
        if self.service.mount and self.service.mount.mounted():
            open_folder(self.service.root)

    def showEvent(self, event) -> None:  # refreshes only while it's on screen, and again each time it's shown
        super().showEvent(event)
        self.refresh()
        self.timer.start()

    def hideEvent(self, event) -> None:
        self.timer.stop()
        super().hideEvent(event)

    def _tab(self, index: int) -> None:
        if self.tabs.widget(index) is self.notifications:
            self.notifications.load()
        self.refresh()

    def refresh(self) -> None:
        s = self.service
        where = f"{s.letter}:" if sys.platform == "win32" and s.letter else s.letter
        mounted = bool(s.mount and s.mount.mounted())
        parts = [f"Drive {where}" if mounted else "The drive isn't mounted"]
        parts.append("Telegram connected" if s.telegram == "connected" else
                     "Connecting to Telegram…" if s.telegram == "connecting" else "Telegram not connected")
        self.status.setText(" · ".join(parts))
        self.open_button.setEnabled(mounted)
        if self.tabs.currentWidget() is self.transfers:
            self.transfers.refresh()
        elif self.tabs.currentWidget() is self.settings_tab:
            self.settings_tab.refresh()
        if time.monotonic() - self._storage_at > 60:
            self._storage_at = time.monotonic()
            self.runner.run(self.api.storage, self._show_storage, lambda e: None)

    def _show_storage(self, body) -> None:
        if isinstance(body, Exception) or not isinstance(body, dict):
            return
        used = int(body.get("total_bytes") or 0)
        quota = int(body.get("quota_bytes") or 0)
        files = body.get("total_files") or body.get("file_count")
        text = f"{size_text(used)} used" + (f" of {size_text(quota)}" if quota else "")
        if files:
            text += f" · {files} files"
        self.storage.setText(text)
        self.storage_bar.setVisible(bool(quota))
        if quota:
            self.storage_bar.setRange(0, 1000)
            self.storage_bar.setValue(min(1000, int(used * 1000 / quota)))


def relaunch() -> None:
    """Starts a new copy of the app (after a sign-out or a new drive letter); the caller then quits."""
    args = [sys.executable] + ([] if getattr(sys, "frozen", False) else ["-m", "telestore_drive"])
    flags = 0
    if sys.platform == "win32":
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP  # type: ignore[attr-defined]
    subprocess.Popen(args, close_fds=True, creationflags=flags)
