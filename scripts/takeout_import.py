#!/usr/bin/env python3
"""Imports a Google Photos Takeout into TeleStore Photos, straight from Google Drive.

Runs on the server's VM. Nothing goes through anyone's PC, and nothing is written to the VM's
disk but a small state file. The zips are read where they are in Drive (rclone):

1. scan: reads each zip's table of contents. The same photo is often in a year folder, an album and
   the Archive; each photo or video is imported once (same size and CRC32 = same file). Then it
   fetches the JSON Google keeps next to each photo (when it was taken, where, favourite, its phone
   folder). The JSONs are usually in another zip than their photo, so all are read first.
2. run: streams the zips, and uploads each photo into Photos' library with all of that at once:
   taken_at and the phone folder on the upload, then favourite, Archive, caption, location, its
   albums (made as Photos albums) and the Locked folder. Trash is left out. Photos already in the
   library (the phone's backup) aren't uploaded again; they get the Google details that are missing.

It can be stopped at any time and started again: what's done is remembered in STATE/state.db.

Usage (on the server's VM):
    python3 scripts/takeout_import.py mint-token --user admin     # once: a sign-in for the import
    python3 scripts/takeout_import.py scan                        # what would be imported
    python3 scripts/takeout_import.py run                         # import (hours; resumable)
    python3 scripts/takeout_import.py status                      # how far it got

The sign-in shows in Settings › Devices as "Google Photos import"; signing it out there stops the import.
"""

from __future__ import annotations

import argparse
import datetime
import io
import json
import logging
import os
import re
import secrets
import socket
import sqlite3
import struct
import subprocess
import sys
import threading
import time
import zipfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Callable, Dict, Iterable, Iterator, List, Optional, Tuple

LIBRARY = "/Home/TeleStore Photos"
ROOT = "Google Photos"
YEAR = re.compile(r"^Photos from \d{4}$")
ARCHIVE, LOCKED, TRASH = "Archive", "Locked Folder", {"Trash", "Bin"}
NOT_MEDIA = {"metadata.json", "user-generated-memory-titles.json", "remember-list.json",
             "shared_album_comments.json", "print-subscriptions.json"}
JSON_SPAN_GAP = 256 * 1024  # JSONs closer than this are fetched in one read
JSON_SPAN_MAX = 4 * 1024 * 1024
STREAM_GAP = 32 * 1024 * 1024  # a skipped stretch longer than this is jumped over (a new read)
BLOCK = 1024 * 1024

log = logging.getLogger("takeout")


# ── The zips ─────────────────────────────────────────────────────────────────
@dataclass(frozen=True)
class Entry:
    zip: str
    path: str  # "Takeout/Google Photos/Photos from 2024/IMG_1.jpg"
    offset: int  # where its local header starts
    csize: int
    size: int
    crc: int
    method: int

    @property
    def folder(self) -> str:
        parts = self.path.split("/")
        return parts[-2] if len(parts) >= 2 else ""

    @property
    def name(self) -> str:
        return self.path.rsplit("/", 1)[-1]

    @property
    def in_photos(self) -> bool:
        parts = self.path.split("/")
        return len(parts) == 4 and parts[1] == ROOT


class LocalSource:
    """Zips in a folder (tests, or a Takeout downloaded to disk)."""

    def __init__(self, folder: str):
        self.folder = folder

    def zips(self) -> List[str]:
        return sorted(n for n in os.listdir(self.folder) if n.lower().endswith(".zip"))

    def size(self, name: str) -> int:
        return os.path.getsize(os.path.join(self.folder, name))

    def read(self, name: str, start: int, end: int) -> bytes:
        with open(os.path.join(self.folder, name), "rb") as f:
            f.seek(start)
            return f.read(end - start)

    def stream(self, name: str, start: int, end: int) -> io.RawIOBase:
        f = open(os.path.join(self.folder, name), "rb")
        f.seek(start)
        return _Limited(f, end - start)

    def close(self):
        pass


class _Limited(io.RawIOBase):
    def __init__(self, f, left: int):
        self.f, self.left = f, left

    def readable(self):
        return True

    def readinto(self, b):
        n = min(len(b), self.left)
        if n <= 0:
            return 0
        got = self.f.readinto(memoryview(b)[:n])
        self.left -= got
        return got

    def close(self):
        self.f.close()
        super().close()


