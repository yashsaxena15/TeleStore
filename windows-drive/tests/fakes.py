"""An in-memory TeleStore server and Telegram channel, behaving like the real ones where the drive
depends on it (paths, Trash, Starred, /direct/prepare and /direct/complete's exact caption check)."""

import asyncio
import itertools
import math
import threading
from datetime import datetime, timezone

from telestore_drive.api import ApiError

CHAT = -100777


class FakeTelegram:
    def __init__(self):
        self.messages = {}  # message id -> (data, caption, file name)
        self.ids = itertools.count(1000)
        self.reads = 0  # read() calls (each is one trip to Telegram)
        self.read_bytes = 0
        self.fail_reads = False
        self.pieces = []  # (message, piece) asked for by streams
        self.piece_delay = 0.0
        self.fail_pieces = False
        self.in_flight = self.most_in_flight = 0
        self.sent = []
        self.client = object()

    async def ensure_chat(self, chat_id):
        assert chat_id == CHAT

    async def send(self, chat_id, make_reader, file_name, caption, thumb, progress, on_wait=None, resume=None):
        reader = make_reader()
        try:
            data = reader.read()
        finally:
            reader.close()
        await progress(len(data), len(data))
        mid = next(self.ids)
        self.messages[mid] = (data, caption, file_name)
        self.sent.append(file_name)
        return mid

    async def read(self, chat_id, message_id, start, end):
        if self.fail_reads:
            raise ConnectionError("no network")
        self.reads += 1
        data = self.messages[message_id][0][start:end + 1]
        self.read_bytes += len(data)
        return data

    async def piece(self, chat_id, message_id, index, urgent=False):
        """One 1 MB piece, as a stream asks for it (counted in pieces, not reads)."""
        if self.fail_reads or self.fail_pieces:
            raise ConnectionError("no network")
        self.in_flight += 1
        self.most_in_flight = max(self.most_in_flight, self.in_flight)
        try:
            await asyncio.sleep(self.piece_delay)
        finally:
            self.in_flight -= 1
        self.pieces.append((message_id, index))
        data = self.messages[message_id][0][index * 1024 * 1024:(index + 1) * 1024 * 1024]
        self.read_bytes += len(data)
        return data

    def put(self, data, caption="x"):
        mid = next(self.ids)
        self.messages[mid] = (data, caption, "f")
        return mid


def _now():
    return datetime.now(timezone.utc).isoformat()


