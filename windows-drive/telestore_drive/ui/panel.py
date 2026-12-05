"""The window the tray icon opens, like Google Drive's: storage used, transfers, notifications and settings."""

import os
import subprocess
import sys
import time
from datetime import datetime, timezone

from PySide6.QtCore import Qt, QTimer, QUrl, Signal
from PySide6.QtGui import QDesktopServices
from PySide6.QtWidgets import (QCheckBox, QComboBox, QFormLayout, QHBoxLayout, QLabel, QListWidget, QListWidgetItem,
                               QProgressBar, QPushButton, QSpinBox, QTabWidget, QVBoxLayout, QWidget)

from telestore_drive import __version__, autostart
from telestore_drive.mount import free_letters
from telestore_drive.uploads import DONE, FAILED, SAVING, UPLOADING, WAITING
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
    def __init__(self, service):
        super().__init__()
        self.service = service
        self.list = QListWidget()
        self.list.setSelectionMode(QListWidget.NoSelection)
        self.summary = QLabel()
        clear = QPushButton("Clear finished")
        clear.clicked.connect(lambda: (service.uploads.clear_finished(), self.refresh()))
        top = QHBoxLayout()
        top.addWidget(self.summary, 1)
        top.addWidget(clear)
        layout = QVBoxLayout(self)
        layout.addLayout(top)
        layout.addWidget(self.list)
        self._shown = None

    def refresh(self) -> None:
        jobs = sorted(self.service.uploads.all(), key=lambda j: (j.status == DONE, -(j.finished or j.created)))
        reading = self.service.reader.recent()
        rows = [("read", r) for r in reading] + [("job", j) for j in jobs]
        key = [(k, r["name"] if k == "read" else (r.id, r.status, int(r.sent / 65536), r.error)) for k, r in rows]
        active = [j for j in jobs if j.status != DONE]
        self.summary.setText(f"{len(active)} uploading or waiting" if active else "Everything is uploaded")
        if key == self._shown:
            return
        self._shown = key
        self.list.clear()
        for kind, row in rows[:300]:
            item = QListWidgetItem()
            widget = self._read_row(row) if kind == "read" else self._job_row(row)
            item.setSizeHint(widget.sizeHint())
            self.list.addItem(item)
            self.list.setItemWidget(item, widget)

    def _read_row(self, r: dict) -> QWidget:
        w = QWidget()
        box = QVBoxLayout(w)
        box.setContentsMargins(6, 4, 6, 4)
        box.addWidget(QLabel(f"⬇ {r['name']}"))
        box.addWidget(note(f"Opening from Telegram · {size_text(r['bytes'])} · {size_text(r['speed'])}/s"))
        return w

    def _job_row(self, job) -> QWidget:
        w = QWidget()
        box = QVBoxLayout(w)
        box.setContentsMargins(6, 4, 6, 4)
        head = QHBoxLayout()
        head.addWidget(QLabel(f"⬆ {job.name}"), 1)
        if job.status == FAILED:
            retry = QPushButton("Retry")
            retry.clicked.connect(lambda _=False, j=job.id: (self.service.uploads.retry(j), self.refresh()))
            head.addWidget(retry)
        if job.status != DONE:
            remove = QPushButton("Remove")
            remove.setToolTip("Stop this upload and take the file off the drive")
            remove.clicked.connect(lambda _=False, j=job.id: (self.service.fs.discard_upload(j), self.refresh()))
            head.addWidget(remove)
        box.addLayout(head)
        pct = int(job.sent * 100 / job.size) if job.size else 0
        text = {
            WAITING: "Waiting" + (" for Telegram" if not self.service.uploads.telegram_ready else ""),
            UPLOADING: f"Uploading {pct}% of {size_text(job.size)}" + (f" · {size_text(job.speed)}/s" if job.speed else ""),
            SAVING: "Saving",
            DONE: f"Uploaded · {size_text(job.size)} · to {job.dest}",
            FAILED: "Failed",
        }.get(job.status, job.status)
        if job.error:
            text += f" · {job.error}"
        box.addWidget(note(text))
        if job.status == UPLOADING:
            bar = QProgressBar()
            bar.setRange(0, 100)
            bar.setValue(pct)
            bar.setTextVisible(False)
            bar.setFixedHeight(6)
            box.addWidget(bar)
        return w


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
        form.addRow("Keep on this PC", cache_row)
        form.addRow("Upload speed", speed_row)
        form.addRow("", self.startup)
        form.addRow("Updates", self.updates)
        form.addRow("", update_row)
        layout = QVBoxLayout(self)
        layout.addLayout(form)
        layout.addWidget(note("Opened files are kept on this PC up to the size above, so they open at once next "
                              "time; the oldest go first. Files you copy into the drive stay here until they're "
                              "uploaded."))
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

    def _letter(self) -> None:
        letter = self.letter.currentData()
        if letter and letter != self.settings.drive_letter:
            self.settings.drive_letter = letter
            self.settings.save()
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