class RcloneSource:
    """Zips in Google Drive, read with rclone: small reads (tables of contents, JSONs) from a local
    `rclone serve http` (password-protected, this machine only); long stretches with `rclone cat`."""

    def __init__(self, remote: str):
        import requests

        self.remote = remote.rstrip("/")
        self._sizes: Dict[str, int] = {}
        self.user, self.password = "takeout", secrets.token_hex(16)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        env = {**os.environ, "RCLONE_USER": self.user, "RCLONE_PASS": self.password}
        self.proc = subprocess.Popen(
            ["rclone", "serve", "http", self.remote, "--addr", f"127.0.0.1:{self.port}", "--read-only",
             "--vfs-read-chunk-size", "128k", "--vfs-read-chunk-size-limit", "off", "--buffer-size", "0"],
            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.http = requests.Session()
        self.http.auth = (self.user, self.password)
        for _ in range(120):
            try:
                if self.http.get(self._url(""), timeout=5).status_code == 200:
                    break
            except requests.RequestException:
                pass
            time.sleep(1)
        else:
            self.close()
            raise RuntimeError("rclone serve didn't start")

    def _url(self, name: str) -> str:
        from urllib.parse import quote
        return f"http://127.0.0.1:{self.port}/{quote(name)}"

    def zips(self) -> List[str]:
        out = subprocess.run(["rclone", "lsjson", self.remote], check=True, capture_output=True, text=True).stdout
        found = sorted((f["Name"], f["Size"]) for f in json.loads(out) if f["Name"].lower().endswith(".zip"))
        self._sizes.update(dict(found))
        return [n for n, _ in found]

    def size(self, name: str) -> int:
        if name not in self._sizes:
            self.zips()
        return self._sizes[name]

    def read(self, name: str, start: int, end: int) -> bytes:
        for attempt in range(6):
            try:
                r = self.http.get(self._url(name), headers={"Range": f"bytes={start}-{end - 1}"}, timeout=300)
                if r.status_code in (200, 206):
                    data = r.content if r.status_code == 206 else r.content[start:end]
                    if len(data) == end - start:
                        return data
                raise IOError(f"read {name} {start}-{end}: HTTP {r.status_code}, {len(r.content)} bytes")
            except Exception as e:  # Drive hiccups: try again a little later
                if attempt == 5:
                    raise
                log.warning(f"{e}; trying again")
                time.sleep(5 * (attempt + 1))
        raise AssertionError("unreachable")

    def stream(self, name: str, start: int, end: int) -> io.RawIOBase:
        proc = subprocess.Popen(["rclone", "cat", f"{self.remote}/{name}", "--offset", str(start), "--count", str(end - start)],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
        return _Process(proc)

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()


class _Process(io.RawIOBase):
    def __init__(self, proc):
        self.proc = proc

    def readable(self):
        return True

    def readinto(self, b):
        return self.proc.stdout.readinto(b)

    def close(self):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait()
        super().close()


class _RangeFile(io.RawIOBase):
    """A zip in the source, as a file zipfile can seek in (to read its table of contents)."""

    def __init__(self, source, name: str):
        self.source, self.name, self.pos, self.length = source, name, 0, source.size(name)
        self.cache: Dict[int, bytes] = {}

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, pos, whence=0):
        self.pos = pos if whence == 0 else self.pos + pos if whence == 1 else self.length + pos
        return self.pos

    def readinto(self, b):
        n = min(len(b), self.length - self.pos)
        if n <= 0:
            return 0
        out, pos = bytearray(), self.pos
        while len(out) < n:
            block = pos // BLOCK
            if block not in self.cache:
                self.cache[block] = self.source.read(self.name, block * BLOCK, min(self.length, (block + 1) * BLOCK))
            data = self.cache[block][pos - block * BLOCK:]
            take = data[:n - len(out)]
            out += take
            pos += len(take)
        b[:n] = out
        self.pos += n
        return n


def table_of_contents(source, name: str) -> List[Entry]:
    with zipfile.ZipFile(_RangeFile(source, name)) as z:
        return [Entry(name, i.filename, i.header_offset, i.compress_size, i.file_size, i.CRC, i.compress_type)
                for i in z.infolist() if not i.is_dir()]


def _data_start(header: bytes, entry: Entry) -> int:
    """How far after its offset an entry's data starts (its local header's length)."""
    sig, *_rest = struct.unpack("<I", header[:4])
    if sig != 0x04034B50:
        raise IOError(f"{entry.zip}: no local header for {entry.path} at {entry.offset}")
    name_len, extra_len = struct.unpack("<HH", header[26:30])
    return 30 + name_len + extra_len


class Damaged(Exception):
    """A file in the zip doesn't match its checksum (only it is skipped)."""


def _inflate(entry: Entry, chunks: Iterable[bytes]) -> Iterator[bytes]:
    """The entry's bytes from its stored data, checked against its CRC32."""
    crc = 0
    if entry.method == zipfile.ZIP_DEFLATED:
        d = zlib.decompressobj(-15)
        for c in chunks:
            out = d.decompress(c)
            if out:
                crc = zlib.crc32(out, crc)
                yield out
        out = d.flush()
        if out:
            crc = zlib.crc32(out, crc)
            yield out
    elif entry.method == zipfile.ZIP_STORED:
        for c in chunks:
            crc = zlib.crc32(c, crc)
            yield c
    else:
        raise Damaged(f"{entry.path}: compression {entry.method} isn't supported")
    if crc != entry.crc:
        raise Damaged(f"{entry.path}: damaged (CRC doesn't match)")


def read_small(source, entries: List[Entry]) -> Dict[Entry, bytes]:
    """Small entries (JSONs) of one zip, near ones read together."""
    out: Dict[Entry, bytes] = {}
    entries = sorted(entries, key=lambda e: e.offset)
    i = 0
    while i < len(entries):
        span = [entries[i]]
        end = entries[i].offset + 30 + 1024 + entries[i].csize
        while i + 1 < len(entries) and entries[i + 1].offset - end < JSON_SPAN_GAP \
                and entries[i + 1].offset + entries[i + 1].csize + 1054 - span[0].offset < JSON_SPAN_MAX:
            i += 1
            span.append(entries[i])
            end = max(end, entries[i].offset + 30 + 1024 + entries[i].csize)
        start = span[0].offset
        data = source.read(span[0].zip, start, min(end, source.size(span[0].zip)))
        for e in span:
            at = e.offset - start
            try:
                begin = at + _data_start(data[at:at + 30], e)
                out[e] = b"".join(_inflate(e, [data[begin:begin + e.csize]]))
            except (Damaged, IOError) as err:  # without its JSON the photo still comes, undated
                log.warning(str(err))
        i += 1
    return out


class Stretch:
    """Reads entries one after another from one long read of a zip."""

    REOPENS = 8  # reads opened again in a row, with nothing read between, before giving up

    def __init__(self, source, zip_name: str, start: int, end: int):
        self.source, self.zip_name, self.end = source, zip_name, end
        self.raw = source.stream(zip_name, start, end)
        self.pos = start
        self.reopens = 0

    def _reopen(self, at: int):
        """Google Drive drops a long read every 20 minutes or so: a new one goes on from the same
        byte (the zip's data is one stream, so a video being uploaded carries on where it was)."""
        self.reopens += 1
        if self.reopens > self.REOPENS:
            raise IOError("the zip ended early (connection lost?)")
        log.warning(f"{self.zip_name}: the read stopped at {at}; going on from there")
        self.raw.close()
        time.sleep(5 * self.reopens)
        self.raw = self.source.stream(self.zip_name, at, self.end)

    def _read(self, n: int) -> bytes:
        out = bytearray()
        while len(out) < n:
            got = self.raw.read(min(n - len(out), BLOCK))
            if not got:
                self._reopen(self.pos + len(out))
                continue
            self.reopens = 0
            out += got
        self.pos += n
        return bytes(out)

    def skip_to(self, pos: int):
        while self.pos < pos:
            self._read(min(BLOCK, pos - self.pos))

    def entry(self, e: Entry) -> Iterator[bytes]:
        """The entry's bytes (it must be read to its end before the next one)."""
        self.skip_to(e.offset)
        head = self._read(30)
        self._read(_data_start(head, e) - 30)
        left = e.csize

        def raw():
            nonlocal left
            while left:
                c = self._read(min(BLOCK, left))
                left -= len(c)
                yield c

        yield from _inflate(e, raw())

    def close(self):
        self.raw.close()


# ── What to import ───────────────────────────────────────────────────────────
def sidecar_for(name: str, jsons: set) -> Optional[str]:
    """The JSON Google keeps for the photo [name] among [jsons] (names in its folder)."""
    n = None
    base = name
    m = re.match(r"^(.*?) ?\((\d+)\)(\.[^.()]+)?$", name)  # IMG(1).jpg, "X.MP (1)"
    if m:
        base, n = m.group(1) + (m.group(3) or ""), m.group(2)
    bases = [base]
    stem, ext = os.path.splitext(base)
    if stem.lower().endswith("-edited"):
        bases.append(stem[:-7] + ext)
    if ext.upper() == ".MP":  # a Pixel motion photo's video: its photo's JSON
        bases.append(base + ".jpg")
    tails = [f".supplemental-metadata({n}).json", f"({n}).json"] if n else [".supplemental-metadata.json", ".json"]
    candidates = ([f"{name}.supplemental-metadata.json", f"{name}.json"] if n else []) + [b + t for b in bases for t in tails]
    for c in candidates:
        if c in jsons:
            return c
    # Long names: Google cuts the JSON's name short
    for j in sorted(jsons):
        core = j[:-5]
        jm = re.match(r"^(.*)\((\d+)\)$", core)
        jn = jm.group(2) if jm else None
        if jm:
            core = jm.group(1)
        if jn != n or len(core) < 30:
            continue
        for b in bases:
            if f"{b}.supplemental-metadata".startswith(core) or b.startswith(core):
                return j
    return None


def upload_name(name: str) -> str:
    """A Pixel motion photo's video half ("PXL_….MP") gets .mp4, so it plays as a video."""
    if re.search(r"\.MP( \(\d+\))?$", name, re.IGNORECASE):
        return name + ".mp4"
    return name


def details(sidecar: Optional[dict]) -> dict:
    """What TeleStore keeps from Google's JSON."""
    sc = sidecar or {}
    out: dict = {}
    for key in ("photoTakenTime", "creationTime"):
        try:
            ts = int((sc.get(key) or {}).get("timestamp") or 0)
        except (TypeError, ValueError):
            ts = 0
        if ts > 0:
            out["taken_at"] = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
            break
    for key in ("geoData", "geoDataExif"):
        g = sc.get(key) or {}
        lat, lon = g.get("latitude"), g.get("longitude")
        if isinstance(lat, (int, float)) and isinstance(lon, (int, float)) and (lat or lon) and abs(lat) <= 90 and abs(lon) <= 180:
            out["latitude"], out["longitude"] = float(lat), float(lon)
            break
    caption = (sc.get("description") or "").strip()
    if caption:
        out["caption"] = caption[:2000]
    if sc.get("favorited"):
        out["favorite"] = True
    if sc.get("archived"):
        out["archived"] = True
    folder = (((sc.get("googlePhotosOrigin") or {}).get("mobileUpload") or {}).get("deviceFolder") or {}).get("localFolderName")
    if isinstance(folder, str) and folder.strip() and "/" not in folder:
        out["device_folder"] = folder.strip()[:100]
    return out


@dataclass
class Item:
    key: str
    entry: Entry
    name: str
    sidecar: Optional[Entry] = None
    albums: List[str] = field(default_factory=list)  # folders
    archived: bool = False
    locked: bool = False


def _kind(folder: str) -> str:
    if YEAR.match(folder):
        return "year"
    if folder == ARCHIVE:
        return "archive"
    if folder == LOCKED:
        return "locked"
    if folder in TRASH:
        return "trash"
    return "album"


def plan(entries: List[Entry]) -> Tuple[List[Item], Dict[str, Entry]]:
    """One item per photo or video (copies in several folders are one), and each album folder's
    metadata.json. Trash is left out."""
    jsons: Dict[str, Dict[str, Entry]] = {}
    media: Dict[str, List[Entry]] = {}
    album_meta: Dict[str, Entry] = {}
    for e in entries:
        if not e.in_photos:
            continue
        if e.name == "metadata.json":
            album_meta[e.folder] = e
        elif e.name.lower().endswith(".json"):
            if e.name not in NOT_MEDIA:
                jsons.setdefault(e.folder, {})[e.name] = e
        else:
            media.setdefault(f"{e.size}:{e.crc:08x}", []).append(e)
    rank = {"year": 0, "archive": 1, "album": 2, "locked": 3}
    items = []
    for key, copies in media.items():
        kept = [c for c in copies if _kind(c.folder) != "trash"]
        if not kept:
            continue
        kept.sort(key=lambda c: (rank[_kind(c.folder)], c.zip, c.offset))
        chosen = kept[0]
        item = Item(key, chosen, upload_name(chosen.name))
        for c in kept:  # its JSON: next to the copy imported, else next to another copy
            folder_jsons = jsons.get(c.folder, {})
            found = sidecar_for(c.name, set(folder_jsons))
            if found:
                item.sidecar = folder_jsons[found]
                break
        kinds = {_kind(c.folder) for c in kept}
        item.archived = "archive" in kinds
        item.locked = "locked" in kinds
        if not item.locked:
            item.albums = sorted({c.folder for c in kept if _kind(c.folder) == "album"})
        items.append(item)
    items.sort(key=lambda i: (i.entry.zip, i.entry.offset))
    return items, album_meta


def album_names(folders: Iterable[str], titles: Dict[str, str]) -> Dict[str, str]:
    """Album folder → its name in Photos: Google's title, or the folder's name when two albums would
    share a title."""
    out: Dict[str, str] = {}
    used = set()
    for folder in sorted(folders):
        title = (titles.get(folder) or "").strip() or folder.strip()
        if title.casefold() in used:
            title = folder.strip()
        used.add(title.casefold())
        out[folder] = title[:100]
    return out


# ── TeleStore ────────────────────────────────────────────────────────────────
class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(f"HTTP {status}: {message}")
        self.status = status


class Api:
    """The server's API, signed in with the import's token."""

    def __init__(self, base: str, token: str):
        import requests

        self.base = base.rstrip("/")
        self.local = threading.local()
        self.token = token
        self._requests = requests

    @property
    def http(self):
        s = getattr(self.local, "s", None)
        if s is None:
            s = self.local.s = self._requests.Session()
            s.headers["X-Auth-Token"] = self.token
        return s

    BUSY_FOR = 6 * 3600  # how long to wait for a busy server before giving up on one file

    def call(self, method: str, path: str, tries: int = 6, **kw):
        attempt, busy_since = 0, None
        while True:
            try:
                r = self.http.request(method, self.base + path, timeout=600, **kw)
            except self._requests.RequestException as e:
                attempt += 1
                if attempt >= tries:
                    raise
                log.warning(f"{method} {path}: {e}; trying again")
                time.sleep(min(60, 3 * 2 ** attempt))
                continue
            if r.status_code == 429:
                # The server's disk is full of uploads still going to Telegram (big videos take a
                # while): wait for room, however many times it says so, up to BUSY_FOR
                busy_since = busy_since or time.monotonic()
                if time.monotonic() - busy_since > self.BUSY_FOR:
                    raise ApiError(429, "the server stayed busy")
                time.sleep(float(r.headers.get("Retry-After") or 10))
                continue
            if r.status_code >= 500 and attempt < tries - 1:
                attempt += 1
                log.warning(f"{method} {path}: HTTP {r.status_code}; trying again")
                time.sleep(min(60, 3 * 2 ** attempt))
                continue
            if r.status_code >= 400:
                try:
                    detail = r.json().get("detail")
                except ValueError:
                    detail = r.text[:200]
                raise ApiError(r.status_code, str(detail))
            return r.json() if r.content else {}

    def init(self, name, size, taken_at=None, device_folder=None) -> dict:
        body = {"filename": name, "filesize": size, "path": LIBRARY}
        if taken_at:
            body["taken_at"] = taken_at
        if device_folder:
            body["device_folder"] = device_folder
        return self.call("POST", "/files/upload/init", json=body)

    def put(self, upload_id, index, data: bytes):
        self.call("PUT", f"/files/upload/chunk/{upload_id}/{index}", data=data)

    def complete(self, upload_id):
        self.call("POST", "/files/upload/complete", data={"upload_id": upload_id})

    def status(self, upload_id) -> dict:
        return self.call("GET", f"/files/upload/status/{upload_id}")

    def abort(self, upload_id):
        try:
            self.call("POST", "/files/upload/abort", tries=1, json={"upload_id": upload_id})
        except Exception:
            pass

    def exists(self, pairs: List[Tuple[str, int]]) -> List[bool]:
        out = []
        for i in range(0, len(pairs), 500):
            batch = pairs[i:i + 500]
            res = self.call("POST", "/photos/library/exists", json={"items": [{"name": n, "size": s} for n, s in batch]})
            out += res.get("exists") or [False] * len(batch)
        return out

    def find(self, name: str, size: int) -> Optional[str]:
        res = self.call("GET", "/files", params={"q": name, "page": 1, "page_size": 100})
        for f in res.get("files") or []:
            if f.get("file_name") == name and f.get("file_path") == LIBRARY and int(f.get("file_size") or 0) == size:
                return str(f["id"])
        return None

    def photo_meta(self, file_id, fields: dict):
        self.call("POST", f"/files/{file_id}/photo-meta", json=fields)

    def albums(self) -> Dict[str, str]:
        return {a["name"].casefold(): a["id"] for a in self.call("GET", "/photos/albums").get("albums") or []}

    def create_album(self, name) -> str:
        return self.call("POST", "/photos/albums", json={"name": name})["id"]

    def add_to_album(self, album_id, file_ids):
        self.call("POST", f"/photos/albums/{album_id}/add", json={"file_ids": file_ids})

    def lock(self, file_ids):
        self.call("POST", "/photos/locked/move", json={"file_ids": file_ids, "locked": True})


# ── Remembering what's done ──────────────────────────────────────────────────
# An item's status: pending → uploading → saved → (its JSON not read yet: needs_json) → done; or failed.
class State:
    def __init__(self, path: str):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.lock = threading.RLock()
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS items (
                key TEXT PRIMARY KEY, zip TEXT, path TEXT, offset INTEGER, csize INTEGER, size INTEGER,
                crc INTEGER, method INTEGER, name TEXT, details TEXT, albums TEXT, locked INTEGER,
                sc_zip TEXT, sc_path TEXT, sc_offset INTEGER, sc_csize INTEGER, sc_crc INTEGER, sc_method INTEGER,
                existing INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', file_id TEXT, error TEXT, updated REAL);
            CREATE TABLE IF NOT EXISTS sidecars (path TEXT PRIMARY KEY, data TEXT);
            CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
        """)

    def get(self, k, default=None):
        with self.lock:
            row = self.db.execute("SELECT v FROM kv WHERE k=?", (k,)).fetchone()
        return json.loads(row[0]) if row else default

    def put(self, k, v):
        with self.lock, self.db:
            self.db.execute("INSERT OR REPLACE INTO kv VALUES (?, ?)", (k, json.dumps(v)))

    def save_plan(self, rows: List[tuple]):
        with self.lock, self.db:
            self.db.executemany("""INSERT INTO items (key, zip, path, offset, csize, size, crc, method, name, details, albums, locked,
                                   sc_zip, sc_path, sc_offset, sc_csize, sc_crc, sc_method) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                                   ON CONFLICT(key) DO UPDATE SET zip=excluded.zip, path=excluded.path, offset=excluded.offset,
                                   csize=excluded.csize, method=excluded.method, name=excluded.name, details=excluded.details,
                                   albums=excluded.albums, locked=excluded.locked, sc_zip=excluded.sc_zip, sc_path=excluded.sc_path,
                                   sc_offset=excluded.sc_offset, sc_csize=excluded.sc_csize, sc_crc=excluded.sc_crc,
                                   sc_method=excluded.sc_method""", rows)

    def items(self, where: str = "1", args: tuple = ()) -> List[dict]:
        with self.lock:
            cur = self.db.execute(f"SELECT * FROM items WHERE {where} ORDER BY zip, offset", args)
            cols = [c[0] for c in cur.description]
            return [dict(zip(cols, r)) for r in cur.fetchall()]

    def item(self, key) -> dict:
        return self.items("key = ?", (key,))[0]

    def mark(self, key, status, file_id=None, error=None, existing=None):
        with self.lock, self.db:
            self.db.execute("UPDATE items SET status=?, file_id=COALESCE(?, file_id), error=?, existing=COALESCE(?, existing), "
                            "updated=? WHERE key=?", (status, file_id, error, existing, time.time(), key))

    def sidecar(self, path) -> Optional[dict]:
        with self.lock:
            row = self.db.execute("SELECT data FROM sidecars WHERE path=?", (path,)).fetchone()
        return json.loads(row[0]) if row else None

    def save_sidecar(self, path, data: dict):
        with self.lock, self.db:
            self.db.execute("INSERT OR REPLACE INTO sidecars VALUES (?, ?)", (path, json.dumps(data)))

    def counts(self) -> Dict[str, int]:
        with self.lock:
            return dict(self.db.execute("SELECT status, COUNT(*) FROM items GROUP BY status").fetchall())


# ── Scan ─────────────────────────────────────────────────────────────────────
def scan(source, state: State, threads: int = 8) -> dict:
    """Reads the zips' tables of contents (a few reads each) and remembers what to import, and where
    each photo's JSON is. The JSONs themselves are read during the import, as the zips go by."""
    names = source.zips()
    log.info(f"{len(names)} zips; reading their tables of contents")
    with ThreadPoolExecutor(min(threads, max(1, len(names)))) as pool:
        entries = [e for toc in pool.map(lambda n: table_of_contents(source, n), names) for e in toc]
    items, album_meta = plan(entries)
    titles = {}
    by_zip: Dict[str, List[Entry]] = {}
    for e in album_meta.values():
        by_zip.setdefault(e.zip, []).append(e)
    for es in by_zip.values():
        for e, data in read_small(source, es).items():
            try:
                titles[e.folder] = json.loads(data.decode("utf-8")).get("title") or ""
            except ValueError:
                pass
    folders = {f for it in items for f in it.albums}
    names_by_folder = album_names(folders, titles)
    rows = []
    for it in items:
        e, sc = it.entry, it.sidecar
        d = {"archived": True} if it.archived else {}
        rows.append((it.key, e.zip, e.path, e.offset, e.csize, e.size, e.crc, e.method, it.name, json.dumps(d),
                     json.dumps(sorted({names_by_folder[f] for f in it.albums})), int(it.locked),
                     sc.zip if sc else None, sc.path if sc else None, sc.offset if sc else None,
                     sc.csize if sc else None, sc.crc if sc else None, sc.method if sc else None))
    state.save_plan(rows)
    summary = {
        "zips": len(names), "files_in_zips": sum(1 for e in entries if e.in_photos and not e.name.endswith(".json")),
        "to_import": len(items), "bytes": sum(it.entry.size for it in items),
        "without_json": sum(1 for it in items if it.sidecar is None),
        "archived": sum(1 for it in items if it.archived), "locked": sum(1 for it in items if it.locked),
        "albums": {names_by_folder[f]: sum(1 for it in items if f in it.albums) for f in sorted(folders)},
    }
    state.put("scan", summary)
    return summary


# ── Run ──────────────────────────────────────────────────────────────────────
class Importer:
    """Streams each zip once: photos are uploaded as they go by, and the JSONs read on the way. A
    photo whose JSON was read already gets its date and phone folder with the upload; one whose JSON
    is further on (often in another zip) gets them when that JSON goes by."""

    def __init__(self, source, state: State, api: Api, streams: int = 2, waiting: int = 6, poll: float = 2.0,
                 jsons_first: bool = True, json_streams: int = 6):
        self.source, self.state, self.api = source, state, api
        self.streams, self.poll, self.jsons_first, self.json_streams = streams, poll, jsons_first, json_streams
        self.slots = threading.BoundedSemaphore(waiting)  # uploads the server is still saving
        self.finishers = ThreadPoolExecutor(waiting)
        self.album_ids: Dict[str, str] = {}
        self.album_lock = threading.Lock()
        self.json_lock = threading.Lock()  # a JSON read while its photo is being saved is never missed
        self.sent = 0
        self.started = time.time()
        self.stop = threading.Event()

    def _album(self, name: str) -> str:
        key = name.casefold()
        with self.album_lock:
            if key not in self.album_ids:
                self.album_ids.update(self.api.albums())
            if key not in self.album_ids:
                try:
                    self.album_ids[key] = self.api.create_album(name)
                except ApiError as e:
                    if e.status != 409:
                        raise
                    self.album_ids.update(self.api.albums())
            return self.album_ids[key]

    def _details_from_json(self, row: dict, sc: Optional[dict]) -> dict:
        """What Google's JSON adds: the photo's date, place and phone folder only on photos imported
        from Google (a phone-backup photo keeps its own)."""
        d = details(sc)
        keep = ("favorite", "archived", "caption") if row["existing"] else \
            ("taken_at", "favorite", "archived", "caption", "latitude", "longitude", "device_folder")
        return {k: d[k] for k in keep if k in d}

    def _finish(self, row: dict, file_id: str, sent_with_upload: Optional[dict] = None):
        """On a saved photo: Archive (from its folder), albums, Locked folder; then Google's JSON when
        it has been read (else when it goes by)."""
        flags = json.loads(row["details"] or "{}")
        if flags.get("archived"):
            self.api.photo_meta(file_id, {"archived": True})
        if not row["locked"]:
            for name in json.loads(row["albums"] or "[]"):
                self.api.add_to_album(self._album(name), [file_id])
        else:
            self.api.lock([file_id])
        with self.json_lock:
            sc = self.state.sidecar(row["sc_path"]) if row["sc_path"] else None
            if sc is None and row["sc_path"]:
                self.state.mark(row["key"], "needs_json", file_id=file_id)
                return
        self._apply_json(row, file_id, sc, sent_with_upload or {})

    def _apply_json(self, row: dict, file_id: str, sc: Optional[dict], already: dict):
        fields = {k: v for k, v in self._details_from_json(row, sc).items() if already.get(k) != v}
        if fields:
            self.api.photo_meta(file_id, fields)
        self.state.mark(row["key"], "done", file_id=file_id)

    def _json_read(self, entry: Entry, data: bytes):
        """A JSON went by: remembered, and put on its photos that are saved already."""
        try:
            sc = json.loads(data.decode("utf-8"))
        except ValueError:
            sc = {}
        with self.json_lock:
            self.state.save_sidecar(entry.path, sc)
            waiting = self.state.items("sc_path = ? AND status = 'needs_json'", (entry.path,))
        for row in waiting:
            try:
                self._apply_json(row, row["file_id"], sc, {})
            except Exception as e:
                log.error(f"{row['name']}: {e}")

    def already_there(self, rows: List[dict]) -> List[dict]:
        """Photos the library has already (the phone's backup, or an earlier run): not uploaded again."""
        there = self.api.exists([(r["name"], r["size"]) for r in rows])
        left = []
        for row, yes in zip(rows, there):
            if not yes:
                left.append(row)
                continue
            file_id = self.api.find(row["name"], row["size"])
            if file_id:
                self.state.mark(row["key"], "saved", file_id=file_id, existing=1)
                self._finish(self.state.item(row["key"]), file_id)
            else:  # there, but out of reach (the Locked folder): leave it
                self.state.mark(row["key"], "done", error="already in the library")
        return left

    def _saved(self, row: dict, upload_id: str, sent: dict):
        try:
            deadline = time.time() + 6 * 3600
            while time.time() < deadline:
                st = self.api.status(upload_id)
                if st.get("status") == "completed":
                    file_id = str((st.get("file") or {}).get("id") or "")
                    self.state.mark(row["key"], "saved", file_id=file_id)
                    self._finish(row, file_id, sent)
                    return
                if st.get("status") == "error":
                    raise IOError(st.get("error") or "the server couldn't save it")
                time.sleep(self.poll)
            raise IOError("the server took too long to save it")
        except Exception as e:
            log.error(f"{row['name']}: {e}")
            self.state.mark(row["key"], "failed", error=str(e)[:500])
        finally:
            self.slots.release()

    def _upload(self, row: dict, data: Iterator[bytes]):
        sc = self.state.sidecar(row["sc_path"]) if row["sc_path"] else None
        sent = {k: v for k, v in self._details_from_json(row, sc).items() if k in ("taken_at", "device_folder")} if sc else {}
        self.slots.acquire()
        upload_id = None
        try:
            started = self.api.init(row["name"], row["size"], sent.get("taken_at"), sent.get("device_folder"))
            upload_id, size = started["upload_id"], int(started["chunk_size"])
            self.state.mark(row["key"], "uploading")
            buf, index = bytearray(), 0
            for block in data:
                buf += block
                while len(buf) >= size:
                    self.api.put(upload_id, index, bytes(buf[:size]))
                    del buf[:size]
                    index += 1
                    self.sent += size
            if buf or index == 0:
                self.api.put(upload_id, index, bytes(buf))
                self.sent += len(buf)
            self.api.complete(upload_id)
        except BaseException:
            if upload_id:
                self.api.abort(upload_id)
            # Not sent whole (the zip's read broke, or a stop): to be read again from its start
            self.state.mark(row["key"], "pending")
            self.slots.release()
            raise
        self.finishers.submit(self._saved, row, upload_id, sent)

    def _work(self, zip_name: str, jsons_only: bool = False) -> List[tuple]:
        """What to read in the zip, in order: ("photo", row) to upload, ("json", entry) to read."""
        work = [] if jsons_only else [("photo", r) for r in self.state.items("zip = ? AND status = 'pending'", (zip_name,))]
        with self.state.lock:
            rows = self.state.db.execute(
                "SELECT DISTINCT sc_path, sc_offset, sc_csize, sc_crc, sc_method FROM items "
                "WHERE sc_zip = ? AND status != 'done' AND sc_path NOT IN (SELECT path FROM sidecars)", (zip_name,)).fetchall()
        # (a JSON two photos share, as a motion photo's .MP and .MP.jpg do, is read once)
        work += [("json", Entry(zip_name, p, o, c, 0, crc, m)) for p, o, c, crc, m in rows]
        return sorted(work, key=lambda w: w[1]["offset"] if w[0] == "photo" else w[1].offset)

    def _zip(self, zip_name: str, jsons_only: bool = False):
        tries = 0
        while not self.stop.is_set():
            work = self._work(zip_name, jsons_only)
            if not work:
                return
            start = lambda w: w[1]["offset"] if w[0] == "photo" else w[1].offset  # noqa: E731
            length = lambda w: w[1]["csize"] if w[0] == "photo" else w[1].csize  # noqa: E731
            stretch_work = [work[0]]
            for w in work[1:]:
                if start(w) - (start(stretch_work[-1]) + length(stretch_work[-1])) > STREAM_GAP:
                    break
                stretch_work.append(w)
            end = min(self.source.size(zip_name), start(stretch_work[-1]) + length(stretch_work[-1]) + 64 * 1024)
            stretch = Stretch(self.source, zip_name, start(stretch_work[0]), end)
            try:
                for kind, what in stretch_work:
                    if self.stop.is_set():
                        return
                    if kind == "json":
                        try:
                            self._json_read(what, b"".join(stretch.entry(what)))
                        except Damaged as e:
                            log.warning(str(e))
                            self.state.save_sidecar(what.path, {})
                        continue
                    row = what
                    entry = Entry(row["zip"], row["path"], row["offset"], row["csize"], row["size"], row["crc"], row["method"])
                    data = stretch.entry(entry)
                    try:
                        self._upload(row, data)
                    except (ApiError, Damaged) as e:  # this file only: the rest go on
                        log.error(f"{row['name']}: {e}")
                        self.state.mark(row["key"], "failed", error=str(e)[:500])
                    finally:
                        for _ in data:  # to the entry's end, so the next one can be read
                            pass
                    tries = 0
            except (IOError, OSError) as e:  # the read broke: a new one from where it stopped
                tries += 1
                if tries > 5:
                    log.error(f"{zip_name}: giving up for now ({e}); run again to continue")
                    return
                log.warning(f"{zip_name}: {e}; reading again from where it stopped")
                time.sleep(10 * tries)
            finally:
                stretch.close()

    def _progress(self):
        while not self.stop.wait(60):
            c = self.state.counts()
            secs = max(1, time.time() - self.started)
            log.info(f"progress: {c.get('done', 0)} done, {c.get('needs_json', 0)} waiting for their JSON, "
                     f"{c.get('failed', 0)} failed, {c.get('pending', 0)} to go · "
                     f"{self.sent / 1e9:.1f} GB sent, {self.sent / secs / 1e6:.1f} MB/s")

    def run(self) -> Dict[str, int]:
        # Uploads cut short by a stop are uploaded again (the library check below finds those that made it)
        for row in self.state.items("status IN ('uploading', 'saved', 'failed')"):
            if row["status"] == "saved" and row["file_id"]:
                try:
                    self._finish(row, row["file_id"])
                    continue
                except Exception as e:
                    log.error(f"{row['name']}: {e}")
            self.state.mark(row["key"], "pending")
        todo = self.already_there(self.state.items("status = 'pending'"))
        log.info(f"{len(todo)} to upload ({sum(r['size'] for r in todo) / 1e9:.1f} GB)")
        threading.Thread(target=self._progress, daemon=True).start()
        zips = sorted({r["zip"] for r in self.state.items("status != 'done'")} |
                      {r["sc_zip"] for r in self.state.items("status != 'done'") if r["sc_zip"]})
        try:
            # First the JSONs (a fraction of the zips), so every photo comes with its date: none sit in
            # Today for hours waiting for theirs. Many short reads: more side by side (opening each is slow)
            if self.jsons_first:
                log.info("reading Google's JSONs first")
                with ThreadPoolExecutor(self.json_streams) as pool:
                    for f in [pool.submit(self._zip, z, True) for z in zips]:
                        f.result()
                log.info("JSONs read; now the photos")
            with ThreadPoolExecutor(self.streams) as pool:
                for f in [pool.submit(self._zip, z) for z in zips]:
                    f.result()
        except KeyboardInterrupt:
            self.stop.set()
            raise
        finally:
            self.finishers.shutdown(wait=True)
            self.stop.set()
        # A JSON that couldn't be found or read: the photo stays as it came
        for row in self.state.items("status = 'needs_json'"):
            if row["sc_path"] and self.state.sidecar(row["sc_path"]) is not None:
                self._apply_json(row, row["file_id"], self.state.sidecar(row["sc_path"]), {})
        return self.state.counts()


# ── Sign-in for the import ───────────────────────────────────────────────────
MINT = """
import datetime, os, pymongo
from telestore.services.device_service import token_id, token_key
t, user, days = os.environ['TOKEN'], os.environ['IMPORT_USER'], int(os.environ['IMPORT_DAYS'])
db = pymongo.MongoClient(os.environ['DATABASE_URL'])[os.getenv('MONGO_DB_NAME', 'MyApp')]
if not db.Users.find_one({'username': user}):
    raise SystemExit('No such user: ' + user)
now = datetime.datetime.now()
db.AuthTokens.update_one({'auth_token': token_key(t)}, {'$set': {
    'username': user, 'auth_token': token_key(t), 'auth_method': 'takeout-import', 'created_at': now,
    'expires_at': now + datetime.timedelta(days=days), 'device': 'takeout-import',
    'device_name': 'Google Photos import', 'token_id': token_id(t)}}, upsert=True)
"""


def mint_token(container: str, user: str, days: int, path: str):
    token = secrets.token_urlsafe(32)
    env = {**os.environ, "TOKEN": token, "IMPORT_USER": user, "IMPORT_DAYS": str(days)}
    subprocess.run(["docker", "exec", "-e", "TOKEN", "-e", "IMPORT_USER", "-e", "IMPORT_DAYS", container, "python", "-c", MINT],
                   env=env, check=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token)


def main(argv: Optional[List[str]] = None, make_source: Optional[Callable] = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("command", choices=["mint-token", "scan", "run", "status"])
    p.add_argument("--remote", default="gdrive:Takeout", help="rclone path of the folder with the zips")
    p.add_argument("--local", help="a folder with the zips on this machine (instead of --remote)")
    p.add_argument("--state", default=os.path.expanduser("~/takeout-import"), help="where progress is kept")
    p.add_argument("--server", default="http://127.0.0.1:9000")
    p.add_argument("--streams", type=int, default=2, help="zips read side by side")
    p.add_argument("--user", default="admin", help="mint-token: whose Photos to import into")
    p.add_argument("--days", type=int, default=14, help="mint-token: how long the sign-in lasts")
    p.add_argument("--container", default="telegramfileserver-app-1")
    p.add_argument("--rescan", action="store_true", help="run: read the zips again first")
    a = p.parse_args(argv)
    os.makedirs(a.state, exist_ok=True)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=[logging.StreamHandler(), logging.FileHandler(os.path.join(a.state, "import.log"))])
    token_path = os.path.join(a.state, "token")
    if a.command == "mint-token":
        mint_token(a.container, a.user, a.days, token_path)
        log.info(f"Signed in for the import as {a.user} (Settings › Devices: \"Google Photos import\"), {a.days} days")
        return 0
    state = State(os.path.join(a.state, "state.db"))
    if a.command == "status":
        print(json.dumps({"scan": state.get("scan"), "items": state.counts()}, indent=2))
        for row in state.items("status = 'failed'")[:20]:
            print(f"failed: {row['path']}: {row['error']}")
        return 0
    source = make_source() if make_source else (LocalSource(a.local) if a.local else RcloneSource(a.remote))
    try:
        if a.command == "scan" or a.rescan or not state.get("scan"):
            summary = scan(source, state)
            print(json.dumps(summary, indent=2))
            if a.command == "scan":
                return 0
        if not os.path.exists(token_path):
            log.error("No sign-in yet: run mint-token first")
            return 2
        with open(token_path) as f:
            api = Api(a.server, f.read().strip())
        counts = Importer(source, state, api, streams=a.streams).run()
        log.info(f"finished: {counts}")
        return 0 if not counts.get("failed") else 1
    finally:
        source.close()


if __name__ == "__main__":
    sys.exit(main())
