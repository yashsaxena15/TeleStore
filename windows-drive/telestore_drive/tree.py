"""What the drive shows: Home, Starred and Trash, from the TeleStore server's lists.

Each folder's list is kept for a short while (FRESH seconds), so File Explorer's many questions about
the same folder don't each go to the server; changes made on the website or the phone show up when it
is fetched again. A list that's older than that is still answered with at once, and fetched again in
the background: File Explorer waits for the server only for a folder it has never listed (or one this
PC just changed), never just because a list got old, so it doesn't stop responding while a big
folder's list comes. Files written on this PC that haven't finished uploading are laid over the server's
lists ("pending"), so they show at once with their size.

Names are matched without regard to case, as Windows does.
"""

import logging
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Dict, List, Optional

from telestore_drive.api import ApiError

log = logging.getLogger("telestore.tree")
FRESH = 30.0  # seconds a folder's list is used before it is fetched again
RETRY = 10.0  # after a failed fetch, the old list is used this long before trying again
HOME = "/Home"


@dataclass(eq=False)
class Node:
    name: str  # as the drive shows it
    is_dir: bool
    size: int = 0
    mtime: float = 0.0
    ctime: float = 0.0
    id: Optional[str] = None  # the server's id (None: not on the server yet)
    real: str = ""  # its full TeleStore path ("/Home/a/b.txt"); for trashed items, where they were
    area: str = "home"  # root, home, starred or trash
    local: Optional[str] = None  # the file on this PC holding its contents (being written or waiting to upload)
    job: Optional[str] = None  # its upload
    replaces: Optional[str] = None  # the server file this new version replaces once it's uploaded
    local_only: bool = False  # an app's temporary file (~$x.docx, *.tmp): kept on this PC, never uploaded
    writers: int = 0  # handles open for writing
    dirty: bool = False  # written since it was last uploaded

    @property
    def parent_real(self) -> str:
        parent = self.real.rsplit("/", 1)[0]
        return parent or HOME


ROOT = Node("", True, area="root")
HOME_NODE = Node("Home", True, real=HOME, area="home")
STARRED_NODE = Node("Starred", True, real="starred", area="starred")
TRASH_NODE = Node("Trash", True, real="trash", area="trash")
TOPS = {"home": HOME_NODE, "starred": STARRED_NODE, "trash": TRASH_NODE}


def parse_time(value) -> float:
    if not value:
        return 0.0
    if isinstance(value, (int, float)):
        return float(value)
    try:
        text = str(value).replace("Z", "+00:00")
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)  # the server's times are UTC
        return dt.timestamp()
    except ValueError:
        return 0.0


def real_path(folder: str, name: str) -> str:
    folder = folder or HOME
    if folder in ("/", "Home"):
        folder = HOME
    return f"{folder.rstrip('/')}/{name}"


def node_from(doc: dict, area: str) -> Node:
    name = str(doc.get("file_name") or "file")
    modified = parse_time(doc.get("modified_date") or doc.get("upload_date") or doc.get("created_at"))
    created = parse_time(doc.get("created_at") or doc.get("upload_date")) or modified
    return Node(name=name, is_dir=doc.get("file_type") == "folder", size=int(doc.get("file_size") or 0),
                mtime=modified, ctime=created, id=str(doc.get("id") or doc.get("_id") or "") or None,
                real=real_path(str(doc.get("file_path") or HOME), name), area=area)


def unique_names(nodes: List[Node]) -> None:
    """Starred and Trash hold items from many folders: a second "a.txt" shows as "a (2).txt"."""
    seen = set()
    for node in nodes:
        name = node.name
        if name.casefold() in seen:
            stem, dot, ext = name.rpartition(".")
            if node.is_dir or not dot or not stem:
                stem, ext, dot = name, "", ""
            n = 2
            while f"{stem} ({n}){dot}{ext}".casefold() in seen:
                n += 1
            node.name = f"{stem} ({n}){dot}{ext}"
        seen.add(node.name.casefold())


class _Listing:
    def __init__(self, children: Dict[str, Node], at: float):
        self.children = children
        self.at = at


