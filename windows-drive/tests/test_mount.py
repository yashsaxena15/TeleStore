"""The drive mounted for real (WinFsp on Windows, libfuse on Linux), used with ordinary file calls."""

import os
import shutil
import sys
import time

import pytest
from test_drive import Drive

from telestore_drive.mount import Mount


def _can_mount() -> bool:
    if sys.platform == "win32":
        from telestore_drive.mount import winfsp_installed
        return winfsp_installed()
    if not os.path.exists("/dev/fuse") or not (shutil.which("fusermount") or shutil.which("fusermount3")):
        return False
    try:
        import mfusepy  # noqa: F401
    except (ImportError, OSError, EnvironmentError):
        return False
    return True


pytestmark = pytest.mark.skipif(not _can_mount(), reason="no FUSE / WinFsp here")


@pytest.fixture
def mounted(tmp_path):
    d = Drive(tmp_path)
    if sys.platform == "win32":
        from telestore_drive.mount import free_letters
        point = free_letters("T")[-1] + ":"
        root = point + "\\"
    else:
        point = str(tmp_path / "mnt")
        os.makedirs(point)
        root = point
    m = Mount(d.fs, point)
    assert m.start(), m.error
    yield d, root
    m.stop()
    d.close()


def p(root, *parts):
    return os.path.join(root, *parts)


def test_the_drive_works_with_ordinary_file_calls(mounted):
    d, root = mounted
    d.server.add_folder("/Home", "Movies")
    video = os.urandom(4 * 1024 * 1024 + 7)
    d.server.add_file("/Home/Movies", "clip.mp4", video)

    assert sorted(os.listdir(root)) == ["Home", "Starred", "Trash"]
    if sys.platform == "win32":  # a network drive: Windows keeps no Recycle Bin on it
        import ctypes
        assert ctypes.windll.kernel32.GetDriveTypeW(root) == 4  # DRIVE_REMOTE
    assert os.listdir(p(root, "Home")) == ["Movies"]
    with open(p(root, "Home", "Movies", "clip.mp4"), "rb") as f:
        assert f.read() == video  # straight from "Telegram"
        f.seek(len(video) - 10)
        assert f.read() == video[-10:]

    # Copy a file in: it's there at once, then uploaded
    data = os.urandom(1024 * 1024 + 3)
    with open(p(root, "Home", "Movies", "new.bin"), "wb") as f:
        f.write(data)
    assert os.path.getsize(p(root, "Home", "Movies", "new.bin")) == len(data)
    d.settle()
    assert d.server.content(d.server.at("/Home/Movies/new.bin")) == data

    # New folder, rename, move
    os.mkdir(p(root, "Home", "Trips"))
    os.rename(p(root, "Home", "Movies", "new.bin"), p(root, "Home", "Trips", "renamed.bin"))
    assert d.server.at("/Home/Trips/renamed.bin")
    with open(p(root, "Home", "Trips", "renamed.bin"), "rb") as f:
        assert f.read() == data

    # Delete goes to Trash; delete in Trash is forever
    os.remove(p(root, "Home", "Trips", "renamed.bin"))
    assert os.listdir(p(root, "Trash")) == ["renamed.bin"]
    os.remove(p(root, "Trash", "renamed.bin"))
    assert os.listdir(p(root, "Trash")) == []

    # Changing a file in place
    with open(p(root, "Home", "Movies", "clip.mp4"), "r+b") as f:
        f.seek(5)
        f.write(b"EDIT")
    d.settle()
    time.sleep(0.3)
    assert d.server.content(d.server.at("/Home/Movies/clip.mp4")) == video[:5] + b"EDIT" + video[9:]

    # Nothing new in Trash or Starred
    with pytest.raises(OSError):
        open(p(root, "Trash", "x.txt"), "wb").close()

    st = os.statvfs(root) if hasattr(os, "statvfs") else None
    if st:
        assert st.f_blocks > 0
