# telestore/api/routes/files/protection.py
"""Protect from deletion, folder colours, and photo details (see the services of the same names)."""

from typing import Optional

from bson import ObjectId
from fastapi import Depends, HTTPException, Request
from pydantic import BaseModel

from telestore.api.routes.files.common import logger, router
from telestore.db import database
from telestore.security.attempt_limiter import TooManyAttempts, password_limiter, wait_message
from telestore.security.credentials import User, require_auth
from telestore.services import protection_service as protection


class UnlockRequest(BaseModel):
    password: Optional[str] = None
    code: Optional[str] = None
    # The item whose protection is being removed: the pass works for that alone, once
    file_id: str


class ProtectRequest(BaseModel):
    file_id: str
    protected: bool
    unlock_token: Optional[str] = None


class ColorRequest(BaseModel):
    file_id: str
    color: Optional[str] = None


def owner_ids(user: User) -> list:
    return [i for i in {user.username, str(user.telegram_user_id) if user.telegram_user_id else None} if i]


def _own(file_id: str, user: User) -> dict:
    if not ObjectId.is_valid(file_id):
        raise HTTPException(status_code=404, detail="File or folder not found")
    doc = database.Files.find_one({"_id": ObjectId(file_id), "owner_id": {"$in": owner_ids(user)}})
    if not doc:
        raise HTTPException(status_code=404, detail="File or folder not found")
    return doc


def locked(message: str) -> HTTPException:
    """423: the client asks for the password (or code) and tries again with the unlock token."""
    return HTTPException(status_code=423, detail=message)


@router.get("/protection")
def protection_method(user: User = Depends(require_auth)):
    """How this account confirms removing protection."""
    return protection.method(user.username)


@router.post("/protection/code")
async def send_protection_code(user: User = Depends(require_auth)):
    """Accounts without a password get a 6-digit code by email instead."""
    from telestore.services.email_service import create_and_send_vault_otp
    user_data = database.Users.getUser(user.username) or {}
    email = (user_data.get("email") or user.email or "").strip()
    if not email:
        raise HTTPException(status_code=400, detail="Your account has no email. Set a password in Settings › Account instead.")
    try:
        await create_and_send_vault_otp(email, user.username, purpose=protection.CODE_PURPOSE, label="TeleStore")
    except ValueError as e:  # asked too often
        raise HTTPException(status_code=429, detail=str(e))
    return {"message": f"Code sent to {protection.hint(email)}."}


@router.post("/protection/unlock")
async def unlock_protection(body: UnlockRequest, user: User = Depends(require_auth)):
    """Checks the password (or email code) and returns a one-time pass to remove protection from
    [file_id]. It never unlocks deleting: protected items can't be deleted at all."""
    _own(body.file_id, user)
    key = f"pw:{user.username.strip().lower()}"
    try:
        password_limiter.check(key)
    except TooManyAttempts as e:
        raise HTTPException(status_code=429, detail=wait_message(e.retry_after), headers={"Retry-After": str(e.retry_after)})
    if body.password:
        ok = protection.password_ok(user.username, body.password)
    elif body.code:
        from telestore.services.email_service import verify_vault_otp
        user_data = database.Users.getUser(user.username) or {}
        email = (user_data.get("email") or user.email or "").strip()
        ok = bool(email) and await verify_vault_otp(email, user.username, body.code.strip(), protection.CODE_PURPOSE)
    else:
        raise HTTPException(status_code=400, detail="Enter your password.")
    if not ok:
        lock = password_limiter.failure(key)
        if lock:
            raise HTTPException(status_code=429, detail=wait_message(lock), headers={"Retry-After": str(lock)})
        raise HTTPException(status_code=400, detail="Wrong password." if body.password else "Wrong or expired code.")
    password_limiter.success(key)
    return {"unlock_token": protection.issue_token(user.username, body.file_id), "expires_in": protection.TOKEN_SECONDS}