class FakeServer:
    def __init__(self, telegram: FakeTelegram, part_size=3 * 1024 * 1024):
        self.tg = telegram
        self.part_size = part_size
        self.docs = {}
        self.ids = itertools.count(1)
        self.calls = []
        self.lock = threading.Lock()
        self.offline = False

    # ── Test helpers ──
    def add_folder(self, path, name):
        return self._doc(name, "folder", path, 0)

    def add_file(self, path, name, data, part_size=None):
        part_size = part_size or self.part_size
        parts = []
        for i in range(max(1, math.ceil(len(data) / part_size))):
            chunk = data[i * part_size:(i + 1) * part_size]
            parts.append({"chat_id": CHAT, "message_id": self.tg.put(chunk), "size": len(chunk), "start": i * part_size})
        doc = self._doc(name, "document", path, len(data))
        doc["parts"] = parts
        return doc

    def _doc(self, name, kind, path, size):
        doc = {"id": f"f{next(self.ids):04d}", "file_name": name, "file_type": kind, "file_path": path,
               "file_size": size, "modified_date": _now(), "starred": False, "trashed": False}
        self.docs[doc["id"]] = doc
        return doc

    def at(self, full):
        folder, name = full.rsplit("/", 1)
        found = [d for d in self.docs.values() if d["file_path"] == folder and d["file_name"] == name and not d["trashed"]]
        return found[0] if len(found) == 1 else (found or None)

    def content(self, doc):
        return b"".join(self.tg.messages[p["message_id"]][0] for p in doc["parts"])

    def _get(self, file_id):
        doc = self.docs.get(file_id)
        if not doc:
            raise ApiError("File not found", 404)
        return doc

    def _log(self, *call):
        if self.offline:
            raise ApiError("Couldn't reach TeleStore (ConnectionError).")
        self.calls.append(call)

    @staticmethod
    def _full(doc):
        return f"{doc['file_path'].rstrip('/')}/{doc['file_name']}"

    def _inside(self, folder_doc):
        prefix = self._full(folder_doc)
        return [d for d in self.docs.values() if d["file_path"] == prefix or d["file_path"].startswith(prefix + "/")]

    # ── The API the drive uses ──
    def list_all(self, path):
        self._log("list", path)
        if path == "starred":
            return [dict(d) for d in self.docs.values() if d["starred"] and not d["trashed"]]
        if path == "trash":
            return [dict(d) for d in self.docs.values() if d["trashed"]]
        return [dict(d) for d in self.docs.values() if d["file_path"] == path and not d["trashed"]]

    def create_folder(self, name, parent):
        self._log("mkdir", parent, name)
        return {"folder": self.add_folder(parent, name)}

    def rename(self, file_id, new_name):
        self._log("rename", file_id, new_name)
        doc = self._get(file_id)
        if doc["file_type"] == "folder":
            old, new = self._full(doc), f"{doc['file_path'].rstrip('/')}/{new_name}"
            for d in self._inside(doc):
                d["file_path"] = new + d["file_path"][len(old):]
        doc["file_name"] = new_name
        return {}

    def move(self, file_id, target_path):
        self._log("move", file_id, target_path)
        doc = self._get(file_id)
        if doc["file_type"] == "folder":
            old, new = self._full(doc), f"{target_path.rstrip('/')}/{doc['file_name']}"
            for d in self._inside(doc):
                d["file_path"] = new + d["file_path"][len(old):]
        doc["file_path"] = target_path
        return {}

    def star(self, file_id, starred):
        self._log("star", file_id, starred)
        self._get(file_id)["starred"] = starred
        return {}

    def trash(self, file_id):
        self._log("trash", file_id)
        self._get(file_id)["trashed"] = True
        return {}

    def restore(self, file_id):
        self._log("restore", file_id)
        self._get(file_id)["trashed"] = False
        return {}

    def delete_forever(self, file_id):
        self._log("delete", file_id)
        doc = self._get(file_id)
        for d in ([doc] + (self._inside(doc) if doc["file_type"] == "folder" else [])):
            self.docs.pop(d["id"], None)
        return {}

    def storage(self):
        return {"total_bytes": sum(d["file_size"] for d in self.docs.values()), "quota_bytes": 0}

    def locate(self, file_id):
        doc = self._get(file_id)
        return {"id": file_id, "size": doc["file_size"], "parts": doc["parts"]}

    def _plan(self, name, size):
        total = max(1, math.ceil(size / self.part_size))
        if total == 1:
            return [{"part_index": 1, "start": 0, "length": size, "file_name": name, "caption": f"Uploaded file: {name}"}]
        return [{"part_index": i, "start": (i - 1) * self.part_size, "length": min(self.part_size, size - (i - 1) * self.part_size),
                 "file_name": f"{name}.part{i}", "caption": f"{name} (Part {i})"} for i in range(1, total + 1)]

    def prepare(self, path, filename, filesize):
        self._log("prepare", path, filename, filesize)
        if filesize <= 0:
            raise ApiError("Empty files can't be uploaded", 400)
        return {"chat_id": CHAT, "path": path, "parts": self._plan(filename, filesize)}

    def complete(self, path, filename, filesize, parts):
        self._log("complete", path, filename, filesize)
        plan = self._plan(filename, filesize)
        got = dict(parts)
        out = []
        for p in plan:
            data, caption, _ = self.tg.messages[got[p["part_index"]]]
            if caption.strip() != p["caption"]:
                raise ApiError(f"Part {p['part_index']} isn't this file's upload.", 400)
            if len(data) != p["length"]:
                raise ApiError(f"Part {p['part_index']} has the wrong size.", 400)
            out.append({"chat_id": CHAT, "message_id": got[p["part_index"]], "size": p["length"], "start": p["start"]})
        doc = self._doc(filename, "document", path, filesize)
        doc["parts"] = out
        return {"file": {"id": doc["id"], "file_name": filename, "file_path": path, "file_size": filesize}}
