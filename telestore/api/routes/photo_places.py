# telestore/api/routes/photo_places.py
"""Photos' Places map (see services/photo_places.py): GET /photos/places lists the library's photos
and videos that have a place, with their files' details so the map's photo sheet can open them.
Photos whose own place hasn't been read yet start being read in the background; "reading" says how
many are left, so the apps can ask again a little later.
"""

import asyncio
import gzip
import json

from fastapi import APIRouter, Depends, Request, Response

from telestore.security.credentials import User, require_auth
from telestore.services import photo_places

router = APIRouter(prefix="/photos", tags=["Photos places"])

GZIP_FROM = 4096  # bytes; smaller answers go as they are


def _owner_ids(user: User) -> list:
    return [i for i in {user.username, str(user.telegram_user_id) if user.telegram_user_id else None} if i]


@router.get("/places")
async def list_places(request: Request, user: User = Depends(require_auth)):
    owners = _owner_ids(user)
    items, unread = await asyncio.to_thread(photo_places.places, owners)
    if unread and not photo_places.busy():
        from telestore.api.routes import media
        token = media._caller_token(request, None, user)
        asyncio.create_task(photo_places.fill(
            owners, lambda d: media._get_internal_stream_url(d.get("file_name") or "", token, str(d["_id"])),
        ))
    body = json.dumps({"places": items, "reading": unread}, separators=(",", ":")).encode()
    headers = {"Cache-Control": "no-store"}
    if len(body) >= GZIP_FROM and "gzip" in request.headers.get("accept-encoding", "").lower():
        body = gzip.compress(body, compresslevel=5)
        headers["Content-Encoding"] = "gzip"
        headers["Vary"] = "Accept-Encoding"
    return Response(content=body, media_type="application/json", headers=headers)