@router.post("/protect")
def protect_route(body: ProtectRequest, user: User = Depends(require_auth)):
    """Turns protection on (free) or off (needs the unlock token, so a slip can't undo it)."""
    doc = _own(body.file_id, user)
    if doc.get("is_vault"):
        raise HTTPException(status_code=400, detail="Private Vault files are already locked.")
    if body.protected and doc.get("trashed"):
        raise HTTPException(status_code=400, detail="Restore it from Trash first.")
    if not body.protected and doc.get("protected") and not protection.use_token(body.unlock_token, user.username, body.file_id):
        raise locked(f"Confirm with your password to remove protection from “{doc.get('file_name')}”.")
    database.Files.update_one({"_id": doc["_id"]}, {"$set": {"protected": True}} if body.protected else {"$unset": {"protected": ""}})
    logger.info(f"{'Protected' if body.protected else 'Unprotected'} {doc.get('file_name')} for {user.username}")
    return {"protected": body.protected}


@router.post("/color")
def folder_color(body: ColorRequest, user: User = Depends(require_auth)):
    try:
        protection.set_color(body.file_id, owner_ids(user), body.color)
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"color": body.color}


class PhotoMetaRequest(BaseModel):
    """Only the fields sent are changed; null clears caption, place and location."""
    archived: Optional[bool] = None
    # Photos' own Favourites and Trash (Files' Starred and Trash are separate)
    favorite: Optional[bool] = None
    trashed: Optional[bool] = None
    # Delete forever from Photos: it leaves Photos for good; its file stays in Files
    removed: Optional[bool] = None
    caption: Optional[str] = None
    taken_at: Optional[str] = None
    place: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    # A video's length in seconds, when the app knows it (the phone's copy) and the server doesn't
    duration: Optional[float] = None
    # The phone folder it was backed up from ("Camera"): Photos shows these as albums
    device_folder: Optional[str] = None


@router.post("/{file_id}/photo-meta")
async def photo_meta(file_id: str, body: PhotoMetaRequest, user: User = Depends(require_auth)):
    """Photos' own details on a file: archived, caption, when and where it was taken."""
    from datetime import datetime, timezone

    doc = _own(file_id, user)
    if doc.get("file_type") == "folder":
        raise HTTPException(status_code=400, detail="Folders have no photo details.")
    sent = body.model_fields_set
    changes: dict = {}
    unset: dict = {}
    _photos_flags(body, sent, changes, unset)
    if "archived" in sent:
        changes["archived"] = bool(body.archived)
    if "caption" in sent:
        caption = (body.caption or "").strip()
        if len(caption) > 2000:
            raise HTTPException(status_code=400, detail="Captions can be up to 2000 characters.")
        changes["caption"] = caption or None
    if "taken_at" in sent:
        try:
            when = datetime.fromisoformat((body.taken_at or "").replace("Z", "+00:00"))
        except ValueError:
            raise HTTPException(status_code=400, detail="That date isn't valid.")
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        changes["taken_at"] = when.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if "place" in sent:
        changes["place"] = (body.place or "").strip()[:200] or None
    if "latitude" in sent or "longitude" in sent:
        lat, lon = body.latitude, body.longitude
        if (lat is None) != (lon is None) or (lat is not None and not (-90 <= lat <= 90 and -180 <= lon <= 180)):
            raise HTTPException(status_code=400, detail="That location isn't valid.")
        changes["latitude"], changes["longitude"] = lat, lon
    if "duration" in sent:
        if body.duration is None or not (0 < body.duration <= 7 * 86400):
            raise HTTPException(status_code=400, detail="That length isn't valid.")
        changes["duration"] = round(body.duration, 3)
    if "device_folder" in sent:
        from telestore.services.photo_library import device_folder_name
        folder = device_folder_name(body.device_folder)
        if folder:
            changes["device_folder"] = folder
        else:
            unset["device_folder"] = ""
    if changes or unset:
        database.Files.update_one({"_id": doc["_id"]}, {k: v for k, v in (("$set", changes), ("$unset", unset)) if v})
    return {
        "archived": changes.get("archived", bool(doc.get("archived", False))),
        "favorite": changes.get("photo_favorite", bool(doc.get("photo_favorite", False))),
        "trashed": changes.get("photo_trashed", bool(doc.get("photo_trashed", False)) and "photo_trashed" not in unset),
        "caption": changes.get("caption", doc.get("caption")),
        "taken_at": changes.get("taken_at", doc.get("taken_at")),
        "place": changes.get("place", doc.get("place")),
        "latitude": changes.get("latitude", doc.get("latitude")),
        "longitude": changes.get("longitude", doc.get("longitude")),
        "duration": changes.get("duration", doc.get("duration")),
        "device_folder": changes.get("device_folder", None if "device_folder" in unset else doc.get("device_folder")),
    }


