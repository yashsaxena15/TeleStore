# telestore/services/photo_library.py
"""Photos' library and albums, kept the way Google Photos keeps them.

Every photo and video is in one library folder, /Home/TeleStore Photos. An album is only a list of
photos: the same photo can be in many albums, and taking it out of an album leaves it in the library
(deleting it from the library takes it out of every album). The phone folder a backed-up photo came
from ("Camera", "WhatsApp Images") is kept on it as ``device_folder``, and Photos shows those folders
as albums of their own, which fill themselves.

Before, Photos showed /Home/Phone Backup and its folders were its albums: a photo could be in one
album only, and "Add to album" moved it. migrate() moves that folder's photos into the library once:
those in a phone folder keep its name as their device_folder; those in a folder made as an album
become that album; the old folders go.

An Android app that isn't updated yet still backs up into /Home/Phone Backup/<folder> and lists
that folder to see what's there already. library_target() sends such uploads into the library with
the folder kept as device_folder, and old_listing() lists the library's photos from that phone
folder in its place, so the old app neither makes the old folders again nor uploads everything again.
"""

import re
from datetime import datetime, timezone
from typing import Iterable, List, Optional, Tuple

from bson import ObjectId

LIBRARY_PARENT, LIBRARY_NAME = "/Home", "TeleStore Photos"
LIBRARY = f"{LIBRARY_PARENT}/{LIBRARY_NAME}"
OLD_BACKUP = "/Home/Phone Backup"
UPLOADS = "uploads"  # where the website and the app put photos uploaded by hand (not a phone folder)
MIGRATION = "photo_library"
MAX_NAME = 100
MAX_ALBUM_ITEMS = 50000
MAX_BATCH = 2000

# Folders a phone keeps photos in (lower case): in the old /Home/Phone Backup these were the backup's,
# any other folder there was made as an album
DEVICE_FOLDERS = {
    "camera", "dcim", "100andro", "screenshots", "screen recordings", "screenrecorder", "screen recorder",
    "whatsapp images", "whatsapp video", "whatsapp animated gifs", "whatsapp business images",
    "whatsapp business video", "telegram", "telegram images", "telegram video", "instagram", "snapchat",
    "facebook", "messenger", "twitter", "download", "downloads", "pictures", "movies", "video", "videos",
    "bluetooth", "snapseed", "picsart", "capcut", "inshot", "edited", "restored", "raw", "portrait",
    "photos", "photo", "images", "image", "google photos", "cameraroll", "camera roll", "share", "shareit",
}


class AlbumError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _norm(path: str) -> str:
    return "/" + (path or "").strip().strip("/")


def old_backup_folder(path: Optional[str]) -> Optional[str]:
    """For a path in the old /Home/Phone Backup: the folder in it ("" for itself); else None."""
    if path is None:
        return None
    p = _norm(path)
    low, old = p.lower(), OLD_BACKUP.lower()
    if low == old:
        return ""
    if low.startswith(old + "/"):
        return p[len(OLD_BACKUP) + 1:].split("/")[0]
    return None


def device_folder_name(value: Optional[str]) -> Optional[str]:
    """A phone folder's name as kept on a photo (None when missing or unusable)."""
    name = (value or "").strip()
    if not name or "/" in name or "\\" in name or "\x00" in name:
        return None
    return name[:MAX_NAME]


def library_target(path: Optional[str]) -> Tuple[str, Optional[str]]:
    """Where an upload to [path] goes, and its phone folder: the old phone backup's folders mean the
    library (that folder's name kept, but for Uploads); anything else stays as it is."""
    folder = old_backup_folder(path)
    if folder is None:
        return path, None
    if folder.lower() == UPLOADS:
        return LIBRARY, None
    return LIBRARY, device_folder_name(folder)


def old_listing(path: Optional[str]) -> Optional[dict]:
    """A listing of the old /Home/Phone Backup (or a folder in it), as the library: {path,
    device_folder}; None for any other path."""
    folder = old_backup_folder(path)
    if folder is None:
        return None
    if not folder:
        return {"path": LIBRARY, "device_folder": None}
    return {"path": LIBRARY, "device_folder": device_folder_name(folder) if folder.lower() != UPLOADS else ""}


def old_under(under: Optional[str]) -> Optional[str]:
    """The timeline of an app not updated yet asks for under=/Home/Phone Backup: the library now."""
    return LIBRARY if old_backup_folder(under) is not None else under


