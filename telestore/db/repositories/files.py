# telestore/db/repositories/files.py

from typing import Literal
from dataclasses import dataclass
from d4rk.Logs import setup_logger
from datetime import datetime, timezone

from pymongo.collection import Collection

logger = setup_logger(__name__)

# kind -> (stored file_type, file-name pattern) for GET /files?path=all&kind=…
KIND_FILTERS = {
    "video": ("video", r"\.(mp4|mkv|avi|mov|webm|flv|wmv|m4v|3gp|ts)$"),
    "photo": ("photo", r"\.(jpe?g|png|gif|webp|bmp|heic|heif)$"),
    "audio": ("audio", r"\.(mp3|wav|flac|aac|ogg|m4a|wma|opus)$"),
    "document": ("document", r"\.(pdf|docx?|xlsx?|pptx?|txt|csv|md|epub)$"),
}


# A photo or video, by stored type or by extension (some uploads are stored as "document")
_MEDIA = [
    {"file_type": {"$in": ["photo", "video"]}},
    {"file_name": {"$regex": KIND_FILTERS["photo"][1], "$options": "i"}},
    {"file_name": {"$regex": KIND_FILTERS["video"][1], "$options": "i"}},
]
# Photos' views: photos and videos still in Photos (not in Files' Trash or the vault, not deleted
# forever from Photos). Archive and Trash add their own flag.
_IN_PHOTOS = {"trashed": {"$ne": True}, "is_vault": {"$ne": True}, "file_path": {"$not": {"$regex": "^/?Vault"}},
              "photo_removed": {"$ne": True}}
PHOTOS_TRASH_DAYS = 30


def _expire_photos_trash(files, owner_id):
    """Photos' Trash keeps things 30 days, then they leave Photos for good (their files stay in Files)."""
    from datetime import datetime, timedelta, timezone
    limit = (datetime.now(timezone.utc) - timedelta(days=PHOTOS_TRASH_DAYS)).isoformat()
    query = {"photo_trashed": True, "photo_trashed_at": {"$lt": limit}}
    if owner_id:
        query["owner_id"] = owner_id
    files.update_many(query, {"$set": {"photo_removed": True}, "$unset": {"photo_trashed": "", "photo_trashed_at": ""}})


def favorites_from_stars(files, settings) -> int:
    """Photos used to take Files' stars as its favourites. Once, when they became Photos' own, the
    starred photos and videos became Photos favourites too (their Files stars stay)."""
    if "photo_favorites" in (settings.find_one({"_id": "migrations"}) or {}).get("done", []):
        return 0
    res = files.update_many({"starred": True, "$or": _MEDIA}, {"$set": {"photo_favorite": True}})
    settings.update_one({"_id": "migrations"}, {"$addToSet": {"done": "photo_favorites"}}, upsert=True)
    return res.modified_count


@dataclass
class FileData:
    id: int 
    chat_id: int
    message_id: int
    thumbnail: str = None
    file_type: Literal["document","video","photo","voice","audio","folder"] = None
    file_unique_id: str = None
    file_size: int = None
    file_name: str|None = None
    file_caption: str = None
    file_path: str = "/"  # Path where file is located, default is root
    owner_id: str = None  # Owner user ID for multi-user support
    modified_date: str = None  # ISO format date string for when file was last modified
    is_split: bool = False
    total_parts: int = 1
    part_size: int = None
    parts: list = None
    starred: bool = False
    trashed: bool = False
    trashed_at: str = None
    original_path: str = None
    is_vault: bool = False
    taken_at: str = None  # when a photo/video was taken (from the phone's backup), ISO UTC
    protected: bool = False  # deleting needs the password (Protect from deletion)
    color: str = None  # a folder's colour ("red", "blue"…), None for the default
    archived: bool = False  # hidden from the Photos timeline (Photos' Archive)
    # Photos' own Favourites and Trash, separate from Files' Starred and Trash (like Google Photos
    # and Google Drive): a favourite photo isn't starred in Files, and a photo in Photos' Trash
    # leaves Photos only (its file stays in Files). Deleted forever from Photos sets photo_removed.
    photo_favorite: bool = False
    photo_trashed: bool = False
    photo_trashed_at: str = None
    # In Photos' Locked folder: hidden everywhere (is_vault is set too) until its own PIN opens it
    photo_locked: bool = False
    caption: str = None  # the owner's caption on a photo (not the Telegram message's)
    place: str = None  # where a photo was taken, as set by the owner ("Gandhinagar, Gujarat")
    latitude: float = None  # the owner's location for the photo (overrides the photo's own GPS)
    longitude: float = None
    duration: float = None  # a video's length in seconds (for Photos' "0:38"), when known
    device_folder: str = None  # the phone folder a backed-up photo came from ("Camera"); Photos shows these as albums

