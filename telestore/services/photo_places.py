# telestore/services/photo_places.py
"""Photos' Places map: where each photo and video in the library was taken.

A place is the owner's own (set in Photos, or brought in from Google Takeout), else the photo's own
GPS (EXIF, kept on the file as photo_info when read) or the video's own (its "location" tag). The
map shows the timeline's photos: the library's, not archived, not in Photos' Trash or the Locked
folder.

Photos whose place hasn't been read yet are read in the background, one at a time across the
server, when the map is opened: the start of a photo (its EXIF), or what ffprobe needs of a video.
One that has no place, or can't be read, is marked so it isn't read again.
"""

import asyncio
import json
import re
import subprocess
from typing import Callable, Iterable, List, Optional, Tuple

from bson import ObjectId
from d4rk.Logs import setup_logger

from telestore.db import database
from telestore.db.repositories.files import KIND_FILTERS
from telestore.services.photo_library import LIBRARY

logger = setup_logger("photo_places")

# The whole file is read for a photo that keeps its EXIF further in (HEIC often does) only up to this
FULL_READ_LIMIT = 25 * 1024 * 1024
PAUSE_S = 0.3  # between reads, so the map's reading never crowds out anything else
CHECKED = "place_checked"  # set on a file read with no place found (or that couldn't be read)
VIDEO_PLACE = "video_place"  # a video's own place, as read ({"latitude", "longitude"})

_VIDEO_NAME = re.compile(KIND_FILTERS["video"][1], re.IGNORECASE)
_PHOTO_NAME = re.compile(KIND_FILTERS["photo"][1], re.IGNORECASE)
_LOCATION = re.compile(r"([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)")

_busy = False


class SourceUnavailable(Exception):
    """The file couldn't be fetched at all (not that it had no place): stop, and try again later."""


def library_query(owner_ids: Iterable[str]) -> dict:
    """The timeline's photos and videos (see Files.get_files_by_path, path=all kind=media)."""
    return {
        "owner_id": {"$in": list(owner_ids)},
        "file_path": {"$regex": f"^{re.escape(LIBRARY)}(/|$)"},
        "file_type": {"$ne": "folder"},
        "trashed": {"$ne": True},
        "is_vault": {"$ne": True},
        "archived": {"$ne": True},
        "photo_trashed": {"$ne": True},
        "photo_removed": {"$ne": True},
        "$or": [
            {"file_type": {"$in": ["photo", "video"]}},
            {"file_name": {"$regex": KIND_FILTERS["photo"][1], "$options": "i"}},
            {"file_name": {"$regex": KIND_FILTERS["video"][1], "$options": "i"}},
        ],
    }


def is_video(doc: dict) -> bool:
    return doc.get("file_type") == "video" or bool(_VIDEO_NAME.search(doc.get("file_name") or ""))


def _valid(lat, lon) -> bool:
    try:
        lat, lon = float(lat), float(lon)
    except (TypeError, ValueError):
        return False
    return -90 <= lat <= 90 and -180 <= lon <= 180 and not (lat == 0 and lon == 0)


def place_of(doc: dict) -> Optional[Tuple[float, float]]:
    """(latitude, longitude): the owner's, else the file's own; None when it has none (yet)."""
    if _valid(doc.get("latitude"), doc.get("longitude")):
        return float(doc["latitude"]), float(doc["longitude"])
    for own in (doc.get("photo_info") or {}, doc.get(VIDEO_PLACE) or {}):
        if _valid(own.get("latitude"), own.get("longitude")):
            return float(own["latitude"]), float(own["longitude"])
    return None


def needs_reading(doc: dict) -> bool:
    """No place yet, and its own hasn't been read (photo_info read once has the answer either way)."""
    if place_of(doc) or doc.get(CHECKED):
        return False
    if is_video(doc):
        return True
    return "photo_info" not in doc and bool(doc.get("file_type") == "photo" or _PHOTO_NAME.search(doc.get("file_name") or ""))


_FIELDS = ("file_name", "file_type", "file_size", "file_path", "file_unique_id", "thumbnail", "owner_id",
           "modified_date", "taken_at", "duration", "photo_favorite", "caption", "place", "device_folder")