def _photos_flags(body, sent, changes: dict, unset: dict) -> None:
    """Favourite, Photos' Trash and delete-forever, as fields to set and to remove."""
    from datetime import datetime, timezone
    if "favorite" in sent:
        changes["photo_favorite"] = bool(body.favorite)
    if "trashed" in sent:
        if body.trashed:
            changes["photo_trashed"] = True
            changes["photo_trashed_at"] = datetime.now(timezone.utc).isoformat()
        else:
            unset.update(photo_trashed="", photo_trashed_at="")
    if body.removed:
        changes["photo_removed"] = True
        unset.update(photo_trashed="", photo_trashed_at="")


class PhotosBatchRequest(BaseModel):
    """The same change for several photos (Photos' selection): favourite, archive, Trash or delete forever."""
    file_ids: list[str]
    favorite: Optional[bool] = None
    archived: Optional[bool] = None
    trashed: Optional[bool] = None
    removed: Optional[bool] = None


@router.post("/photos/batch")
async def photos_batch(body: PhotosBatchRequest, user: User = Depends(require_auth)):
    from bson import ObjectId

    if not body.file_ids or len(body.file_ids) > 2000:
        raise HTTPException(status_code=400, detail="Choose between 1 and 2000 photos.")
    ids = [ObjectId(i) for i in body.file_ids if ObjectId.is_valid(i)]
    changes: dict = {}
    unset: dict = {}
    sent = body.model_fields_set
    _photos_flags(body, sent, changes, unset)
    if "archived" in sent:
        changes["archived"] = bool(body.archived)
    if not changes and not unset:
        return {"changed": 0}
    res = database.Files.update_many(
        {"_id": {"$in": ids}, "owner_id": {"$in": owner_ids(user)}, "file_type": {"$ne": "folder"}},
        {k: v for k, v in (("$set", changes), ("$unset", unset)) if v},
    )
    return {"changed": res.modified_count}


@router.get("/{file_id}/photo-info")
async def photo_info(file_id: str, request: Request, user: User = Depends(require_auth)):
    """Camera, exposure, size, date and location from the photo itself (read once, then kept)."""
    import asyncio
    from telestore.api.routes import media
    from telestore.services import photo_info_service
    from telestore.services.preview_service import preview_kind

    doc = _own(file_id, user)
    if doc.get("is_vault"):
        from telestore.api.routes.vault import can_open_private
        if not can_open_private(request, doc):
            raise HTTPException(status_code=403, detail="Unlock your Private Vault first.")
    if preview_kind(doc) != "image":
        raise HTTPException(status_code=422, detail="Details are only read from photos.")
    info = doc.get("photo_info")
    if info is None:
        source = media._get_internal_stream_url(doc.get("file_name", ""), media._caller_token(request, None, user), file_id)
        try:
            info = await asyncio.to_thread(photo_info_service.read, source, doc.get("file_size"))
        except Exception as e:
            logger.info(f"No photo details for {doc.get('file_name')}: {e}")
            raise HTTPException(status_code=422, detail="This photo's details couldn't be read.")
        database.Files.update_one({"_id": doc["_id"]}, {"$set": {"photo_info": info}})
    parent = doc.get("file_path") or "/"
    out = {**info, "file_name": doc.get("file_name"), "file_size": doc.get("file_size"), "folder": parent,
           # A date or place the owner set wins over the photo's own
           "taken_at": doc.get("taken_at") or info.get("taken_at"),
           "caption": doc.get("caption"), "place": doc.get("place"), "archived": bool(doc.get("archived", False))}
    if doc.get("latitude") is not None and doc.get("longitude") is not None:
        out["latitude"], out["longitude"] = doc["latitude"], doc["longitude"]
    return out