class Tree:
    def __init__(self, api, fresh: float = FRESH):
        self.api = api
        self.fresh = fresh
        self.lock = threading.RLock()
        self.listings: Dict[str, _Listing] = {}
        self.fetching: Dict[str, threading.Lock] = {}
        self.pending: Dict[str, Node] = {}  # real path (casefolded) -> a file on this PC not on the server yet
        self.edits: Dict[str, int] = {}  # folder -> changes made to its list from this PC (see _refresh)

    # ── Lists ──
    def _fetch(self, key: str) -> Dict[str, Node]:
        area = key if key in ("starred", "trash") else "home"
        nodes = [node_from(d, area) for d in self.api.list_all(key)]
        if area != "home":
            unique_names(nodes)
        return {n.name.casefold(): n for n in nodes}

    def listing(self, key: str) -> Dict[str, Node]:
        """A folder's children by casefolded name ("/Home/…", "starred" or "trash"), with pending files."""
        with self.lock:
            known = self.listings.get(key)
            if known and time.monotonic() - known.at < self.fresh:
                return self._merged(key, known.children)
            gate = self.fetching.setdefault(key, threading.Lock())
            if known is not None:  # old: answered with now, fetched again in the background
                if gate.acquire(blocking=False):
                    threading.Thread(target=self._refresh, args=(key, gate, self.edits.get(key, 0)), name="list",
                                     daemon=True).start()
                return self._merged(key, known.children)
        with gate:  # one fetch per folder at a time; the others wait for it
            with self.lock:
                known = self.listings.get(key)
                if known and time.monotonic() - known.at < self.fresh:
                    return self._merged(key, known.children)
            try:
                children = self._fetch(key)
            except ApiError as e:
                if known is None:
                    raise
                log.info(f"Using the last list of {key} ({e})")
                with self.lock:
                    known.at = time.monotonic() - self.fresh + RETRY
                    return self._merged(key, known.children)
            with self.lock:
                self.listings[key] = _Listing(children, time.monotonic())
                return self._merged(key, children)

    def _refresh(self, key: str, gate: threading.Lock, edits: int) -> None:
        """Fetches an old list again (the gate is held; released here)."""
        try:
            try:
                children = self._fetch(key)
            except ApiError as e:
                log.info(f"Using the last list of {key} ({e})")
                with self.lock:
                    known = self.listings.get(key)
                    if known is not None:
                        known.at = time.monotonic() - self.fresh + RETRY
                return
            except Exception:
                log.exception(f"Fetching the list of {key}")
                return
            with self.lock:
                # Kept only if nothing changed in this folder from this PC meanwhile (else it was fetched
                # before that change: the next ask fetches it again)
                if self.edits.get(key, 0) == edits:
                    self.listings[key] = _Listing(children, time.monotonic())
        finally:
            gate.release()

    def peek(self, key: str) -> Optional[Dict[str, Node]]:
        """A folder's list as it's kept now (with pending files), without asking the server; None when
        it isn't kept."""
        with self.lock:
            known = self.listings.get(key)
            return None if known is None else self._merged(key, known.children)

    def _merged(self, key: str, children: Dict[str, Node]) -> Dict[str, Node]:
        if not self.pending or key in ("starred", "trash"):
            return dict(children)
        out = dict(children)
        folder = key.casefold()
        for node in self.pending.values():
            if node.parent_real.casefold() == folder:
                out[node.name.casefold()] = node  # a new version being written covers the server's
        return out

    def children(self, node: Node) -> List[Node]:
        if node.area == "root":
            return [HOME_NODE, STARRED_NODE, TRASH_NODE]
        if not node.is_dir:
            return []
        if node is STARRED_NODE or node is TRASH_NODE:
            return list(self.listing(node.real).values())
        if node.area == "trash":
            return []  # a trashed folder shows empty; restore it to see inside
        return list(self.listing(node.real).values())

    # ── Paths ──
    def resolve(self, path: str) -> Node:
        """The node at a drive path like "/Home/Movies/a.mp4"; FileNotFoundError when there's none."""
        parts = [p for p in path.replace("\\", "/").split("/") if p]
        if not parts:
            return ROOT
        top = TOPS.get(parts[0].casefold())
        if top is None:
            raise FileNotFoundError(path)
        node = top
        for name in parts[1:]:
            if not node.is_dir or (node.area == "trash" and node is not TRASH_NODE):
                raise FileNotFoundError(path)
            found = self.listing(node.real).get(name.casefold())
            if found is None:
                raise FileNotFoundError(path)
            node = found
        return node

    def find(self, path: str) -> Optional[Node]:
        try:
            return self.resolve(path)
        except FileNotFoundError:
            return None

    # ── Changes made from this PC ──
    def add(self, node: Node, key: Optional[str] = None) -> None:
        """Shows a node in its folder's list (if that list is kept)."""
        key = key or node.parent_real
        with self.lock:
            self._edited(key)
            known = self.listings.get(key)
            if known:
                known.children[node.name.casefold()] = node

    def drop(self, node: Node, key: Optional[str] = None) -> None:
        key = key or node.parent_real
        with self.lock:
            self._edited(key)
            known = self.listings.get(key)
            if known and known.children.get(node.name.casefold()) is node:
                del known.children[node.name.casefold()]
            if self.pending.get(node.real.casefold()) is node:
                del self.pending[node.real.casefold()]

    def add_pending(self, node: Node) -> None:
        with self.lock:
            self.pending[node.real.casefold()] = node

    def drop_pending(self, node: Node) -> None:
        with self.lock:
            if self.pending.get(node.real.casefold()) is node:
                del self.pending[node.real.casefold()]

    def _edited(self, key: str) -> None:
        self.edits[key] = self.edits.get(key, 0) + 1

    def invalidate(self, *keys: str) -> None:
        with self.lock:
            for key in keys:
                self._edited(key)
                self.listings.pop(key, None)

    def invalidate_under(self, folder: str) -> None:
        """Forgets the lists of a folder and everything inside it (it moved or was renamed)."""
        low = folder.casefold()
        with self.lock:
            for key in list(self.listings):
                if key.casefold() == low or key.casefold().startswith(low + "/"):
                    self._edited(key)
                    del self.listings[key]

    def pending_under(self, folder: str) -> List[Node]:
        low = folder.casefold() + "/"
        with self.lock:
            return [n for k, n in self.pending.items() if k.startswith(low)]
