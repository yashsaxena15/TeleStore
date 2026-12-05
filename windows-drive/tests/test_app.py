"""The tray app's pieces: settings, the panel with a running drive, updates' release names."""

import os

import pytest

pytest.importorskip("PySide6")
os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtWidgets import QApplication  # noqa: E402
from test_drive import Drive  # noqa: E402

from telestore_drive import updates  # noqa: E402
from telestore_drive.settings import Settings  # noqa: E402


@pytest.fixture(scope="module")
def qt():
    return QApplication.instance() or QApplication([])


def test_settings_keep_sane_values(home):
    import json
    os.makedirs(home, exist_ok=True)
    with open(home / "settings.json", "w") as f:
        json.dump({"drive_letter": "c:", "cache_gb": "lots", "parallel": "x", "update_channel": "?"}, f)
    s = Settings.load()
    assert s.drive_letter == "T" and s.cache_gb == 10 and s.parallel == 2 and s.update_channel == "beta"
    s.drive_letter = "Q"
    s.save()
    assert Settings.load().drive_letter == "Q"


def test_updates_only_take_the_drive_apps_releases():
    listing = [
        {"tag_name": "windows-latest", "assets": [{"name": "TeleStore-Setup-1.0.99.exe"}]},
        {"tag_name": "windows-drive-latest", "assets": [
            {"name": "TeleStoreDrive-Setup-1.0.7.exe", "browser_download_url": "u", "size": 5},
            {"name": "TeleStoreDrive-Setup-1.0.7.exe.sha256", "browser_download_url": "s"}]},
        {"tag_name": "windows-drive-v1.1.0", "prerelease": False, "assets": [
            {"name": "TeleStoreDrive-Setup-1.1.0.exe", "browser_download_url": "u2", "size": 5}]},
    ]
    found = updates.releases_from(listing)
    assert [(r.version, r.channel) for r in found] == [("1.0.7", "beta"), ("1.1.0", "stable")]
    assert found[0].sha256_url == "s"


def _service(d, tmp_path):
    from types import SimpleNamespace
    return SimpleNamespace(uploads=d.uploads, reader=d.reader, fs=d.fs, cache=d.cache, telegram="signed out",
                           telegram_name=lambda: "", letter="T", mount=None, root="T:\\", set_cache_gb=lambda gb: None,
                           cache_folder=str(tmp_path), free_space=lambda: 5 * 1024 ** 3)


def test_the_panel_shows_folders_with_their_files_and_settings(qt, tmp_path):
    from telestore_drive.ui.panel import Panel
    from telestore_drive.ui.runner import Runner
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    d.fs.mkdir("/Home/Trip", 0o755)
    d.fs.readdir("/Home/Trip")
    for i in range(3):
        d.write_file(f"/Home/Trip/{i}.jpg", b"x" * 1000)
    panel = Panel(_service(d, tmp_path), Settings(), Runner(), d.server)
    panel.show()
    panel.refresh()
    tree = panel.transfers.tree
    assert tree.topLevelItemCount() == 1
    row = tree.topLevelItem(0)
    assert "Trip" in row.text(0) and "0 of 3 files" in row.text(1) and "Waiting for Telegram" in row.text(1)
    row.setExpanded(True)
    panel.refresh()
    assert row.childCount() == 3
    assert "3 files" in panel.transfers.summary.text()
    panel.tabs.setCurrentWidget(panel.settings_tab)
    assert panel.settings_tab.telegram_button.text() == "Connect Telegram"
    assert "free" in panel.settings_tab.folder.text()
    panel.hide()
    assert not panel.timer.isActive()
    panel.show()
    assert panel.timer.isActive()  # (it used to stay stopped after being hidden once)
    d.close()


def test_transfers_keep_their_scroll_while_uploads_move(qt, tmp_path):
    from telestore_drive.ui.panel import Panel
    from telestore_drive.ui.runner import Runner
    d = Drive(tmp_path)
    d.uploads.set_telegram_ready(False)
    for i in range(60):
        d.write_file(f"/Home/f{i}.txt", b"x" * 100)
        for g in d.fs.groups.values():
            g["last"] = -1e9  # long ago: each file its own row
    panel = Panel(_service(d, tmp_path), Settings(), Runner(), d.server)
    panel.resize(440, 400)
    panel.show()
    panel.refresh()
    qt.processEvents()  # Qt sets the scroll range when it lays the list out
    bar = panel.transfers.tree.verticalScrollBar()
    assert bar.maximum() > 0
    bar.setValue(bar.maximum())
    first = panel.transfers.tree.topLevelItem(0)
    for job in d.uploads.all():  # progress changes on every row
        job.sent, job.status, job.speed = 50, "uploading", 10.0
    panel.refresh()
    qt.processEvents()
    assert bar.value() == bar.maximum() and panel.transfers.tree.topLevelItem(0) is first
    d.close()
