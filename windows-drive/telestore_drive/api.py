"""The TeleStore server's API: the list of files and the changes to it. No file data goes here; the
contents go straight between this PC and Telegram."""

from typing import List, Optional
from urllib.parse import quote

import requests
import requests.adapters

from telestore_drive import __version__

TOKEN_HEADER = "X-Auth-Token"
DEVICE = "windows"
PAGE = 500  # the server's largest page
POOL = 32  # connections to the server kept open at once


class ApiError(Exception):
    def __init__(self, message: str, status: int = 0):
        super().__init__(message)
        self.status = status


def _detail(resp: requests.Response) -> str:
    try:
        body = resp.json()
    except ValueError:
        return resp.text[:200] or f"HTTP {resp.status_code}"
    detail = body.get("detail") if isinstance(body, dict) else None
    if isinstance(detail, dict):
        detail = detail.get("message")
    if isinstance(detail, list):  # FastAPI's validation errors
        detail = "; ".join(str(d.get("msg", d)) for d in detail)
    return str(detail or (body.get("message") if isinstance(body, dict) else "") or f"HTTP {resp.status_code}")


class TeleStoreApi:
    def __init__(self, server: str, token: Optional[str] = None, timeout: float = 30):
        self.server = server.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.http = requests.Session()
        # File Explorer opens many folders at once: room for that many connections (10 by default)
        adapter = requests.adapters.HTTPAdapter(pool_connections=4, pool_maxsize=POOL)
        self.http.mount("https://", adapter)
        self.http.mount("http://", adapter)
        self.http.headers["User-Agent"] = f"TeleStore-Drive/{__version__}"

    def _call(self, method: str, path: str, **kw):
        headers = kw.pop("headers", {})
        if self.token:
            headers[TOKEN_HEADER] = self.token
        try:
            resp = self.http.request(method, f"{self.server}/{path.lstrip('/')}", headers=headers,
                                     timeout=kw.pop("timeout", self.timeout), **kw)
        except requests.RequestException as e:
            raise ApiError(f"Couldn't reach TeleStore ({type(e).__name__}). Check the internet connection.") from e
        if resp.status_code == 401:
            raise ApiError("Signed out: sign in to TeleStore again.", 401)
        if resp.status_code >= 400:
            raise ApiError(_detail(resp), resp.status_code)
        if not resp.content:
            return {}
        try:
            return resp.json()
        except ValueError as e:  # a captive portal or a proxy's page
            raise ApiError("TeleStore sent an answer this app can't read. Check the internet connection.") from e

    # ── Sign-in ──
    def login(self, username: str, password: str) -> dict:
        try:
            body = self._call("POST", "auth/login", json={"username": username.strip(), "password": password, "device": DEVICE})
        except ApiError as e:
            if e.status == 401:
                raise ApiError("Wrong username or password.", 401) from e
            raise
        self.token = body.get("auth_token")
        if not self.token:
            raise ApiError("The server didn't give a sign-in token.")
        return body

    def check(self) -> dict:
        body = self._call("GET", "auth/check")
        if isinstance(body, dict) and body.get("authenticated") is False:
            raise ApiError("Signed out: sign in to TeleStore again.", 401)
        return body

    def logout(self) -> None:
        try:
            self._call("POST", "auth/logout", timeout=10)
        except ApiError:
            pass  # signing out works offline too
        self.token = None

    # ── The list of files ──
    def list_all(self, path: str) -> List[dict]:
        """Everything in a folder ("/Home/…"), or in "starred" or "trash", every page."""
        found, page = [], 1
        while True:
            body = self._call("GET", "files", params={"path": path, "page": page, "page_size": PAGE,
                                                      "sort_by": "name", "sort_order": "asc"})
            files = body.get("files") or []
            found += files
            pages = (body.get("pagination") or {}).get("total_pages") or 1
            if page >= pages or not files:
                return found
            page += 1

    def create_folder(self, name: str, parent: str) -> dict:
        return self._call("POST", "folders/create", json={"folderName": name, "currentPath": parent})

    def rename(self, file_id: str, new_name: str) -> dict:
        return self._call("POST", "files/rename", json={"file_id": file_id, "new_name": new_name})

    def move(self, file_id: str, target_path: str) -> dict:
        return self._call("POST", "files/move", json={"file_id": file_id, "target_path": target_path})

    def star(self, file_id: str, starred: bool) -> dict:
        return self._call("POST", "files/star", json={"file_id": file_id, "starred": starred})

    def trash(self, file_id: str) -> dict:
        return self._call("POST", "files/trash", json={"file_id": file_id})

    def restore(self, file_id: str) -> dict:
        return self._call("POST", "files/restore", json={"file_id": file_id})

    def delete_forever(self, file_id: str) -> dict:
        return self._call("POST", "files/delete", json={"file_id": file_id}, timeout=120)

    def storage(self) -> dict:
        return self._call("GET", "files/analytics")

    # ── Straight to and from Telegram ──
    def direct_config(self) -> dict:
        return self._call("GET", "direct/config")

    def locate(self, file_id: str) -> dict:
        """Which messages of your channel hold one of your own files: {size, parts: [{chat_id, message_id, size, start}]}."""
        return self._call("GET", f"direct/locate/{quote(file_id, safe='')}")

    def prepare(self, path: str, filename: str, filesize: int) -> dict:
        return self._call("POST", "direct/prepare", json={"path": path, "filename": filename, "filesize": filesize})

    def complete(self, path: str, filename: str, filesize: int, parts: List[tuple]) -> dict:
        body = {"path": path, "filename": filename, "filesize": filesize,
                "parts": [{"part_index": i, "message_id": m} for i, m in parts]}
        return self._call("POST", "direct/complete", json=body, timeout=120)

    # ── Notifications (the website's bell) ──
    def notifications(self, limit: int = 50) -> dict:
        """{items, unread, latest}, newest first."""
        return self._call("GET", "user/notifications", params={"limit": limit})

    def mark_notifications_read(self) -> int:
        return int(self._call("POST", "user/notifications/read", json={"all": True}).get("unread") or 0)
