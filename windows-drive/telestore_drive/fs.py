"""The drive itself: what File Explorer's requests (list, open, read, write, rename, delete…) do.

  T:\\Home      your files and folders. Copying or saving a file here keeps it on this PC at once and
               uploads it straight to Telegram in the background. Deleting moves it to Trash.
  T:\\Starred   your starred files and folders. Deleting here unstars; dragging a file here from Home
               stars it.
  T:\\Trash     deleted items. Deleting here deletes forever; dragging back to Home restores it.

Opening a file reads it straight from Telegram (see reader.py). Changing a file that's on Telegram
makes a copy on this PC first; the new version is uploaded when it's closed, and the old one goes to
Trash. Apps' temporary files (~$x.docx, *.tmp…) stay on this PC and are never uploaded.

This class knows nothing about FUSE: mount.py hands it to WinFsp (Windows) or libfuse (tests). Errors
are OSErrors with an errno, which the FUSE layer turns into Windows errors.

File Explorer waits for each answer (and shows "Not Responding" while it does), so nothing slow (the
server, Telegram, an upload stopping) runs while the drive's lock is held; and any request that takes
longer than SLOW_SECONDS is written to the log, to see what File Explorer waited for.
"""

import errno
import functools
import itertools
import logging
import os
import stat
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Callable, Dict, Optional

from telestore_drive.api import ApiError
from telestore_drive.reader import ReadError
from telestore_drive.tree import HOME_NODE, ROOT, STARRED_NODE, TRASH_NODE, Node, Tree, real_path

log = logging.getLogger("telestore.fs")
TEMPORARY_NAMES = {"desktop.ini", "thumbs.db", ".ds_store"}
TEMPORARY_ENDINGS = (".tmp", ".temp", ".crdownload", ".partial", ".swp", "~")
TB = 1024 ** 4
GROUP_SECONDS = 120  # files copied within this long of each other into the same folder upload as one group
STORAGE_SECONDS = 60
SLOW_SECONDS = 2.0
SAY_AGAIN = 300  # seconds before the same problem is reported again
_slow_logged: Dict[str, float] = {}  # request -> when it was last logged as slow (at most every 10 s each)
ACCMODE = getattr(os, "O_ACCMODE", 3)  # (Windows' os has no O_ACCMODE; WinFsp sends 0, 1 or 2)


def is_temporary(name: str) -> bool:
    """An app's scratch file (Word's ~$doc.docx, *.tmp, Thumbs.db…): kept on this PC, never uploaded."""
    low = name.lower()
    return (low in TEMPORARY_NAMES or low.startswith("~$") or low.startswith(".~lock.")
            or low.endswith(TEMPORARY_ENDINGS))


def _err(code: int, text: str = "") -> OSError:
    return OSError(code, text or os.strerror(code))


def fs_errors(fn):
    """Turns the app's errors into the errno File Explorer understands."""
    @functools.wraps(fn)
    def wrapper(self, *args, **kw):
        started = time.monotonic()
        try:
            return fn(self, *args, **kw)
        except FileNotFoundError:
            raise _err(errno.ENOENT)
        except ApiError as e:
            code = {404: errno.ENOENT, 403: errno.EACCES, 409: errno.EEXIST, 401: errno.EACCES}.get(e.status, errno.EIO)
            self._problem(f"{fn.__name__}: {e}")
            raise _err(code, str(e))
        except ReadError as e:
            self._problem(str(e))
            raise _err(errno.EIO, str(e))
        except OSError:
            raise
        except Exception as e:  # never take the drive down
            log.exception(f"{fn.__name__} {args[:1]}")
            raise _err(errno.EIO, str(e))
        finally:
            took = time.monotonic() - started
            if took >= SLOW_SECONDS and time.monotonic() - _slow_logged.get(fn.__name__, -1e9) >= 10:
                _slow_logged[fn.__name__] = time.monotonic()
                log.info(f"File Explorer waited {took:.1f} s for {fn.__name__} {args[0] if args else ''}")
    return wrapper


@dataclass(eq=False)
class Handle:
    node: Node
    write: bool
    file: Optional[object] = None  # the copy on this PC, when there is one
    lock: threading.Lock = None

    def __post_init__(self):
        self.lock = threading.Lock()


