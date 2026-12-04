"""Photos' Locked folder, as in Google Photos: photos and videos moved here leave Photos, Files,
search and every other view, and only show in the Locked folder after its own 4-digit PIN.

It is separate from Files' Private Vault: its own PIN, its own unlock (which ends after a few
idle minutes or on Lock), and locked photos never show inside the vault. A locked item keeps its
folder; it is marked ``is_vault`` (so everything that hides the vault hides it too) and
``photo_locked`` (so the vault itself leaves it out and only this PIN opens it).
"""
import hashlib
import hmac
import logging
import os
import re
import time
from datetime import datetime, timezone

from bson import ObjectId
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from telestore.db import database
from telestore.security.attempt_limiter import TooManyAttempts, pin_limiter, wait_message
from telestore.security.credentials import User, require_auth
from telestore.services.email_service import create_and_send_vault_otp, get_vault_db, verify_vault_otp

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/photos/locked", tags=["Photos Locked folder"])

LOCKED_TIMEOUT = 300  # seconds idle before the Locked folder locks itself again
RESET_PURPOSE = "Photos Locked Folder PIN Reset"
LOCKED_CLOSED = "Unlock your Locked folder first."


class PinModel(BaseModel):
    pin: str


class ChangePinModel(BaseModel):
    current_pin: str
    new_pin: str


class ResetPinModel(BaseModel):
    otp_code: str
    new_pin: str


class MoveModel(BaseModel):
    file_ids: list[str]
    locked: bool


def _user_id(user: User) -> str:
    return str(user.telegram_user_id or user.username or "admin")


def _owner_ids(user: User) -> list:
    return [i for i in {user.username, str(user.telegram_user_id) if user.telegram_user_id else None} if i]


def _config(user: User):
    return get_vault_db()["PhotosLocked"].find_one({"user_id": _user_id(user)})


def _hash(pin: str, salt: bytes) -> str:
    return hashlib.sha256(hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, 100000, 32)).hexdigest()


def _valid_pin(pin: str) -> str:
    pin = (pin or "").strip()
    if not re.match(r"^\d{4}$", pin):
        raise HTTPException(status_code=400, detail="The PIN is 4 digits.")
    return pin


def _store_pin(user: User, pin: str) -> None:
    salt = os.urandom(16)
    now = datetime.now(timezone.utc)
    get_vault_db()["PhotosLocked"].update_one(
        {"user_id": _user_id(user)},
        {"$set": {"user_id": _user_id(user), "pin_salt": salt.hex(), "pin_hash": _hash(pin, salt), "updated_at": now},
         "$setOnInsert": {"created_at": now}},
        upsert=True,
    )


def _check_pin(user: User, config: dict, pin: str) -> None:
    """Wrong guesses are rate limited like the vault's: refusals that double after a few misses."""
    pin = _valid_pin(pin)
    key = f"locked:{_user_id(user)}"
    try:
        pin_limiter.check(key)
    except TooManyAttempts as e:
        raise HTTPException(status_code=429, detail=wait_message(e.retry_after), headers={"Retry-After": str(e.retry_after)})
    if not hmac.compare_digest(_hash(pin, bytes.fromhex(config["pin_salt"])), config["pin_hash"]):
        lock = pin_limiter.failure(key)
        if lock:
            raise HTTPException(status_code=429, detail=wait_message(lock), headers={"Retry-After": str(lock)})
        raise HTTPException(status_code=401, detail="Wrong PIN.")
    pin_limiter.success(key)


def _open_session(request: Request) -> None:
    request.session["photos_locked_unlocked_at"] = time.time()


def is_locked_unlocked(request: Request) -> bool:
    """Whether this session unlocked the Locked folder and has used it in the last few minutes."""
    at = request.session.get("photos_locked_unlocked_at") or 0
    if not at or time.time() - at > LOCKED_TIMEOUT:
        request.session["photos_locked_unlocked_at"] = 0
        return False
    request.session["photos_locked_unlocked_at"] = time.time()
    return True


def _vault_email(user: User):
    vault = get_vault_db()["VaultConfig"].find_one({"user_id": _user_id(user)}) or {}
    return vault.get("email")


