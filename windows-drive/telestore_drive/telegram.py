"""The person's own Telegram account: signing in once, then reading and sending files in their storage
channel. The session is saved with secure_store (encrypted for this Windows user); no bot token is used.
"""

import asyncio
import logging
import time
from typing import Awaitable, Callable, Optional, Tuple

from pyrogram import Client, enums
from pyrogram import errors as tg_errors

from telestore_drive import __version__, fast_download, fast_upload, secure_store

log = logging.getLogger("telestore.telegram")
SESSION_FILE = "telegram.session"
PART_ATTEMPTS = 4
MISSING_SECONDS = 300  # a message found without its file isn't asked for again for this long
NO_FILE = ("This file's message in your storage channel has no file in it any more (it was deleted or "
           "changed in Telegram), so it can't be opened.")


class TelegramError(Exception):
    pass


def _friendly(e: Exception) -> str:
    known = {
        tg_errors.PhoneNumberInvalid: "That phone number isn't valid. Use the international format, like +91 98765 43210.",
        tg_errors.PhoneCodeInvalid: "That code isn't right. Check the code Telegram sent and try again.",
        tg_errors.PhoneCodeExpired: "That code has expired. Ask for a new one.",
        tg_errors.PasswordHashInvalid: "That two-step verification password isn't right.",
        tg_errors.PhoneNumberBanned: "Telegram has blocked this phone number.",
    }
    for kind, text in known.items():
        if isinstance(e, kind):
            return text
    if isinstance(e, tg_errors.FloodWait):
        return f"Telegram asks to wait {e.value} seconds before trying again."
    return str(e) or type(e).__name__


def _client(api_id: int, api_hash: str, session_string: Optional[str] = None) -> Client:
    # parse_mode DISABLED: captions are the file's name as it is. Telegram's default would read
    # "__init__.py" or "a--b.zip" as formatting and store a different caption, which the server
    # then refuses as "not this file's upload".
    return Client("telestore-drive", api_id=api_id, api_hash=api_hash, session_string=session_string,
                  in_memory=True, no_updates=True, device_model="TeleStore Drive for Windows",
                  max_concurrent_transmissions=4, parse_mode=enums.ParseMode.DISABLED,
                  app_version=__version__, system_version="Windows")


def has_saved_session() -> bool:
    return bool((secure_store.load(SESSION_FILE) or {}).get("session"))


def forget_session() -> None:
    secure_store.forget(SESSION_FILE)


class SignIn:
    """Signing in to Telegram, step by step: phone number, the code Telegram sends, and the two-step
    verification password if the account has one."""

    def __init__(self, api_id: int, api_hash: str):
        self.client = _client(api_id, api_hash)
        self.phone = ""
        self.code_hash = ""

    async def send_code(self, phone: str) -> None:
        self.phone = phone.replace(" ", "")
        try:
            if not self.client.is_connected:
                await self.client.connect()
            sent = await self.client.send_code(self.phone)
        except Exception as e:
            raise TelegramError(_friendly(e)) from e
        self.code_hash = sent.phone_code_hash

    async def enter_code(self, code: str) -> bool:
        """True when signed in; False when the account's two-step password is needed next."""
        try:
            await self.client.sign_in(self.phone, self.code_hash, code.strip())
        except tg_errors.SessionPasswordNeeded:
            return False
        except Exception as e:
            raise TelegramError(_friendly(e)) from e
        await self._finish()
        return True

    async def enter_password(self, password: str) -> None:
        try:
            await self.client.check_password(password)
        except Exception as e:
            raise TelegramError(_friendly(e)) from e
        await self._finish()

    async def _finish(self) -> None:
        session = await self.client.export_session_string()
        me = await self.client.get_me()
        secure_store.save(SESSION_FILE, {"session": session, "user_id": me.id, "name": me.first_name or ""})
        await self.cancel()

    async def cancel(self) -> None:
        try:
            if self.client.is_connected:
                await self.client.disconnect()
        except Exception:
            pass