def _album_name(name: Optional[str]) -> str:
    name = re.sub(r"\s+", " ", (name or "").strip())
    if not name:
        raise AlbumError("Give the album a name.")
    if len(name) > MAX_NAME:
        raise AlbumError(f"Album names can be at most {MAX_NAME} characters.")
    return name


def _ids(values: Iterable[str]) -> List[str]:
    out, seen = [], set()
    for v in values or []:
        v = str(v)
        if ObjectId.is_valid(v) and v not in seen:
            seen.add(v)
            out.append(v)
    if len(out) > MAX_BATCH:
        raise AlbumError(f"At most {MAX_BATCH} at a time.")
    return out


class Albums:
    """One person's albums. [coll]: the albums ({owner_id, name, file_ids, created_at, updated_at});
    [files]: the Files collection; [owner]: who new albums belong to; [owner_ids]: every id their
    files may carry (username and Telegram id)."""

    def __init__(self, coll, files, owner: str, owner_ids: Iterable[str]):
        self.coll, self.files, self.owner = coll, files, owner
        self.owner_ids = [i for i in set(owner_ids or []) | {owner} if i]

    def _mine(self, album_id: str) -> dict:
        doc = self.coll.find_one({"_id": ObjectId(album_id), "owner_id": {"$in": self.owner_ids}}) \
            if ObjectId.is_valid(str(album_id)) else None
        if not doc:
            raise AlbumError("That album isn't there any more.", 404)
        return doc

    def _own_files(self, ids: List[str]) -> List[str]:
        """The ids of [ids] that are this person's photos or videos (in their order)."""
        if not ids:
            return []
        found = {str(d["_id"]) for d in self.files.find(
            {"_id": {"$in": [ObjectId(i) for i in ids]}, "owner_id": {"$in": self.owner_ids},
             "file_type": {"$ne": "folder"}}, {"_id": 1})}
        return [i for i in ids if i in found]

    def file_ids(self, album_id: str) -> List[str]:
        return list(self._mine(album_id).get("file_ids") or [])

    def list(self) -> List[dict]:
        docs = self.coll.find({"owner_id": {"$in": self.owner_ids}})
        return sorted(({"id": str(d["_id"]), "name": d.get("name") or "", "file_ids": d.get("file_ids") or [],
                        "updated_at": d.get("updated_at") or d.get("created_at")} for d in docs),
                      key=lambda a: a["name"].casefold())

    def create(self, name: str, file_ids: Iterable[str] = ()) -> dict:
        name = _album_name(name)
        if self.coll.find_one({"owner_id": {"$in": self.owner_ids},
                               "name": {"$regex": f"^{re.escape(name)}$", "$options": "i"}}):
            raise AlbumError(f"There's an album called {name} already.", 409)
        ids = self._own_files(_ids(file_ids))
        now = _now()
        res = self.coll.insert_one({"owner_id": self.owner, "name": name, "file_ids": ids,
                                    "created_at": now, "updated_at": now})
        return {"id": str(res.inserted_id), "name": name, "count": len(ids)}

    def rename(self, album_id: str, name: str) -> dict:
        doc = self._mine(album_id)
        name = _album_name(name)
        clash = self.coll.find_one({"owner_id": {"$in": self.owner_ids}, "_id": {"$ne": doc["_id"]},
                                    "name": {"$regex": f"^{re.escape(name)}$", "$options": "i"}})
        if clash:
            raise AlbumError(f"There's an album called {name} already.", 409)
        self.coll.update_one({"_id": doc["_id"]}, {"$set": {"name": name, "updated_at": _now()}})
        return {"id": album_id, "name": name}

    def delete(self, album_id: str) -> None:
        """The album goes; its photos stay in the library."""
        doc = self._mine(album_id)
        self.coll.delete_one({"_id": doc["_id"]})

    def add(self, album_id: str, file_ids: Iterable[str]) -> int:
        """Adds photos to the album (ones in it already are left); returns how many were added."""
        doc = self._mine(album_id)
        have = set(doc.get("file_ids") or [])
        new = [i for i in self._own_files(_ids(file_ids)) if i not in have]
        if len(have) + len(new) > MAX_ALBUM_ITEMS:
            raise AlbumError(f"An album can hold at most {MAX_ALBUM_ITEMS} photos and videos.")
        if new:
            self.coll.update_one({"_id": doc["_id"]},
                                 {"$push": {"file_ids": {"$each": new}}, "$set": {"updated_at": _now()}})
        return len(new)

    def remove(self, album_id: str, file_ids: Iterable[str]) -> int:
        """Takes photos out of the album only (they stay in the library)."""
        doc = self._mine(album_id)
        ids = _ids(file_ids)
        gone = len(set(ids) & set(doc.get("file_ids") or []))
        if gone:
            self.coll.update_one({"_id": doc["_id"]},
                                 {"$pull": {"file_ids": {"$in": ids}}, "$set": {"updated_at": _now()}})
        return gone

    def add_by_name(self, name: str, file_ids: Iterable[str]) -> str:
        """Into the album called [name] (made if there's none); returns its id."""
        name = _album_name(name)
        doc = self.coll.find_one({"owner_id": {"$in": self.owner_ids},
                                  "name": {"$regex": f"^{re.escape(name)}$", "$options": "i"}})
        album_id = str(doc["_id"]) if doc else self.create(name)["id"]
        self.add(album_id, file_ids)
        return album_id