@router.get("/status")
async def status(request: Request, user: User = Depends(require_auth)):
    config = _config(user)
    unlocked = bool(config) and is_locked_unlocked(request)
    at = request.session.get("photos_locked_unlocked_at") or 0
    return {
        "is_setup": bool(config),
        "is_unlocked": unlocked,
        "remaining_seconds": max(0, int(LOCKED_TIMEOUT - (time.time() - at))) if unlocked else 0,
        "can_reset": bool(_vault_email(user)),
    }


@router.post("/setup")
async def setup(request: Request, body: PinModel, user: User = Depends(require_auth)):
    if _config(user):
        raise HTTPException(status_code=409, detail="The Locked folder already has a PIN.")
    _store_pin(user, _valid_pin(body.pin))
    _open_session(request)
    return {"success": True}


@router.post("/unlock")
async def unlock(request: Request, body: PinModel, user: User = Depends(require_auth)):
    config = _config(user)
    if not config:
        raise HTTPException(status_code=404, detail="Set up the Locked folder first.")
    _check_pin(user, config, body.pin)
    _open_session(request)
    return {"success": True}


@router.post("/lock")
async def lock(request: Request, user: User = Depends(require_auth)):
    request.session["photos_locked_unlocked_at"] = 0
    return {"success": True}


@router.post("/change-pin")
async def change_pin(request: Request, body: ChangePinModel, user: User = Depends(require_auth)):
    config = _config(user)
    if not config:
        raise HTTPException(status_code=404, detail="Set up the Locked folder first.")
    _check_pin(user, config, body.current_pin)
    _store_pin(user, _valid_pin(body.new_pin))
    return {"success": True}


@router.post("/forgot-pin/request-otp")
async def forgot_request(user: User = Depends(require_auth)):
    """A code to the Private Vault's recovery email (the account's only verified email)."""
    email = _vault_email(user)
    if not email:
        raise HTTPException(status_code=404, detail="Set up the Private Vault's recovery email first; the code goes there.")
    try:
        await create_and_send_vault_otp(email, _user_id(user), purpose=RESET_PURPOSE, label="Locked folder")
    except ValueError as e:
        raise HTTPException(status_code=429, detail=str(e))
    from telestore.api.routes.vault import _mask_email
    return {"success": True, "masked_email": _mask_email(email)}


@router.post("/forgot-pin/reset")
async def forgot_reset(request: Request, body: ResetPinModel, user: User = Depends(require_auth)):
    email = _vault_email(user)
    if not email:
        raise HTTPException(status_code=404, detail="No recovery email.")
    pin = _valid_pin(body.new_pin)
    try:
        if not await verify_vault_otp(email, _user_id(user), body.otp_code.strip(), purpose=RESET_PURPOSE):
            raise HTTPException(status_code=400, detail="That code is wrong or has expired.")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    _store_pin(user, pin)
    _open_session(request)
    return {"success": True}


@router.post("/move")
async def move(request: Request, body: MoveModel, user: User = Depends(require_auth)):
    """Into the Locked folder (needs a PIN set up) or back out to Photos (needs it unlocked)."""
    if not body.file_ids or len(body.file_ids) > 2000:
        raise HTTPException(status_code=400, detail="Choose between 1 and 2000 photos.")
    if not _config(user):
        raise HTTPException(status_code=404, detail="Set up the Locked folder first.")
    ids = [ObjectId(i) for i in body.file_ids if ObjectId.is_valid(i)]
    mine = {"_id": {"$in": ids}, "owner_id": {"$in": _owner_ids(user)}, "file_type": {"$ne": "folder"}}
    if body.locked:
        # Only photos and videos outside the Private Vault (the vault's own files stay there)
        from telestore.db.repositories.files import _MEDIA
        res = database.Files.update_many(
            {**mine, "is_vault": {"$ne": True}, "file_path": {"$not": {"$regex": "^/?Vault(/|$)"}}, "$or": _MEDIA},
            {"$set": {"is_vault": True, "photo_locked": True, "photo_locked_at": datetime.now(timezone.utc).isoformat()}},
        )
    else:
        if not is_locked_unlocked(request):
            raise HTTPException(status_code=403, detail=LOCKED_CLOSED)
        res = database.Files.update_many(
            {**mine, "photo_locked": True},
            {"$set": {"is_vault": False}, "$unset": {"photo_locked": "", "photo_locked_at": ""}},
        )
    return {"changed": res.modified_count}
