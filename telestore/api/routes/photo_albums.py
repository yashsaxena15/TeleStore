# telestore/api/routes/photo_albums.py
"""Photos' albums and library (see services/photo_library.py): albums are lists of photos, made,
renamed and deleted here, with photos added and taken out (they stay in the library either way);
the phone folders the backup came from, shown as albums that fill themselves; and which photos the
phone's backup has sent already.

The photos of an album or a phone folder are listed like any other Photos view: GET /files with
path=all, kind=media and album=<id> or device_folder=<name>.
"""

from dataclasses import asdict
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from telestore.db import database
from telestore.security.credentials import User, require_auth
from telestore.services import photo_library
from telestore.services.photo_library import AlbumError, Albums

router = APIRouter(prefix="/photos", tags=["Photos albums"])


def albums_collection():
    from telestore.services.remote_transfer_manager.helpers import get_remote_db
    return get_remote_db()["PhotoAlbums"]


def _owner(user: User) -> str:
    return str(user.telegram_user_id) if user.telegram_user_id else user.username


def _owner_ids(user: User) -> list:
    return [i for i in {user.username, str(user.telegram_user_id) if user.telegram_user_id else None} if i]


def albums_for(user: User) -> Albums:
    return Albums(albums_collection(), database.Files, _owner(user), _owner_ids(user))


def _run(action):
    try:
        return action()
    except AlbumError as e:
        raise HTTPException(status_code=e.status, detail=str(e))


def _first(user: User, **kw) -> tuple:
    """(newest photo as the apps list them, how many there are) for an album or a phone folder."""
    items, total = database.Files.get_files_by_path(path="all", owner_id=_owner(user), page=1, page_size=1,
                                                    sort_by="taken", sort_order="desc", kind="media", **kw)
    cover = None
    if items:
        cover = asdict(items[0])
        cover["id"] = str(cover["id"])
    return cover, total


class NewAlbum(BaseModel):
    name: str = Field(max_length=200)
    file_ids: Optional[List[str]] = None


class Rename(BaseModel):
    name: str = Field(max_length=200)


class FileIds(BaseModel):
    file_ids: List[str]


class Item(BaseModel):
    name: str = Field(max_length=300)
    size: int


class Exists(BaseModel):
    items: List[Item]


@router.get("/albums")
async def list_albums(user: User = Depends(require_auth)):
    """Your albums, A to Z ({id, name, count, cover}), and the phone folders your photos were backed
    up from ({name, count, cover}); covers are the newest photo, listed as /files lists them."""
    albums = []
    for album in albums_for(user).list():
        cover, count = _first(user, album_ids=album["file_ids"])
        albums.append({"id": album["id"], "name": album["name"], "count": count, "cover": cover,
                       "updated_at": album["updated_at"]})
    return {"albums": albums, "folders": _device_folders(user), "library": photo_library.LIBRARY}


def _device_folders(user: User) -> list:
    owner_ids = _owner_ids(user)
    names = database.Files.distinct("device_folder", {"owner_id": {"$in": owner_ids}, "trashed": {"$ne": True},
                                                       "device_folder": {"$nin": [None, ""]}})
    out = []
    for name in sorted((n for n in names if isinstance(n, str)), key=str.casefold):
        cover, count = _first(user, device_folder=name)
        if count:
            out.append({"name": name, "count": count, "cover": cover})
    return out


@router.post("/albums")
async def create_album(body: NewAlbum, user: User = Depends(require_auth)):
    return _run(lambda: albums_for(user).create(body.name, body.file_ids or []))


@router.patch("/albums/{album_id}")
async def rename_album(album_id: str, body: Rename, user: User = Depends(require_auth)):
    return _run(lambda: albums_for(user).rename(album_id, body.name))


@router.delete("/albums/{album_id}")
async def delete_album(album_id: str, user: User = Depends(require_auth)):
    """The album goes; its photos stay in the library."""
    _run(lambda: albums_for(user).delete(album_id))
    return {"deleted": True}


@router.post("/albums/{album_id}/add")
async def add_to_album(album_id: str, body: FileIds, user: User = Depends(require_auth)):
    return {"added": _run(lambda: albums_for(user).add(album_id, body.file_ids))}


@router.post("/albums/{album_id}/remove")
async def remove_from_album(album_id: str, body: FileIds, user: User = Depends(require_auth)):
    """Out of the album only: the photos stay in the library."""
    return {"removed": _run(lambda: albums_for(user).remove(album_id, body.file_ids))}


@router.post("/library/exists")
async def library_exists(body: Exists, user: User = Depends(require_auth)):
    """For the phone's backup: which of these ({name, size}) are in the library already."""
    if len(body.items) > photo_library.MAX_BATCH:
        raise HTTPException(status_code=400, detail=f"At most {photo_library.MAX_BATCH} at a time.")
    return {"exists": photo_library.existing(database.Files, _owner_ids(user),
                                             [i.model_dump() for i in body.items])}