class TelegramAccount:
    """The signed-in account: reads pieces of files and sends new ones, straight to and from Telegram."""

    def __init__(self, api_id: int, api_hash: str):
        self.api_id, self.api_hash = api_id, api_hash
        self.client: Optional[Client] = None
        self.known_chats = set()
        self.fast: Optional[fast_download.FastReader] = None
        self.messages = {}  # (chat, message) -> message (its file reference)
        self.missing = {}  # (chat, message) -> (when, why): messages found without their file

    @property
    def user_id(self) -> Optional[int]:
        return (secure_store.load(SESSION_FILE) or {}).get("user_id")

    async def start(self) -> None:
        saved = secure_store.load(SESSION_FILE) or {}
        if not saved.get("session"):
            raise TelegramError("Sign in to Telegram first.")
        self.client = _client(self.api_id, self.api_hash, saved["session"])
        try:
            await self.client.start()
        except (tg_errors.AuthKeyUnregistered, tg_errors.SessionRevoked, tg_errors.UserDeactivated) as e:
            forget_session()
            raise TelegramError("Telegram signed this app out. Sign in to Telegram again.") from e
        fast_upload.install(self.client)  # big files over several connections (about 12 pieces at once)
        self.fast = fast_download.FastReader(self.client)

    async def stop(self) -> None:
        if self.fast:
            try:
                await self.fast.close()
            except Exception:
                pass
        if self.client and self.client.is_connected:
            try:
                await self.client.stop()
            except Exception:
                pass

    async def ensure_chat(self, chat_id: int) -> None:
        """Makes sure the account can post in the storage channel (Telegram needs to have seen it once)."""
        if chat_id in self.known_chats:
            return
        try:
            await self.client.get_chat(chat_id)
        except Exception:
            found = False
            async for dialog in self.client.get_dialogs():
                if dialog.chat.id == chat_id:
                    found = True
                    break
            if not found:
                raise TelegramError("This Telegram account isn't in your TeleStore storage channel. "
                                    "Sign in to Telegram with the account that owns the channel.")
        self.known_chats.add(chat_id)

    async def send(self, chat_id: int, make_reader: Callable[[], object], file_name: str, caption: str,
                   thumb: Optional[str], progress: Callable[[int, int], Awaitable[None]],
                   on_wait: Optional[Callable[[str], None]] = None, resume: Optional[dict] = None) -> int:
        """Sends one file or part and returns its message id. Waits when Telegram says to slow down,
        and tries again after a network problem. With [resume] (kept by the caller, also across
        restarts), a big part continues with the pieces Telegram doesn't have yet."""
        attempt = 0
        while True:
            reader = make_reader()
            token = fast_upload.RESUME.set(resume)
            wait_token = fast_upload.ON_WAIT.set(on_wait)
            try:
                msg = await self.client.send_document(chat_id, document=reader, file_name=file_name, caption=caption,
                                                      thumb=thumb, force_document=True, progress=progress,
                                                      parse_mode=enums.ParseMode.DISABLED)
                return msg.id
            except tg_errors.FloodWait as e:
                if on_wait:
                    on_wait(f"Telegram asks to wait {e.value} s")
                await asyncio.sleep(int(e.value) + 1)
            except (asyncio.CancelledError, TelegramError):
                raise
            except (tg_errors.ChatWriteForbidden, tg_errors.ChannelPrivate, tg_errors.ChatAdminRequired) as e:
                raise TelegramError("This Telegram account can't post in your storage channel.") from e
            except Exception as e:
                attempt += 1
                if attempt >= PART_ATTEMPTS:
                    raise TelegramError(f"Telegram upload failed: {_friendly(e)}") from e
                if "FILE_PART" in str(e).upper() and resume and resume.get("file_id"):
                    # Telegram no longer has the pieces sent earlier: this part starts over
                    log.info(f"Telegram forgot the earlier pieces of {file_name}; sending it again")
                    fast_upload.forget(resume)
                    continue
                wait = 5 * 3 ** (attempt - 1)  # 5, 15, 45 s
                log.warning(f"Upload of {file_name} failed ({e}); trying again in {wait} s")
                if on_wait:
                    on_wait(f"Network problem; trying again in {wait} s")
                await asyncio.sleep(wait)
            finally:
                fast_upload.RESUME.reset(token)
                fast_upload.ON_WAIT.reset(wait_token)
                try:
                    reader.close()
                except Exception:
                    pass

    async def _message(self, chat_id: int, message_id: int):
        key = (chat_id, message_id)
        if key not in self.messages:
            known = self.missing.get(key)
            if known and time.monotonic() - known[0] < MISSING_SECONDS:
                raise TelegramError(known[1])  # File Explorer asks again and again: Telegram isn't
            await self.ensure_chat(chat_id)
            msg = await self.client.get_messages(chat_id, message_id)
            why = None
            if not msg or getattr(msg, "empty", False):
                why = "That file's message isn't in your storage channel any more."
            elif fast_download.media_of(msg) is None:
                why = NO_FILE
            if why:
                self.missing[key] = (time.monotonic(), why)
                raise TelegramError(why)
            self.missing.pop(key, None)
            if len(self.messages) > 2000:
                self.messages.clear()
            self.messages[key] = msg
        return self.messages[key]

    def dc_of(self, chat_id: int, message_id: int) -> Optional[int]:
        """The data centre the file in this message is kept in, if the message has been looked up."""
        msg = self.messages.get((chat_id, message_id))
        return fast_download.dc_of(msg) if msg is not None else None

    async def piece(self, chat_id: int, message_id: int, index: int, urgent=False) -> bytes:
        """Piece [index] of the file in one message (1 MB from index x 1 MB; the last one shorter).
        [urgent]: someone is waiting for it right now."""
        if self.client is None:
            raise TelegramError("Telegram isn't connected.")
        if self.fast:
            for attempt in range(2):
                msg = await self._message(chat_id, message_id)
                try:
                    return await self.fast.piece(msg, index, urgent)
                except fast_download.ReferenceExpired:
                    self.messages.pop((chat_id, message_id), None)  # fetch it again, with a new reference
                    if attempt:
                        raise TelegramError("Telegram keeps refusing this file's reference.")
                except fast_download.Unsupported as e:
                    log.info(f"Reading this file the library's way ({e})")
                    break
        msg = await self._message(chat_id, message_id)  # the library's way
        async for chunk in self.client.stream_media(msg, offset=index, limit=1):
            return bytes(chunk)
        return b""

    async def speed_test(self, chat_id: int, message_id: int, pieces: int) -> Tuple[int, float]:
        """Fetches the first [pieces] pieces of a file the way a copy does (nothing kept): (bytes, seconds)."""
        await self._message(chat_id, message_id)  # not counted: the message is looked up once anyway
        started = time.monotonic()
        got = await asyncio.gather(*(self.piece(chat_id, message_id, i) for i in range(pieces)))
        return sum(len(g) for g in got), time.monotonic() - started

    async def read(self, chat_id: int, message_id: int, start: int, end: int) -> bytes:
        """Bytes [start, end] of the file in one message, several 1 MB pieces fetched at once."""
        if self.client is None:
            raise TelegramError("Telegram isn't connected.")
        out = bytearray()
        need = end - start + 1
        if self.fast:
            for attempt in range(2):
                msg = await self._message(chat_id, message_id)
                try:
                    async for piece in self.fast.read(msg, start + len(out), end):
                        out += piece
                    break
                except fast_download.ReferenceExpired:
                    self.messages.pop((chat_id, message_id), None)  # fetch it again, with a new reference
                    if attempt:
                        raise TelegramError("Telegram keeps refusing this file's reference.")
                except fast_download.Unsupported as e:
                    log.info(f"Reading this file the library's way ({e})")
                    break
        if len(out) < need:  # the library's way: one piece after another
            msg = await self._message(chat_id, message_id)
            at = start + len(out)
            skip = at % fast_download.CHUNK
            async for chunk in self.client.stream_media(msg, offset=at // fast_download.CHUNK):
                out += chunk[skip:skip + need - len(out)]
                skip = 0
                if len(out) >= need:
                    break
        if len(out) < need:
            raise TelegramError(f"Telegram sent {need - len(out)} bytes too few.")
        return bytes(out)