def existing(files, owner_ids: Iterable[str], items: List[dict]) -> List[bool]:
    """For the phone backup: which of [items] ({name, size}) are in the library already (by name and
    size, any phone folder; not those in Files' Trash)."""
    items = items[:MAX_BATCH]
    names = list({str(i.get("name") or "") for i in items if i.get("name")})
    have = set()
    if names:
        for d in files.find({"owner_id": {"$in": list(owner_ids)}, "file_path": LIBRARY,
                             "file_name": {"$in": names}, "trashed": {"$ne": True}},
                            {"file_name": 1, "file_size": 1}):
            try:
                have.add((d.get("file_name"), int(d.get("file_size") or 0)))
            except (TypeError, ValueError):
                pass
    out = []
    for i in items:
        try:
            out.append((str(i.get("name") or ""), int(i.get("size") or 0)) in have)
        except (TypeError, ValueError):
            out.append(False)
    return out


def migrate(files, albums, settings, make_folder) -> dict:
    """Once: the old /Home/Phone Backup's photos into the library (see the module's notes);
    [make_folder](owner) makes the library's folder for someone. Returns what it did ({moved, albums,
    folders_removed}), or {} when it was done before."""
    if MIGRATION in (settings.find_one({"_id": "migrations"}) or {}).get("done", []):
        return {}
    old = re.escape(OLD_BACKUP)
    in_old = {"$regex": f"^{old}(/|$)", "$options": "i"}
    moved, made_albums, owners = 0, 0, set()
    by_album = {}  # (owner, album name) -> file ids
    for doc in files.find({"$or": [{"file_path": in_old}, {"original_path": in_old}],
                           "file_type": {"$ne": "folder"}},
                          {"file_path": 1, "original_path": 1, "owner_id": 1, "trashed": 1, "device_folder": 1}):
        owner = doc.get("owner_id")
        owners.add(owner)
        where = doc.get("original_path") if doc.get("trashed") and old_backup_folder(doc.get("original_path")) \
            is not None else doc.get("file_path")
        folder = old_backup_folder(where) or ""
        change = {}
        if old_backup_folder(doc.get("file_path")) is not None:
            change["file_path"] = LIBRARY
        if old_backup_folder(doc.get("original_path")) is not None:
            change["original_path"] = LIBRARY
        low = folder.lower()
        if folder and low in DEVICE_FOLDERS and not doc.get("device_folder"):
            change["device_folder"] = folder
        elif folder and low != UPLOADS and low not in DEVICE_FOLDERS:
            by_album.setdefault((owner, folder), []).append(str(doc["_id"]))
        if change:
            files.update_one({"_id": doc["_id"]}, {"$set": change})
            moved += 1
    for (owner, name), ids in by_album.items():
        try:
            Albums(albums, files, owner, [owner]).add_by_name(name, ids)
            made_albums += 1
        except AlbumError:
            pass
    removed = files.delete_many({"file_type": "folder", "$or": [
        {"file_path": in_old}, {"file_path": OLD_BACKUP.rsplit("/", 1)[0], "file_name": OLD_BACKUP.rsplit("/", 1)[1]}]}
    ).deleted_count
    for owner in owners:
        if owner:
            make_folder(owner)  # (nothing happens if it's there)
    settings.update_one({"_id": "migrations"}, {"$addToSet": {"done": MIGRATION}}, upsert=True)
    return {"moved": moved, "albums": made_albums, "folders_removed": removed}
