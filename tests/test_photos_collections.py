"""Photos' own Favourites and Trash, separate from Files' Starred and Trash (like Google Photos and
Google Drive), and the views that show them as photos."""

from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

from bson import ObjectId

from telestore.api.app import app
from telestore.db.repositories.files import Files, favorites_from_stars
from telestore.security.credentials import User, require_auth


def query_for(path, **kw):
    """The database query a listing of [path] runs."""
    files = MagicMock()
    files.find.return_value = []
    Files.get_files_by_path(files, path=path, owner_id="42", **kw)
    return files.find.call_args.args[0], files


def test_favourites_are_photos_own_not_files_stars():
    query, _ = query_for("photos/favorites")
    assert query["photo_favorite"] is True and "starred" not in query
    assert query["photo_removed"] == {"$ne": True} and query["trashed"] == {"$ne": True}
    assert any("file_type" in rule for rule in query["$or"])  # photos and videos only


def test_photos_trash_shows_what_was_deleted_in_photos_and_expires_after_30_days():
    query, files = query_for("photos/trash")
    assert query["photo_trashed"] is True and query["trashed"] == {"$ne": True}
    expire = files.update_many.call_args.args
    assert expire[0]["photo_trashed"] is True and "$lt" in expire[0]["photo_trashed_at"]
    assert expire[1]["$set"] == {"photo_removed": True}


def test_the_timeline_leaves_out_photos_deleted_in_photos():
    query, _ = query_for("all", kind="media", under="/Home/Phone Backup")
    assert query["photo_trashed"] == {"$ne": True} and query["photo_removed"] == {"$ne": True}
    assert query["archived"] == {"$ne": True}


def test_files_listings_ignore_photos_flags():
    query, _ = query_for("/Home/Phone Backup/Camera")
    assert not any(k.startswith("photo_") for k in query)


def test_starred_photos_become_favourites_once():
    files, settings = MagicMock(), MagicMock()
    settings.find_one.return_value = None
    files.update_many.return_value.modified_count = 12
    assert favorites_from_stars(files, settings) == 12
    assert files.update_many.call_args.args[1] == {"$set": {"photo_favorite": True}}
    settings.find_one.return_value = {"done": ["photo_favorites"]}
    assert favorites_from_stars(files, settings) == 0


class TestApi:
    def setup_method(self):
        app.dependency_overrides[require_auth] = lambda: User(username="bob", telegram_user_id=42)

    def teardown_method(self):
        app.dependency_overrides.pop(require_auth, None)

    def test_the_phone_folder_can_be_set_later(self, client):
        doc = {"_id": ObjectId(), "owner_id": "42", "file_type": "photo"}
        with patch("telestore.api.routes.files.protection.database") as db:
            db.Files.find_one.return_value = doc
            res = client.post(f"/files/{doc['_id']}/photo-meta", json={"device_folder": " Camera "})
            assert res.json()["device_folder"] == "Camera"
            assert db.Files.update_one.call_args.args[1] == {"$set": {"device_folder": "Camera"}}
            client.post(f"/files/{doc['_id']}/photo-meta", json={"device_folder": "a/b"})
            assert db.Files.update_one.call_args.args[1] == {"$unset": {"device_folder": ""}}

    def test_favourite_and_photos_trash_on_one_photo(self, client):
        doc = {"_id": ObjectId(), "owner_id": "42", "file_type": "photo", "starred": False}
        with patch("telestore.api.routes.files.protection.database") as db:
            db.Files.find_one.return_value = doc
            res = client.post(f"/files/{doc['_id']}/photo-meta", json={"favorite": True, "trashed": True})
            update = db.Files.update_one.call_args.args[1]
        assert res.status_code == 200 and res.json()["favorite"] is True and res.json()["trashed"] is True
        assert update["$set"]["photo_favorite"] is True and update["$set"]["photo_trashed"] is True
        assert "starred" not in update["$set"] and "trashed" not in update["$set"]  # Files is untouched
        when = datetime.fromisoformat(update["$set"]["photo_trashed_at"])
        assert datetime.now(timezone.utc) - when < timedelta(minutes=1)

    def test_restore_and_delete_forever_from_photos(self, client):
        doc = {"_id": ObjectId(), "owner_id": "42", "file_type": "video", "photo_trashed": True}
        with patch("telestore.api.routes.files.protection.database") as db:
            db.Files.find_one.return_value = doc
            client.post(f"/files/{doc['_id']}/photo-meta", json={"trashed": False})
            assert db.Files.update_one.call_args.args[1] == {"$unset": {"photo_trashed": "", "photo_trashed_at": ""}}
            client.post(f"/files/{doc['_id']}/photo-meta", json={"removed": True})
            update = db.Files.update_one.call_args.args[1]
        assert update["$set"] == {"photo_removed": True} and "photo_trashed" in update["$unset"]

    def test_a_selection_changes_together_and_only_the_owners_photos(self, client):
        ids = [str(ObjectId()), str(ObjectId())]
        with patch("telestore.api.routes.files.protection.database") as db:
            db.Files.update_many.return_value.modified_count = 2
            res = client.post("/files/photos/batch", json={"file_ids": ids + ["not-an-id"], "favorite": False})
            flt, update = db.Files.update_many.call_args.args
        assert res.json() == {"changed": 2}
        assert flt["_id"] == {"$in": [ObjectId(i) for i in ids]} and sorted(flt["owner_id"]["$in"]) == ["42", "bob"]
        assert flt["file_type"] == {"$ne": "folder"} and update == {"$set": {"photo_favorite": False}}

    def test_an_empty_selection_is_refused(self, client):
        assert client.post("/files/photos/batch", json={"file_ids": [], "trashed": True}).status_code == 400