class DriveFS:
    def __init__(self, api, tree: Tree, reader, uploads, staging: str,
                 on_problem: Optional[Callable[[str], None]] = None):
        self.api, self.tree, self.reader, self.uploads = api, tree, reader, uploads
        self.staging = staging
        self.on_problem = on_problem
        self.handles: Dict[int, Handle] = {}
        self.counter = itertools.count(1)
        self.lock = tree.lock  # one lock for the tree and the nodes' local state
        self.changes = threading.Lock()  # one change on the server at a time
        self.by_job: Dict[str, Node] = {}
        self.started = time.time()
        self.groups: Dict[str, dict] = {}  # recent groups: {id, name, root, last}; see _group
        self._storage = (0.0, None)
        self._storage_fetch = threading.Lock()
        self._said: Dict[str, float] = {}  # problem -> when it was last reported
        self.uid = os.getuid() if hasattr(os, "getuid") else 0
        self.gid = os.getgid() if hasattr(os, "getgid") else 0
        os.makedirs(staging, exist_ok=True)

    # ── Start-up: uploads left from the last run show in their folders again ──
    def restore_pending(self) -> None:
        keep = set()
        for job in self.uploads.pending():
            if not os.path.isfile(job.local):
                continue
            node = Node(job.name, False, size=job.size, mtime=job.created, ctime=job.created,
                        real=real_path(job.dest, job.name), local=job.local, job=job.id, replaces=job.replaces)
            self.by_job[job.id] = node
            self.tree.add_pending(node)
            keep.add(os.path.normcase(os.path.abspath(job.local)))
        for name in os.listdir(self.staging):  # copies nothing refers to any more
            path = os.path.join(self.staging, name)
            if os.path.normcase(os.path.abspath(path)) not in keep:
                _remove(path)

    def _problem(self, text: str) -> None:
        now = time.monotonic()
        if now - self._said.get(text, -SAY_AGAIN) < SAY_AGAIN:
            return  # File Explorer asks for a broken file again and again: once is enough
        self._said[text] = now
        if len(self._said) > 500:
            self._said = {t: at for t, at in self._said.items() if now - at < SAY_AGAIN}
        log.warning(text)
        if self.on_problem:
            try:
                self.on_problem(text)
            except Exception:
                pass

    # ── Looking ──
    def _stat(self, node: Node) -> dict:
        now = self.started
        if node.is_dir:
            mode = stat.S_IFDIR | (0o555 if node.area in ("root", "trash") or node is STARRED_NODE else 0o755)
            nlink = 2
        else:
            mode = stat.S_IFREG | (0o444 if node.area == "trash" else 0o644)
            nlink = 1
        mtime = node.mtime or now
        return {"st_mode": mode, "st_nlink": nlink, "st_size": node.size, "st_uid": self.uid, "st_gid": self.gid,
                "st_mtime": mtime, "st_atime": mtime, "st_ctime": node.ctime or mtime, "st_birthtime": node.ctime or mtime}

    @fs_errors
    def getattr(self, path: str, fh=None) -> dict:
        if fh is not None and fh in self.handles:
            return self._stat(self.handles[fh].node)
        return self._stat(self.tree.resolve(path))

    @fs_errors
    def readdir(self, path: str, fh=None):
        node = self.tree.resolve(path)
        if not node.is_dir:
            raise _err(errno.ENOTDIR)
        return [".", ".."] + [child.name for child in self.tree.children(node)]

    def _fetch_storage(self) -> None:
        try:
            try:
                known = self.api.storage()
            except Exception:
                known = self._storage[1] or {}
            self._storage = (time.monotonic(), known)
        finally:
            self._storage_fetch.release()

    @fs_errors
    def statfs(self, path: str) -> dict:
        # Asked very often (the free space File Explorer shows): answered with what's known, fetched in
        # the background when it's old
        at, known = self._storage
        if known is None:  # the first time only: asked for now
            try:
                known = self.api.storage()
            except ApiError:
                known = {}
            self._storage = (time.monotonic(), known)
        elif time.monotonic() - at > STORAGE_SECONDS and self._storage_fetch.acquire(blocking=False):
            threading.Thread(target=self._fetch_storage, name="storage", daemon=True).start()
        used = int(known.get("total_bytes") or 0)
        total = int(known.get("quota_bytes") or 0)
        if total <= used:
            total = max(used * 2, 10 * TB)  # Telegram has no limit: show plenty free
        block = 4096
        return {"f_bsize": block, "f_frsize": block, "f_blocks": total // block, "f_bfree": (total - used) // block,
                "f_bavail": (total - used) // block, "f_files": 10 ** 7, "f_ffree": 10 ** 7, "f_favail": 10 ** 7,
                "f_namemax": 255}

    # ── Opening, reading and writing ──
    def _home_dir(self, path: str) -> Node:
        """A folder new files may go in (Home or a folder in it, also when reached through Starred)."""
        node = self.tree.resolve(path)
        if not node.is_dir or node.area != "home":
            raise _err(errno.EACCES, "Only folders in Home can hold new files.")
        return node

    def _new_local(self) -> str:
        return os.path.join(self.staging, uuid.uuid4().hex)

    def _stop_upload(self, node: Node) -> None:
        """Called with the lock held: the upload is taken off the list at once and stopped in the
        background (not waited for here)."""
        if node.job:
            job_id, node.job = node.job, None
            self.by_job.pop(job_id, None)
            self.uploads.cancel(job_id, wait=False)

    def _local_copy(self, node: Node, empty: bool) -> None:
        """Called WITHOUT the lock: when a file that's only on Telegram is about to change, its copy on
        this PC is fetched first, outside the lock (File Explorer keeps working meanwhile)."""
        with self.lock:
            needed = not node.local and not empty and node.size > 0 and bool(node.id)
            file_id = node.id
        if not needed:
            return
        local = self._new_local()
        try:
            self.reader.copy_to(file_id, node.name, local)
        except BaseException:
            _remove(local)
            raise
        with self.lock:
            if node.local is None and node.id == file_id:
                node.replaces, node.local, node.size = node.id, local, os.path.getsize(local)
                self.tree.add_pending(node)
                local = None
        _remove(local)  # another request made its copy meanwhile

    def _make_local(self, node: Node, empty: bool) -> None:
        """A copy on this PC to change (made from Telegram unless it's being emptied)."""
        if node.local:
            self._stop_upload(node)  # it's changing again: upload the newest version once it's closed
            if empty:
                with open(node.local, "r+b") as f:
                    f.truncate(0)
                node.size = 0
            return
        local = self._new_local()
        if empty or node.size == 0 or not node.id:
            open(local, "wb").close()
            size = 0
        else:
            try:
                self.reader.copy_to(node.id, node.name, local)
            except BaseException:
                _remove(local)
                raise
            size = os.path.getsize(local)
        node.replaces, node.local, node.size = node.id, local, size
        self.tree.add_pending(node)

    @fs_errors
    def open(self, path: str, flags: int) -> int:
        node = self.tree.resolve(path)
        if node.is_dir:
            raise _err(errno.EISDIR)
        mode = flags & ACCMODE
        write = mode in (os.O_WRONLY, os.O_RDWR) or bool(flags & os.O_TRUNC)
        handle = Handle(node, write)
        if write:
            if node.area != "home":
                raise _err(errno.EACCES, "Files in Trash and Starred can't be changed here; open them from Home.")
            self._local_copy(node, empty=bool(flags & os.O_TRUNC))
            with self.lock:
                self._make_local(node, empty=bool(flags & os.O_TRUNC))
                node.writers += 1
                if flags & os.O_TRUNC:
                    node.dirty = True
            handle.file = open(node.local, "r+b")
        elif node.local:
            handle.file = open(node.local, "rb")
        fh = next(self.counter)
        self.handles[fh] = handle
        return fh

    @fs_errors
    def create(self, path: str, mode: int, flags: int = 0) -> int:
        folder, name = os.path.split(path.replace("\\", "/").rstrip("/"))
        parent = self._home_dir(folder or "/")
        self.tree.listing(parent.real)  # fetched (when needed) before the lock is taken
        with self.lock:
            known = self.tree.peek(parent.real)
            if known is None:  # (forgotten in between: a change was just made there)
                known = self.tree.listing(parent.real)
            existing = known.get(name.casefold())
            if existing is not None:
                if existing.is_dir:
                    raise _err(errno.EISDIR)
                self._make_local(existing, empty=True)
                node = existing
            else:
                local = self._new_local()
                open(local, "wb").close()
                now = time.time()
                node = Node(name, False, mtime=now, ctime=now, real=real_path(parent.real, name), local=local,
                            local_only=is_temporary(name))
                self.tree.add_pending(node)
            node.writers += 1
            node.dirty = True
        handle = Handle(node, True, open(node.local, "r+b"))
        fh = next(self.counter)
        self.handles[fh] = handle
        return fh

    @fs_errors
    def read(self, path: str, size: int, offset: int, fh: int) -> bytes:
        handle = self.handles.get(fh)
        if handle is None:
            raise _err(errno.EBADF)
        node = handle.node
        if handle.file is None and node.local:  # it got a copy on this PC since it was opened
            handle.file = open(node.local, "rb")
        if handle.file is not None:
            with handle.lock:
                handle.file.seek(offset)
                return handle.file.read(size)
        if not node.id:
            return b""
        return self.reader.read(node.id, node.name, offset, size)

    @fs_errors
    def write(self, path: str, data: bytes, offset: int, fh: int) -> int:
        handle = self.handles.get(fh)
        if handle is None or not handle.write:
            raise _err(errno.EBADF)
        with handle.lock:
            handle.file.seek(offset)
            handle.file.write(data)
        node = handle.node
        with self.lock:
            node.size = max(node.size, offset + len(data))
            node.mtime = time.time()
            node.dirty = True
        return len(data)

    @fs_errors
    def truncate(self, path: str, length: int, fh=None) -> int:
        handle = self.handles.get(fh) if fh is not None else None
        node = handle.node if handle else self.tree.resolve(path)
        if node.is_dir:
            raise _err(errno.EISDIR)
        if node.area != "home":
            raise _err(errno.EACCES)
        self._local_copy(node, empty=length == 0)
        with self.lock:
            if not node.local:
                self._make_local(node, empty=length == 0)
            elif node.job:
                self._stop_upload(node)
            with open(node.local, "r+b") as f:
                f.truncate(length)
            node.size = length
            node.mtime = time.time()
            node.dirty = True
            if node.writers == 0:
                self._upload(node)
        return 0

    @fs_errors
    def flush(self, path: str, fh: int) -> int:
        handle = self.handles.get(fh)
        if handle and handle.write and handle.file:
            with handle.lock:
                handle.file.flush()
        return 0

    def fsync(self, path: str, datasync: int, fh: int) -> int:
        return self.flush(path, fh)

    @fs_errors
    def release(self, path: str, fh: int) -> int:
        handle = self.handles.pop(fh, None)
        if handle is None:
            return 0
        if handle.file is not None:
            with handle.lock:
                handle.file.close()
        if handle.write:
            node = handle.node
            with self.lock:
                node.writers = max(0, node.writers - 1)
                if node.writers == 0 and node.dirty:
                    self._upload(node)
        return 0

    def _upload(self, node: Node) -> None:
        """Queues a closed, changed file (called with the lock held)."""
        node.dirty = False
        if node.local_only or not node.local or node.size == 0:
            return  # temporary and empty files stay on this PC (Telegram can't hold empty ones)
        self._stop_upload(node)
        job = self.uploads.add(node.local, node.parent_real, node.name, node.size, replaces=node.replaces,
                               group=self._group(node.parent_real))
        node.job = job.id
        self.by_job[job.id] = node

    def uploaded(self, job, file: Optional[dict]) -> None:
        """An upload finished: the file is on Telegram now (called from the upload loop)."""
        with self.lock:
            node = self.by_job.pop(job.id, None)
            if node is None or node.job != job.id:
                return
            local, old = node.local, node.replaces
            node.job, node.local, node.replaces = None, None, None
            node.id = (file or {}).get("id") or None
            self.tree.drop_pending(node)
            if node.id:
                self.tree.add(node)
            else:
                self.tree.invalidate(node.parent_real)  # saved before (409): its id comes with the next list
        if not node.writers:
            _remove(local)
        if old and old != node.id:
            threading.Thread(target=self._retire, args=(old,), name="old-version", daemon=True).start()

    def _retire(self, file_id: str) -> None:
        """The version a new one replaced goes to Trash (so an older version can still be got back)."""
        try:
            self.api.trash(file_id)
            self.tree.invalidate("trash")
        except ApiError as e:
            if e.status != 404:
                self._problem(f"Couldn't move the old version to Trash: {e}")
        self.reader.forget(file_id)

    def discard_upload(self, job_id: str) -> None:
        """Transfers' Remove: the upload stops and its file leaves the drive."""
        remove = None
        with self.lock:
            node = self.by_job.pop(job_id, None)
            job = self.uploads.get(job_id)
            if node is None:  # not in the drive's tree (yet): its copy on this PC goes now, not at the next start
                if job is not None and os.path.abspath(job.local).startswith(os.path.abspath(self.staging) + os.sep):
                    remove = job.local
            else:
                node.job = None
                if not node.writers:
                    self.tree.drop_pending(node)
                    self.tree.drop(node)
                    remove, node.local = node.local, None
        self.uploads.cancel(job_id)  # waited for (it may be reading the copy), outside the lock
        _remove(remove)

    # ── Changing ──
    @fs_errors
    def mkdir(self, path: str, mode: int) -> int:
        folder, name = os.path.split(path.replace("\\", "/").rstrip("/"))
        parent = self._home_dir(folder or "/")
        with self.changes:
            if self.tree.listing(parent.real).get(name.casefold()) is not None:
                raise _err(errno.EEXIST)
            self.api.create_folder(name, parent.real)
            self.tree.invalidate(parent.real)
            self._folder_made(real_path(parent.real, name), name)
        return 0

    @fs_errors
    def unlink(self, path: str) -> int:
        node = self.tree.resolve(path)
        if node.is_dir:
            raise _err(errno.EISDIR)
        with self.changes:
            self._delete(node)
        return 0

    @fs_errors
    def rmdir(self, path: str) -> int:
        node = self.tree.resolve(path)
        if not node.is_dir:
            raise _err(errno.ENOTDIR)
        if node in (ROOT, HOME_NODE, STARRED_NODE, TRASH_NODE):
            raise _err(errno.EACCES)
        with self.changes:
            if node.area == "home" and self.tree.pending_under(node.real):
                raise _err(errno.ENOTEMPTY, "Files in this folder are still uploading.")
            self._delete(node)
        return 0

    def _delete(self, node: Node) -> None:
        """Home: to Trash. Starred: unstar. Trash: delete forever. A file not uploaded yet: gone."""
        if node.area == "home" and node.local:
            remove = None
            with self.lock:
                job_id, node.job = node.job, None
                if job_id:
                    self.by_job.pop(job_id, None)
                self.tree.drop_pending(node)
                self.tree.drop(node)
                if not node.writers:
                    remove, node.local = node.local, None
            if job_id:
                self.uploads.cancel(job_id)  # waited for (it may be reading the copy), outside the lock
            _remove(remove)
            if node.replaces:  # the version on Telegram goes too
                self.api.trash(node.replaces)
                self.tree.invalidate("trash")
            return
        if not node.id:
            raise _err(errno.ENOENT)
        if node.area == "home":
            self.api.trash(node.id)
            self.tree.drop(node)
            if node.is_dir:
                self.tree.invalidate_under(node.real)
            self.tree.invalidate("trash", "starred")
        elif node.area == "starred":
            self.api.star(node.id, False)
            self.tree.drop(node, "starred")
        elif node.area == "trash":
            self.api.delete_forever(node.id)
            self.tree.drop(node, "trash")
            self.reader.forget(node.id)
        else:
            raise _err(errno.EACCES)

    @fs_errors
    def rename(self, old: str, new: str) -> int:
        src = self.tree.resolve(old)
        if src in (ROOT, HOME_NODE, STARRED_NODE, TRASH_NODE):
            raise _err(errno.EACCES)
        folder, name = os.path.split(new.replace("\\", "/").rstrip("/"))
        dest = self.tree.resolve(folder or "/")
        if not dest.is_dir:
            raise _err(errno.ENOTDIR)
        with self.changes:
            if dest is TRASH_NODE:
                if src.area == "trash":
                    raise _err(errno.EACCES)
                if src.area == "starred":
                    self.api.trash(src.id)
                    self.tree.invalidate("starred", "trash", src.parent_real)
                else:
                    self._delete(src)
                return 0
            if dest is STARRED_NODE:
                if src.area != "home" or not src.id or src.local:
                    raise _err(errno.EACCES, "Only files and folders already in TeleStore can be starred.")
                self.api.star(src.id, True)
                self.tree.invalidate("starred")
                return 0
            if dest.area != "home":
                raise _err(errno.EACCES)
            existing = self.tree.listing(dest.real).get(name.casefold())
            if existing is not None and existing is not src:
                if existing.is_dir:
                    raise _err(errno.EEXIST)
                self._delete(existing)  # Windows' "replace": the file that was there goes to Trash
            if src.area == "trash":
                self._restore(src, dest, name)
            elif src.local:
                self._rename_local(src, dest, name)
            else:
                self._move(src, dest, name)
        return 0

    def _restore(self, src: Node, dest: Node, name: str) -> None:
        """From Trash back to Home: restored where it was, then moved or renamed if dropped elsewhere."""
        self.api.restore(src.id)
        if src.parent_real.casefold() != dest.real.casefold():
            self.api.move(src.id, dest.real)
        if src.real.rsplit("/", 1)[-1] != name:
            self.api.rename(src.id, name)
        self.tree.invalidate("trash", "starred", src.parent_real, dest.real)

    def _rename_local(self, src: Node, dest: Node, name: str) -> None:
        """A file not uploaded yet: it uploads under its new name (an upload already running starts again)."""
        with self.lock:
            uploading = bool(src.job)
            self._stop_upload(src)
            self.tree.drop_pending(src)
            src.name, src.real = name, real_path(dest.real, name)
            src.local_only = is_temporary(name)
            self.tree.add_pending(src)
            if src.writers == 0 and (uploading or not src.local_only):
                self._upload(src)

    def _move(self, src: Node, dest: Node, name: str) -> None:
        if src.is_dir and self.tree.pending_under(src.real):
            raise _err(errno.EBUSY, "Files in this folder are still uploading.")
        old_parent = src.parent_real
        if old_parent.casefold() != dest.real.casefold():
            self.api.move(src.id, dest.real)
        if src.real.rsplit("/", 1)[-1] != name:
            self.api.rename(src.id, name)
        if src.is_dir:  # File Explorer's "New folder", then its name: the group follows it
            self._folder_renamed(src.real, real_path(dest.real, name), name)
        with self.lock:
            self.tree.drop(src, "starred" if src.area == "starred" else None)
            if src.is_dir:
                self.tree.invalidate_under(src.real)
            self.tree.invalidate(old_parent, dest.real, "starred")

    # ── Groups: what Transfers shows as one upload ──
    def _folder_made(self, real: str, name: str) -> None:
        """A new folder starts a group, unless it's inside a folder being copied in right now."""
        if self._active_folder_group(real):
            return
        gid = uuid.uuid4().hex
        self.groups[gid] = {"id": gid, "name": name, "root": real, "last": time.monotonic()}

    def _folder_renamed(self, old: str, new: str, name: str) -> None:
        for g in self.groups.values():
            if g["root"] and g["root"].casefold() == old.casefold():
                g["root"], g["name"] = new, name

    def _active_folder_group(self, folder: str) -> Optional[dict]:
        now, low = time.monotonic(), folder.casefold()
        for g in self.groups.values():
            root = g["root"].casefold()
            if g["root"] and now - g["last"] < GROUP_SECONDS and (low == root or low.startswith(root + "/")):
                g["last"] = now
                return g
        return None

    def _group(self, folder: str) -> tuple:
        """(id, name, root) for a file going up to [folder]: the folder being copied in that holds it,
        else the files copied into this folder in the last couple of minutes (root "")."""
        g = self._active_folder_group(folder)
        if g is None:
            key = "files:" + folder.casefold()
            g = self.groups.get(key)
            if g is None or time.monotonic() - g["last"] >= GROUP_SECONDS:
                g = self.groups[key] = {"id": uuid.uuid4().hex, "name": folder.rsplit("/", 1)[-1] or "Home",
                                        "root": "", "last": 0.0}
            g["last"] = time.monotonic()
        for key in [k for k, v in self.groups.items() if time.monotonic() - v["last"] > 24 * 3600]:
            del self.groups[key]
        return g["id"], g["name"], g["root"]

    def cancel_jobs(self, job_ids) -> None:
        """Transfers' Cancel: these uploads stop and their files leave the drive."""
        for job_id in list(job_ids):
            self.discard_upload(job_id)

    # ── Accepted and ignored (TeleStore keeps no permissions or times of its own) ──
    def chmod(self, path: str, mode: int) -> int:
        return 0

    def chown(self, path: str, uid: int, gid: int) -> int:
        return 0

    def utimens(self, path: str, times=None) -> int:
        return 0


def _remove(path: Optional[str]) -> None:
    if not path:
        return
    try:
        os.remove(path)
    except OSError:
        pass