class Files(Collection):
    def __init__(self,collection: Collection) -> None:
        super().__init__(
            collection.database,
            collection.name,
            create=False,
            codec_options=collection.codec_options,
            read_preference=collection.read_preference,
            write_concern=collection.write_concern,
            read_concern=collection.read_concern
        )

    def check_if_exists(self, chat_id: int, message_id: int, file_unique_id: int) -> bool:
        r = self.find_one({"chat_id": chat_id, "message_id": message_id, "file_unique_id": file_unique_id})
        return False if not r else True
    
    def add_file(self, chat_id: int, message_id: int, thumbnail: str, file_type: str, file_unique_id: str, file_size: int, file_name: str, file_caption: str, file_path: str = "/", owner_id: str = None, modified_date: str = None, is_vault: bool = None):
        saved = self.check_if_exists(chat_id, message_id, file_unique_id)
        if not saved:
            if is_vault is None:
                is_vault = (file_path in ["/Vault", "Vault"] or str(file_path).startswith("/Vault/") or str(file_path).startswith("Vault/"))

            file_doc = {
                "chat_id": chat_id,
                "message_id": message_id,
                "thumbnail": thumbnail,
                "file_type": file_type,
                "file_unique_id": file_unique_id,
                "file_size": file_size,
                "file_name": file_name,
                "file_caption": file_caption,
                "file_path": file_path,  # Store file path
                "modified_date": modified_date or datetime.now(timezone.utc).isoformat(),  # UTC with its offset, so browsers show local time
                "is_vault": bool(is_vault)
            }
            
            # Add owner_id if provided
            if owner_id:
                file_doc["owner_id"] = owner_id
            
            self.insert_one(file_doc)
            return True
        return None

    def claim_upload(self, chat_id: int, message_id: int, thumbnail: str, file_type: str, file_unique_id: str, file_size: int, file_name: str, file_caption: str, file_path: str = "/", owner_id: str = None, is_vault: bool = None) -> dict:
        """Records a file TeleStore uploaded in the folder it belongs in, and returns its record.

        The Telegram Inbox listener may have recorded the message first (it sees every file posted to
        the storage chat): then the file moves from Telegram Inbox to [file_path], with its real name
        and owner. A record anywhere else is kept as it is. Raises when nothing could be recorded, so
        the upload fails instead of looking finished.
        """
        mine = {"chat_id": {"$in": [chat_id, str(chat_id)]}, "message_id": message_id}
        existing = self.find_one(mine)
        if not existing:
            self.add_file(chat_id=chat_id, message_id=message_id, thumbnail=thumbnail, file_type=file_type,
                          file_unique_id=file_unique_id, file_size=file_size, file_name=file_name, file_caption=file_caption,
                          file_path=file_path, owner_id=owner_id, is_vault=is_vault)
            saved = self.find_one(mine)
            if not saved:
                raise RuntimeError(f"'{file_name}' reached Telegram but couldn't be saved to {file_path}.")
            return saved
        if existing.get("file_path") == "/Telegram Inbox" and file_path != "/Telegram Inbox":
            if is_vault is None:
                is_vault = file_path in ("/Vault", "Vault") or str(file_path).startswith(("/Vault/", "Vault/"))
            moved = {"file_path": file_path, "file_name": file_name, "file_caption": file_caption, "file_type": file_type, "is_vault": bool(is_vault)}
            if owner_id:
                moved["owner_id"] = owner_id
            if thumbnail and not existing.get("thumbnail"):
                moved["thumbnail"] = thumbnail
            self.update_one({"_id": existing["_id"]}, {"$set": moved})
            from telestore.services import event_service
            event_service.forget_inbox_file(chat_id, message_id)
            logger.info(f"'{file_name}' was taken for Telegram Inbox before its upload finished; moved to {file_path}")
            return {**existing, **moved}
        if existing.get("file_path") != file_path:
            logger.warning(f"'{file_name}' (message {message_id}) is already recorded in {existing.get('file_path')}; left there instead of {file_path}")
        return existing

    def save_empty(self, file_name: str, file_path: str, owner_id: str, file_type: str = "document", file_caption: str = None,
                   is_vault: bool = False, key: str = None) -> dict:
        """Records an empty file (0 bytes). Telegram can't hold one, so it is a record with no message
        behind it; an existing file of that name in [file_path] is emptied instead of doubled."""
        from datetime import datetime, timezone
        import secrets
        empty = {"chat_id": None, "message_id": None, "file_unique_id": f"empty_{key or secrets.token_hex(8)}", "file_size": 0,
                 "thumbnail": None, "file_type": file_type, "parts": None, "is_split": False,
                 "modified_date": datetime.now(timezone.utc).isoformat()}
        existing = self.find_one({"file_name": file_name, "file_path": file_path, "owner_id": owner_id, "trashed": {"$ne": True}})
        if existing:
            self.update_one({"_id": existing["_id"]}, {"$set": empty})
            return {**existing, **empty}
        doc = {**empty, "file_name": file_name, "file_caption": file_caption or f"Uploaded file: {file_name}", "file_path": file_path,
               "owner_id": owner_id, "starred": False, "trashed": False, "is_vault": bool(is_vault)}
        self.insert_one(doc)
        return doc

    def add_multipart_file(
        self,
        chat_id: int,
        thumbnail: str,
        file_type: str,
        file_unique_id: str,
        file_size: int,
        file_name: str,
        file_caption: str,
        parts: list,
        file_path: str = "/Home",
        owner_id: str = None,
        modified_date: str = None,
        part_size: int = None,
        is_vault: bool = None
    ):
        """Add a multi-part file entry to the database for files > 2GB"""
        if not file_path or file_path in ["/", "Home", "/Home"]:
            file_path = "/Home"
            
        if is_vault is None:
            is_vault = (file_path in ["/Vault", "Vault"] or str(file_path).startswith("/Vault/") or str(file_path).startswith("Vault/"))

        file_doc = {
            "chat_id": chat_id,
            "message_id": parts[0]["message_id"] if parts else 0,
            "thumbnail": thumbnail,
            "file_type": file_type,
            "file_unique_id": file_unique_id,
            "file_size": file_size,
            "file_name": file_name,
            "file_caption": file_caption,
            "file_path": file_path,
            "owner_id": owner_id,
            "modified_date": modified_date or datetime.now(timezone.utc).isoformat(),
            "is_split": True,
            "total_parts": len(parts),
            "part_size": part_size or (parts[0]["part_size"] if parts else 0),
            "parts": parts,
            "is_vault": bool(is_vault)
        }
        logger.info(f"Adding multi-part file '{file_name}' ({file_size} bytes, {len(parts)} parts) at path '{file_path}' (is_vault={is_vault})")
        self.insert_one(file_doc)
        return True

    def add_folder(self, folder_name: str, folder_path: str = "/Home", owner_id: str = None) -> bool:
        """Add a folder entry to the database"""
        # Disallow creating root folders "Home" or "Vault" as subfolders of /Home
        if folder_name in ["Home", "Vault", "Private Vault", "inbox"] and (not folder_path or folder_path in ["/", "Home", "/Home"]):
            logger.info(f"Skipping creation of root container '{folder_name}' at '{folder_path}'")
            return False

        # Ensure folder_path is properly formatted
        if not folder_path or folder_path in ["/", "Home", "/Home"]:
            folder_path = "/Home"
            path_query = {"$in": ["/Home", "/"]}
        else:
            path_query = folder_path

        # Log the parameters for debugging
        logger.info(f"add_folder called with folder_name='{folder_name}', folder_path='{folder_path}', owner_id='{owner_id}'")
            
        # Check if folder already exists (ignoring trashed folders)
        query = {"file_name": folder_name, "file_path": path_query, "file_type": "folder", "trashed": {"$ne": True}}
        # Include owner_id in query if provided
        if owner_id:
            query["owner_id"] = owner_id
        elif "owner_id" not in query:
            query["owner_id"] = {"$exists": False}
            
        existing = self.find_one(query)
        if existing:
            logger.info(f"Folder '{folder_name}' already exists at path '{folder_path}'")
            return False
            
        # Generate a unique ID for the folder
        import hashlib
        folder_unique_id = f"folder_{hashlib.md5(f'{folder_path}/{folder_name}'.encode()).hexdigest()}"
            
        # Insert folder entry
        folder_doc = {
            "chat_id": 0,  # System-created folder
            "message_id": 0,  # System-created folder
            "thumbnail": None,
            "file_type": "folder",
            "file_unique_id": folder_unique_id,
            "file_size": 0,
            "file_name": folder_name,
            "file_caption": folder_name,
            "file_path": folder_path,
            "modified_date": datetime.now(timezone.utc).isoformat()  # Set current time for folder creation
        }
        
        # Add owner_id if provided
        if owner_id:
            folder_doc["owner_id"] = owner_id
            
        if folder_path.startswith("/Vault") or folder_path == "Vault":
            folder_doc["is_vault"] = True
            
        logger.info(f"Inserting folder document: {folder_doc}")
        self.insert_one(folder_doc)
        return True

    def create_default_folders(self, owner_id: str = None):
        """Create default folders for a user when they log in"""
        default_folders = ["Images", "Documents", "Videos", "Audio", "Voice Messages"]
        created_folders = []
        
        for folder_name in default_folders:
            if self.add_folder(folder_name, "/Home", owner_id):
                created_folders.append(folder_name)
                
        return created_folders

    def create_folder_path(self, full_path: str, owner_id: str = None):
        """Recursively create folder structure for a given path"""
        logger.info(f"create_folder_path called with full_path='{full_path}', owner_id='{owner_id}'")
        
        full_path = full_path.rstrip('/')
        if not full_path or full_path in ['/', '/Home', 'Home', '/Vault', 'Vault', '/inbox', 'inbox', '/Telegram Inbox', 'Telegram Inbox']:
            logger.info("Root container path, returning True")
            return True
            
        path_parts = [p for p in full_path.lstrip('/').split('/') if p]
        if not path_parts:
            return True

        # Check if starting from known root container
        if path_parts[0] in ["Home", "Vault", "inbox", "Telegram Inbox"]:
            current_path = f"/{path_parts[0]}"
            sub_parts = path_parts[1:]
        else:
            current_path = "/Home"
            sub_parts = path_parts
        
        for folder_name in sub_parts:
            logger.info(f"Creating folder '{folder_name}' at path '{current_path}'")
            self.add_folder(folder_name, current_path, owner_id)
            if current_path == "/":
                current_path = f"/{folder_name}"
            else:
                current_path = f"{current_path}/{folder_name}"
            logger.info(f"Updated current_path to '{current_path}'")
                    
        return True

    def get_all_files(self, owner_id: str = None):
        # Filter by owner_id if provided (exclude trashed by default)
        query = {"trashed": {"$ne": True}}
        if owner_id:
            query["owner_id"] = owner_id
        
        files = self.find(query)
        return [FileData(
            id=file.get("_id"), 
            chat_id=file.get("chat_id"), 
            message_id=file.get("message_id"), 
            file_type=file.get("file_type"),
            thumbnail=file.get("thumbnail"), 
            file_unique_id=file.get("file_unique_id"), 
            file_size=file.get("file_size"), 
            file_name=file.get("file_name"), 
            file_caption=file.get("file_caption"),
            file_path=file.get("file_path", "/"),  # Default to root if not set
            owner_id=file.get("owner_id"),
            modified_date=file.get("modified_date"),
            is_split=file.get("is_split", False),
            total_parts=file.get("total_parts", 1),
            part_size=file.get("part_size"),
            parts=file.get("parts"),
            starred=bool(file.get("starred", False)),
            trashed=bool(file.get("trashed", False)),
            trashed_at=file.get("trashed_at"),
            original_path=file.get("original_path"),
            is_vault=bool(file.get("is_vault", False))
        ) for file in files]
    
    def get_files_by_path(
        self,
        path: str = "/",
        owner_id: str = None,
        page: int = None,
        page_size: int = None,
        sort_by: str = None,
        sort_order: str = None,
        folders_first: bool = True,
        q: str = None,
        kind: str = None,
        under: str = None,
        album_ids: list = None,
        device_folder: str = None
    ):
        """Get files and folders for a specific path with optional pagination and sorting.

        With q, path is ignored: it finds names containing q (any case) in all of the owner's
        folders, leaving out Trash and the Private Vault.

        Photos (path=all): [album_ids] only those files (an album: archived ones show in it too);
        [device_folder] only photos backed up from that phone folder ("" for those from none). A
        folder listing takes [device_folder] too (the old phone backup's folders, see photo_library).
        """
        def device_rule(name):
            return {"$in": [None, ""]} if name == "" else name
        # Build query with owner filter
        def build_query(base_query):
            if owner_id:
                base_query["owner_id"] = owner_id
            return base_query
        
        # Photos' Videos and Recently added: the timeline's photos and videos (only videos for
        # Videos), sorted by the caller (Recently added by when they were added: sort_by=added)
        photos_view = path if path in ("photos/videos", "photos/recent") else None
        if photos_view:
            path, kind = "all", "media"

        search = (q or "").strip()
        if search:
            import re
            query = build_query({
                "file_name": {"$regex": re.escape(search), "$options": "i"},
                "trashed": {"$ne": True},
                "is_vault": {"$ne": True},
                "file_path": {"$not": {"$regex": "^/?Vault"}},
            })
        # Vault path (Root)
        elif path in ["vault", "/vault", "/Vault", "Vault"]:
            query = build_query({"file_path": {"$in": ["/Vault", "Vault"]}, "trashed": {"$ne": True}})
        # Vault subfolders
        elif path.startswith("/Vault/") or path.startswith("Vault/"):
            query = build_query({"file_path": path, "trashed": {"$ne": True}})
        # Trash path
        elif path in ["trash", "/trash", "/Home/Trash", "Trash", "/Trash"]:
            query = build_query({"trashed": True, "is_vault": {"$ne": True}, "file_path": {"$not": {"$regex": "^/?Vault"}}})
        # Starred path
        elif path in ["starred", "/starred", "/Home/Starred", "Starred", "/Starred"]:
            query = build_query({"starred": True, "trashed": {"$ne": True}, "is_vault": {"$ne": True}, "file_path": {"$not": {"$regex": "^/?Vault"}}})
        # Photos' Archive: photos and videos hidden from the timeline
        elif path in ["archive", "/archive", "/Home/Archive", "Archive", "/Archive"]:
            query = build_query({"archived": True, **_IN_PHOTOS})
        # Photos' own Favourites (not Files' Starred)
        elif path == "photos/favorites":
            query = build_query({"photo_favorite": True, **_IN_PHOTOS, "$or": _MEDIA})
        # Photos' Locked folder (the route lets it through only while it's unlocked with its PIN)
        elif path == "photos/locked":
            query = build_query({"photo_locked": True, "trashed": {"$ne": True}, "photo_removed": {"$ne": True}, "$or": _MEDIA})
        # Photos' own Trash: what was deleted in Photos (its files stay in Files)
        elif path == "photos/trash":
            _expire_photos_trash(self, owner_id)
            query = build_query({**_IN_PHOTOS, "photo_trashed": True, "$or": _MEDIA})
        # Telegram Inbox path
        elif path in ["inbox", "/inbox", "Telegram Inbox", "/Telegram Inbox", "/Home/Telegram Inbox", "inbox/"]:
            query = build_query({"file_path": "/Telegram Inbox", "trashed": {"$ne": True}, "is_vault": {"$ne": True}})
        # Special case: fetch all files (for virtual folders like Images, Documents, etc.)
        elif path == "all":
            # Get all files except folders
            query = build_query({"file_type": {"$ne": "folder"}, "trashed": {"$ne": True}, "is_vault": {"$ne": True}, "file_path": {"$not": {"$regex": "^/?Vault"}}})
            # Only inside one folder and its subfolders (the Photos timeline shows the phone backup folder)
            folder = "/" + (under or "").strip().strip("/")
            if under and folder.startswith("/Home"):
                import re
                query["file_path"] = {"$regex": f"^{re.escape(folder)}(/|$)"}
            if album_ids is not None:
                from bson import ObjectId
                query["_id"] = {"$in": [ObjectId(i) for i in album_ids if ObjectId.is_valid(str(i))]}
            if device_folder is not None:
                query["device_folder"] = device_rule(device_folder)
            # One kind only (the app's Videos / Photos / Music / Documents): by stored type or extension,
            # since some uploads (e.g. over WebDAV) are stored as "document" whatever they are
            kind_rule = KIND_FILTERS.get((kind or "").lower())
            if (kind or "").lower() == "media":
                # Photos and videos together (the app's Photos timeline); archived ones and those
                # deleted in Photos stay out
                query["archived"] = {"$ne": True}
                query["photo_trashed"] = {"$ne": True}
                query["photo_removed"] = {"$ne": True}
                query["$or"] = _MEDIA
                if album_ids is not None:
                    del query["archived"]  # an album shows its archived photos too (as Google Photos)
                if photos_view == "photos/videos":
                    rule = KIND_FILTERS["video"]
                    query["$or"] = [{"file_type": rule[0]}, {"file_name": {"$regex": rule[1], "$options": "i"}}]
            elif kind_rule and kind_rule[0] == "document":
                # "document" is also what everything unrecognised is stored as (apk, zip…), so
                # documents are matched by extension only
                query["file_name"] = {"$regex": kind_rule[1], "$options": "i"}
            elif kind_rule:
                query["$or"] = [{"file_type": kind_rule[0]}, {"file_name": {"$regex": kind_rule[1], "$options": "i"}}]
        # For root path, get files with path="/" and folders with path="/"
        elif path in ["/", "Home", "/Home"]:
            # Get root-level files and folders (support both /Home and /)
            query = build_query({"file_path": {"$in": ["/Home", "/"]}, "trashed": {"$ne": True}, "is_vault": {"$ne": True}})
        else:
            # Normalize path if client passed a virtual Starred prefix (e.g. /Home/Starred/My Drive -> /Home/My Drive)
            clean_path = path
            for prefix in ["/Home/Starred/", "/Starred/", "Starred/", "Home/Starred/"]:
                if clean_path.startswith(prefix):
                    clean_path = "/Home/" + clean_path[len(prefix):]
                    break

            # Get files and folders in the specified folder
            base_query = {"file_path": clean_path, "trashed": {"$ne": True}, "is_vault": {"$ne": True}}
            if device_folder is not None:
                base_query["device_folder"] = device_rule(device_folder)
            query = build_query(base_query)
            logger.info(f"Executing file query: {query}")

        def to_file_data(file_dict):
            return FileData(
                id=file_dict.get("_id"), 
                chat_id=file_dict.get("chat_id"), 
                message_id=file_dict.get("message_id"), 
                file_type=file_dict.get("file_type"),
                thumbnail=file_dict.get("thumbnail"), 
                file_unique_id=file_dict.get("file_unique_id"), 
                file_size=file_dict.get("file_size"), 
                file_name=file_dict.get("file_name"), 
                file_caption=file_dict.get("file_caption"),
                file_path=file_dict.get("file_path", "/"),
                owner_id=file_dict.get("owner_id"),
                modified_date=file_dict.get("modified_date"),
                is_split=file_dict.get("is_split", False),
                total_parts=file_dict.get("total_parts", 1),
                part_size=file_dict.get("part_size"),
                parts=file_dict.get("parts"),
                starred=bool(file_dict.get("starred", False)),
                trashed=bool(file_dict.get("trashed", False)),
                trashed_at=file_dict.get("trashed_at"),
                original_path=file_dict.get("original_path"),
                is_vault=bool(file_dict.get("is_vault", False)),
                taken_at=file_dict.get("taken_at"),
                protected=bool(file_dict.get("protected", False)),
                color=file_dict.get("color"),
                archived=bool(file_dict.get("archived", False)),
                photo_favorite=bool(file_dict.get("photo_favorite", False)),
                photo_trashed=bool(file_dict.get("photo_trashed", False)),
                photo_trashed_at=file_dict.get("photo_trashed_at"),
                photo_locked=bool(file_dict.get("photo_locked", False)),
                caption=file_dict.get("caption"),
                place=file_dict.get("place"),
                latitude=file_dict.get("latitude"),
                longitude=file_dict.get("longitude"),
                duration=file_dict.get("duration"),
                device_folder=file_dict.get("device_folder"),
            )

        if page is not None or page_size is not None:
            p = max(1, int(page or 1))
            ps = max(1, min(500, int(page_size or 50)))
            skip = (p - 1) * ps

            field_map = {
                "name": "file_name",
                "file_name": "file_name",
                "date": "modified_date",
                "modified_date": "modified_date",
                "size": "file_size",
                "file_size": "file_size",
                # When it was added to TeleStore (Photos' Recently added): the id is made then
                "added": "_id",
            }
            target_field = field_map.get(sort_by, "modified_date")
            target_dir = 1 if (sort_order in (1, "1", "asc", "ASC")) else -1

            total_items = self.count_documents(query)

            pipeline = [{"$match": query}]
            if sort_by == "taken":
                # When it was taken, else when it was uploaded
                pipeline.append({"$addFields": {"sort_date": {"$ifNull": ["$taken_at", "$modified_date"]}}})
                target_field = "sort_date"
            if folders_first:
                pipeline.append({
                    "$addFields": {
                        "is_folder": {"$cond": [{"$eq": ["$file_type", "folder"]}, 1, 0]}
                    }
                })
                pipeline.append({
                    "$sort": {
                        "is_folder": -1,
                        target_field: target_dir
                    }
                })
            else:
                pipeline.append({
                    "$sort": {
                        target_field: target_dir
                    }
                })

            pipeline.append({"$skip": skip})
            pipeline.append({"$limit": ps})

            all_items = list(self.aggregate(pipeline))
            return [to_file_data(f) for f in all_items], total_items
        else:
            all_items = list(self.find(query))
            return [to_file_data(f) for f in all_items]
    
    def create_folder(self, folder_name: str, current_path: str = "/", owner_id: str = None):
        """Create a folder entry in the database"""
        if not current_path or current_path in ["/", "Home", "/Home"]:
            folder_path = "/Home"
        else:
            folder_path = current_path
        
        return self.add_folder(folder_name, folder_path, owner_id)

    def get_file_by_unique_id(self, file_unique_id: str, owner_id: str = None):
        """Get a file by its unique ID"""
        # Build query with owner filter
        query = {"file_unique_id": file_unique_id}
        if owner_id:
            query["owner_id"] = owner_id
            
        file_data = self.find_one(query)
        if not file_data:
            return None
        
        return FileData(
            id=file_data.get("_id"), 
            chat_id=file_data.get("chat_id"), 
            message_id=file_data.get("message_id"), 
            file_type=file_data.get("file_type"),
            thumbnail=file_data.get("thumbnail"), 
            file_unique_id=file_data.get("file_unique_id"), 
            file_size=file_data.get("file_size"), 
            file_name=file_data.get("file_name"), 
            file_caption=file_data.get("file_caption"),
            file_path=file_data.get("file_path", "/"),
            owner_id=file_data.get("owner_id"),
            modified_date=file_data.get("modified_date"),
            is_split=file_data.get("is_split", False),
            total_parts=file_data.get("total_parts", 1),
            part_size=file_data.get("part_size"),
            parts=file_data.get("parts")
        )

    def check_file_owner(self, file_id: str, owner_id: str) -> bool:
        """Check if a user owns a file or folder"""
        from bson import ObjectId
        
        # Build query with owner filter
        query = {"_id": ObjectId(file_id), "owner_id": owner_id}
        file_data = self.find_one(query)
        return file_data is not None
    
    def check_file_owner_by_unique_id(self, file_unique_id: str, owner_id: str) -> bool:
        """Check if a user owns a file or folder by its unique ID"""
        # Build query with owner filter
        query = {"file_unique_id": file_unique_id, "owner_id": owner_id}
        file_data = self.find_one(query)
        return file_data is not None
    
    def rename_file(self, file_id: str, new_name: str, owner_id: str = None) -> bool:
        """Rename a file or folder"""
        from bson import ObjectId
        
        # Build query with owner filter
        query = {"_id": ObjectId(file_id)}
        if owner_id:
            query["owner_id"] = owner_id
            
        # Find the file/folder by ID
        file_data = self.find_one(query)
        if not file_data:
            return False
            
        # Update the file/folder name and modified date
        result = self.update_one(
            query,
            {"$set": {"file_name": new_name, "modified_date": datetime.now(timezone.utc).isoformat()}}
        )
        
        # If this is a folder, we need to update the paths of all contained files
        if file_data.get("file_type") == "folder":
            old_path = file_data.get("file_path", "/")
            folder_name = file_data.get("file_name", "")
            
            # Construct the old full path and new full path
            # The folder's full path is its parent path + "/" + folder name
            if old_path == "/":
                old_full_path = f"/{folder_name}"
            else:
                old_full_path = f"{old_path}/{folder_name}"
                
            # For the new path, we keep the same parent path but change the folder name
            if old_path == "/":
                new_full_path = f"/{new_name}"
            else:
                new_full_path = f"{old_path}/{new_name}"
            
            # Update all files that are directly in this folder (with owner filter)
            folder_update_query = {"file_path": old_full_path}
            if owner_id:
                folder_update_query["owner_id"] = owner_id
                
            self.update_many(
                folder_update_query,
                {"$set": {"file_path": new_full_path, "modified_date": datetime.now(timezone.utc).isoformat()}}
            )
            
            # Update files in subfolders (paths that start with old_full_path + "/")
            import re
            regex_pattern = f"^{re.escape(old_full_path)}/"
            
            # Find all files with paths starting with old_full_path + "/" (with owner filter)
            subfolder_query = {"file_path": {"$regex": regex_pattern}}
            if owner_id:
                subfolder_query["owner_id"] = owner_id
                
            subfolder_files = self.find(subfolder_query)
            for file in subfolder_files:
                new_file_path = file["file_path"].replace(old_full_path, new_full_path, 1)
                self.update_one(
                    {"_id": file["_id"]},
                    {"$set": {"file_path": new_file_path, "modified_date": datetime.now(timezone.utc).isoformat()}}
                )
        
        return result.modified_count > 0

    def toggle_star(self, file_id: str, owner_id: str = None, starred: bool = None) -> bool:
        """Toggle or set starred status for a file or folder"""
        from bson import ObjectId
        query = {"_id": ObjectId(file_id)}
        if owner_id:
            query["owner_id"] = owner_id
        doc = self.find_one(query)
        if not doc:
            return False
        
        new_starred = starred if starred is not None else not doc.get("starred", False)
        self.update_one(query, {"$set": {"starred": new_starred}})
        return new_starred

    def move_to_trash(self, file_id: str, owner_id: str = None) -> bool:
        """Soft delete a file or folder into trash"""
        from bson import ObjectId
        query = {"_id": ObjectId(file_id)}
        if owner_id:
            query["owner_id"] = owner_id
        doc = self.find_one(query)
        if not doc:
            return False
        
        now = datetime.now(timezone.utc).isoformat()
        orig_path = doc.get("file_path", "/")
        self.update_one(query, {
            "$set": {
                "trashed": True,
                "trashed_at": now,
                "original_path": orig_path
            }
        })

        # If it's a folder, also trash all contents
        if doc.get("file_type") == "folder":
            folder_name = (doc.get("file_name") or "").strip()
            # Safety check: Never allow trashing root containers or system folders
            if folder_name.lower() in ["home", "root", "trash", "starred", "vault", "inbox", "telegram inbox"] and orig_path in ["/", "/Home", "Home", ""]:
                return False
            
            if orig_path in ["/", ""]:
                f_full = f"/{folder_name}"
            else:
                f_full = f"{orig_path.rstrip('/')}/{folder_name}"
            
            if f_full in ["/", "/Home", "Home", "/Vault", "Vault", "/inbox", "inbox", "/Telegram Inbox", "Telegram Inbox", ""]:
                return False
            
            import re
            content_query = {
                "$or": [
                    {"file_path": f_full},
                    {"file_path": {"$regex": f"^{re.escape(f_full)}/"}}
                ]
            }
            if owner_id:
                content_query["owner_id"] = owner_id
            
            # Store original path and mark trashed
            self.update_many(content_query, {
                "$set": {
                    "trashed": True,
                    "trashed_at": now
                }
            })
        return True

    def unreferenced_messages(self, messages: dict) -> dict:
        """Of {chat_id: {message_id, ...}} about to be deleted from Telegram, the ones no remaining
        record still points to. Copies share the original's messages (copying never re-uploads), so
        deleting one copy for good must not delete the data the other copy plays from.
        Call after the deleted records are gone from the database."""
        free = {}
        for chat_id, message_ids in messages.items():
            ids = [m for m in message_ids if m]
            if not ids:
                continue
            used = set()
            for doc in self.find({"chat_id": chat_id, "$or": [{"message_id": {"$in": ids}}, {"parts.message_id": {"$in": ids}}]},
                                 {"message_id": 1, "parts.message_id": 1}):
                used.add(doc.get("message_id"))
                used.update(p.get("message_id") for p in (doc.get("parts") or []))
            left = set(ids) - used
            if left:
                free[chat_id] = left
        return free

    def mark_split_files(self) -> int:
        """Marks records that list several Telegram parts as multi-part (is_split, total_parts,
        part_size), as add_multipart_file does. WebDAV uploads were saved without it, so ZIP
        downloads and "Delete forever" treated a 5 GB file as one 1.95 GB message. Safe to repeat."""
        result = self.update_many(
            {"parts.1": {"$exists": True}, "is_split": {"$ne": True}},
            [{"$set": {"is_split": True, "total_parts": {"$size": "$parts"},
                       "part_size": {"$arrayElemAt": ["$parts.part_size", 0]}}}],
        )
        return result.modified_count

    def is_trashed_folder_path(self, full_path: str, owner_id: str = None) -> bool:
        """Whether full_path (e.g. /Home/Old/Pics) names a folder that is in Trash."""
        clean = "/" + (full_path or "").strip().strip("/")
        if clean.count("/") < 1 or clean in ("/", "/Home"):
            return False
        parent, name = clean.rsplit("/", 1)
        query = {"file_type": "folder", "file_name": name, "file_path": {"$in": [parent or "/", parent + "/"]}, "trashed": True}
        if owner_id:
            query["owner_id"] = owner_id
        return self.find_one(query) is not None

    def restore_from_trash(self, file_id: str, owner_id: str = None) -> bool:
        """Restore a file or folder from trash back to active explorer"""
        from bson import ObjectId
        query = {"_id": ObjectId(file_id)}
        if owner_id:
            query["owner_id"] = owner_id
        doc = self.find_one(query)
        if not doc:
            return False
        
        self.update_one(query, {
            "$set": {"trashed": False},
            "$unset": {"trashed_at": ""}
        })

        # If folder, also restore sub-items
        if doc.get("file_type") == "folder":
            folder_name = doc.get("file_name", "")
            orig_path = doc.get("original_path") or doc.get("file_path", "/")
            if orig_path in ["/", "/Home", "Home"]:
                f_full = f"/Home/{folder_name}"
            else:
                f_full = f"{orig_path.rstrip('/')}/{folder_name}"
            
            import re
            content_query = {
                "$or": [
                    {"file_path": f_full},
                    {"file_path": {"$regex": f"^{re.escape(f_full)}/"}}
                ]
            }
            if owner_id:
                content_query["owner_id"] = owner_id
            
            self.update_many(content_query, {
                "$set": {"trashed": False},
                "$unset": {"trashed_at": ""}
            })
        return True

    def used_bytes(self, owner_id: str) -> int:
        """Total size of an owner's files (Trash included: it still takes space). One small sum."""
        rows = list(self.aggregate([
            {"$match": {"owner_id": owner_id, "file_type": {"$ne": "folder"}}},
            {"$group": {"_id": None, "bytes": {"$sum": {"$ifNull": ["$file_size", 0]}}}},
        ]))
        return int(rows[0]["bytes"]) if rows else 0

    def get_storage_analytics(self, owner_id: str = None) -> dict:
        """Total storage used, breakdown by category, counts and the largest files.

        One aggregation in MongoDB, so the server never loads every file record into memory.
        """
        query = {"owner_id": owner_id} if owner_id else {}
        try:
            result = next(self.aggregate(_storage_pipeline(query)), None) or {}
        except Exception as e:
            logger.warning(f"Storage aggregation unavailable, summing in Python instead: {e}")
            return self._summarize_storage(self.find(query))
        return _shape_storage_result(result)

    @staticmethod
    def _summarize_storage(all_items) -> dict:
        """Storage totals computed in Python, item by item.

        Used when the database cannot run the aggregation (and as the reference the
        aggregation is tested against).
        """
        total_bytes = 0
        trash_bytes = 0
        trash_count = 0
        starred_count = 0
        total_files = 0
        total_folders = 0

        categories = {
            "video": {"count": 0, "bytes": 0},
            "audio": {"count": 0, "bytes": 0},
            "photo": {"count": 0, "bytes": 0},
            "document": {"count": 0, "bytes": 0},
            "archive": {"count": 0, "bytes": 0},
            "other": {"count": 0, "bytes": 0}
        }

        active_files = []

        archive_exts = {'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'}
        video_exts = {'mp4', 'mkv', 'avi', 'mov', 'webm', 'flv', 'wmv', 'm4v', '3gp', 'ts'}
        photo_exts = {'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'heic'}
        audio_exts = {'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus', 'wma'}
        doc_exts = {'pdf', 'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'xlsb', 'ppt', 'pptx', 'txt', 'csv', 'tsv', 'ods', 'epub'}

        for item in all_items:
            is_trashed = bool(item.get("trashed", False))
            is_starred = bool(item.get("starred", False))
            f_type = item.get("file_type")
            f_size = int(item.get("file_size") or 0)
            f_name = item.get("file_name", "") or ""
            ext = f_name.split(".")[-1].lower() if "." in f_name else ""

            if is_starred and not is_trashed:
                starred_count += 1

            if is_trashed:
                trash_count += 1
                trash_bytes += f_size
                continue

            if f_type == "folder":
                total_folders += 1
                continue

            total_files += 1
            total_bytes += f_size
            # Vault files count toward totals but are never listed by name outside the vault
            f_path = str(item.get("file_path") or "")
            if not (item.get("is_vault") or f_path == "/Vault" or f_path.startswith("/Vault/")):
                active_files.append(item)

            if f_type == "video" or ext in video_exts:
                categories["video"]["count"] += 1
                categories["video"]["bytes"] += f_size
            elif f_type in ["audio", "voice"] or ext in audio_exts:
                categories["audio"]["count"] += 1
                categories["audio"]["bytes"] += f_size
            elif f_type == "photo" or ext in photo_exts:
                categories["photo"]["count"] += 1
                categories["photo"]["bytes"] += f_size
            elif ext in archive_exts:
                categories["archive"]["count"] += 1
                categories["archive"]["bytes"] += f_size
            elif f_type == "document" or ext in doc_exts:
                categories["document"]["count"] += 1
                categories["document"]["bytes"] += f_size
            else:
                categories["other"]["count"] += 1
                categories["other"]["bytes"] += f_size

        # Top 10 largest files
        active_files.sort(key=lambda x: int(x.get("file_size") or 0), reverse=True)
        largest_files = [
            {
                "id": str(f.get("_id")),
                "file_unique_id": f.get("file_unique_id"),
                "file_name": f.get("file_name"),
                "file_size": int(f.get("file_size") or 0),
                "file_type": f.get("file_type"),
                "file_path": f.get("file_path"),
                "thumbnail": f.get("thumbnail"),
                "modified_date": f.get("modified_date")
            }
            for f in active_files[:10]
        ]

        return {
            "total_bytes": total_bytes,
            "total_files": total_files,
            "total_folders": total_folders,
            "trash_bytes": trash_bytes,
            "trash_count": trash_count,
            "starred_count": starred_count,
            "by_category": categories,
            "largest_files": largest_files
        }


# ── Storage analytics aggregation ─────────────────────────────────────────────
_STORAGE_EXTS = {
    "archive": ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'],
    "video": ['mp4', 'mkv', 'avi', 'mov', 'webm', 'flv', 'wmv', 'm4v', '3gp', 'ts'],
    "photo": ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'heic'],
    "audio": ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus', 'wma'],
    "document": ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'xlsb', 'ppt', 'pptx', 'txt', 'csv', 'tsv', 'ods', 'epub'],
}
_STORAGE_CATEGORIES = ["video", "audio", "photo", "document", "archive", "other"]