def places(owner_ids: Iterable[str]) -> Tuple[List[dict], int]:
    """(the photos with a place, newest first; how many are still to be read)."""
    docs = database.Files.find(library_query(owner_ids))
    out, unread = [], 0
    for doc in docs:
        where = place_of(doc)
        if where is None:
            unread += needs_reading(doc)
            continue
        item = {k: doc.get(k) for k in _FIELDS}
        item["id"] = str(doc["_id"])
        item["latitude"], item["longitude"] = round(where[0], 6), round(where[1], 6)
        out.append(item)
    out.sort(key=lambda d: d.get("taken_at") or d.get("modified_date") or "", reverse=True)
    return out, unread


def video_place(url: str, timeout: int = 45) -> Optional[Tuple[float, float]]:
    """A video's own place: the "location" tag phones write ("+23.0225+072.5714/"), read by ffprobe."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format_tags", "-of", "json", url],
            capture_output=True, text=True, timeout=timeout,
        )
    except (subprocess.SubprocessError, OSError):
        raise SourceUnavailable("ffprobe didn't answer")
    if out.returncode != 0 and not out.stdout.strip():
        raise SourceUnavailable((out.stderr or "ffprobe failed").strip()[:200])
    try:
        tags = (json.loads(out.stdout or "{}").get("format") or {}).get("tags") or {}
    except json.JSONDecodeError:
        return None
    for key, value in tags.items():
        if key.lower() in ("location", "com.apple.quicktime.location.iso6709", "location-eng"):
            m = _LOCATION.match(str(value).strip())
            if m and _valid(m.group(1), m.group(2)):
                return round(float(m.group(1)), 6), round(float(m.group(2)), 6)
    return None


def _read_one(doc: dict, url: str) -> None:
    """Reads [doc]'s own place and keeps what was found on the file."""
    from telestore.services import photo_info_service
    files = database.Files
    if is_video(doc):
        where = video_place(url)
        if where:
            files.update_one({"_id": doc["_id"]}, {"$set": {VIDEO_PLACE: {"latitude": where[0], "longitude": where[1]}}})
        else:
            files.update_one({"_id": doc["_id"]}, {"$set": {CHECKED: True}})
        return
    try:
        info = photo_info_service.read(url, doc.get("file_size"), full_limit=FULL_READ_LIMIT)
    except photo_info_service.FetchError as e:
        raise SourceUnavailable(str(e))
    except Exception as e:  # not an image Pillow can read, or too large
        logger.info(f"No place read from {doc.get('file_name')}: {e}")
        files.update_one({"_id": doc["_id"]}, {"$set": {CHECKED: True}})
        return
    # Kept like the details panel keeps it, so the panel doesn't read it again
    files.update_one({"_id": doc["_id"]}, {"$set": {"photo_info": info}})


def to_read(owner_ids: Iterable[str]) -> List[dict]:
    """The library's files whose own place is still to be read, newest first."""
    docs = [d for d in database.Files.find(library_query(owner_ids)) if needs_reading(d)]
    docs.sort(key=lambda d: d.get("taken_at") or d.get("modified_date") or "", reverse=True)
    return docs


def busy() -> bool:
    return _busy


async def fill(owner_ids: List[str], url_for: Callable[[dict], str], pause: float = PAUSE_S) -> int:
    """Reads the places still to be read (one run at a time across the server). Returns how many were read."""
    global _busy
    if _busy:
        return 0
    _busy = True
    done = 0
    try:
        for doc in await asyncio.to_thread(to_read, owner_ids):
            if not ObjectId.is_valid(str(doc.get("_id"))):
                continue
            try:
                await asyncio.to_thread(_read_one, doc, url_for(doc))
            except SourceUnavailable as e:
                logger.info(f"Reading places stopped at {doc.get('file_name')}: {e}")
                break
            done += 1
            if pause:
                await asyncio.sleep(pause)
    except Exception as e:
        logger.warning(f"Reading places stopped: {e}")
    finally:
        _busy = False
    if done:
        logger.info(f"Read the places of {done} photos and videos")
    return done