def _storage_pipeline(match: dict) -> list:
    """Same rules as Files._summarize_storage, expressed as one MongoDB aggregation."""
    size = {"$convert": {"input": {"$ifNull": ["$file_size", 0]}, "to": "long", "onError": 0, "onNull": 0}}
    name_parts = {"$split": [{"$ifNull": ["$file_name", ""]}, "."]}
    ext = {"$cond": [{"$gt": [{"$size": name_parts}, 1]}, {"$toLower": {"$arrayElemAt": [name_parts, -1]}}, ""]}
    trashed = {"$eq": ["$trashed", True]}
    is_folder = {"$eq": ["$file_type", "folder"]}
    category = {"$switch": {"branches": [
        {"case": {"$or": [{"$eq": ["$file_type", "video"]}, {"$in": ["$_ext", _STORAGE_EXTS["video"]]}]}, "then": "video"},
        {"case": {"$or": [{"$in": ["$file_type", ["audio", "voice"]]}, {"$in": ["$_ext", _STORAGE_EXTS["audio"]]}]}, "then": "audio"},
        {"case": {"$or": [{"$eq": ["$file_type", "photo"]}, {"$in": ["$_ext", _STORAGE_EXTS["photo"]]}]}, "then": "photo"},
        {"case": {"$in": ["$_ext", _STORAGE_EXTS["archive"]]}, "then": "archive"},
        {"case": {"$or": [{"$eq": ["$file_type", "document"]}, {"$in": ["$_ext", _STORAGE_EXTS["document"]]}]}, "then": "document"},
    ], "default": "other"}}
    active_files = {"$match": {"trashed": {"$ne": True}, "file_type": {"$ne": "folder"}}}
    return [
        {"$match": match},
        {"$addFields": {"_size": size}},
        {"$facet": {
            "totals": [{"$group": {
                "_id": None,
                "trash_count": {"$sum": {"$cond": [trashed, 1, 0]}},
                "trash_bytes": {"$sum": {"$cond": [trashed, "$_size", 0]}},
                "starred_count": {"$sum": {"$cond": [{"$and": [{"$eq": ["$starred", True]}, {"$not": [trashed]}]}, 1, 0]}},
                "total_folders": {"$sum": {"$cond": [{"$and": [is_folder, {"$not": [trashed]}]}, 1, 0]}},
                "total_files": {"$sum": {"$cond": [{"$or": [is_folder, trashed]}, 0, 1]}},
                "total_bytes": {"$sum": {"$cond": [{"$or": [is_folder, trashed]}, 0, "$_size"]}},
            }}],
            "categories": [
                active_files,
                {"$addFields": {"_ext": ext}},
                {"$group": {"_id": category, "count": {"$sum": 1}, "bytes": {"$sum": "$_size"}}},
            ],
            # Vault files count toward the totals above but are never listed by name
            "largest": [
                active_files,
                {"$match": {"is_vault": {"$ne": True}, "file_path": {"$not": {"$regex": "^/Vault(/|$)"}}}},
                {"$sort": {"_size": -1}},
                {"$limit": 10},
                {"$project": {"file_unique_id": 1, "file_name": 1, "_size": 1, "file_type": 1, "file_path": 1, "thumbnail": 1, "modified_date": 1}},
            ],
        }},
    ]


def _shape_storage_result(result: dict) -> dict:
    totals = (result.get("totals") or [{}])[0]
    categories = {key: {"count": 0, "bytes": 0} for key in _STORAGE_CATEGORIES}
    for row in result.get("categories") or []:
        categories[row["_id"]] = {"count": int(row.get("count", 0)), "bytes": int(row.get("bytes", 0))}
    largest_files = [
        {
            "id": str(f.get("_id")),
            "file_unique_id": f.get("file_unique_id"),
            "file_name": f.get("file_name"),
            "file_size": int(f.get("_size") or 0),
            "file_type": f.get("file_type"),
            "file_path": f.get("file_path"),
            "thumbnail": f.get("thumbnail"),
            "modified_date": f.get("modified_date"),
        }
        for f in result.get("largest") or []
    ]
    return {
        "total_bytes": int(totals.get("total_bytes", 0)),
        "total_files": int(totals.get("total_files", 0)),
        "total_folders": int(totals.get("total_folders", 0)),
        "trash_bytes": int(totals.get("trash_bytes", 0)),
        "trash_count": int(totals.get("trash_count", 0)),
        "starred_count": int(totals.get("starred_count", 0)),
        "by_category": categories,
        "largest_files": largest_files,
    }
