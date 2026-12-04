"""Photos' Locked folder (its own PIN, hidden everywhere, separate from the Private Vault) and the
Collections lists Videos and Recently added."""

from unittest.mock import MagicMock, patch

import pytest
from bson import ObjectId

from telestore.api.app import app
from telestore.api.routes import photos_locked, vault
from telestore.db.repositories.files import Files
from telestore.security.attempt_limiter import pin_limiter
from telestore.security.credentials import User, require_auth


def query_for(path, **kw):
    files = MagicMock()
    files.find.return_value = []
    Files.get_files_by_path(files, path=path, owner_id="42", **kw)
    return files.find.call_args.args[0]


def test_locked_listing_is_only_locked_photos_and_videos():
    query = query_for("photos/locked")
    assert query["photo_locked"] is True and query["trashed"] == {"$ne": True}
    assert any("file_type" in rule for rule in query["$or"])


def test_videos_and_recently_added_are_the_timeline_photos():
    videos = query_for("photos/videos", under="/Home/Phone Backup")
    assert videos["is_vault"] == {"$ne": True} and videos["archived"] == {"$ne": True}
    assert videos["photo_trashed"] == {"$ne": True} and "Backup" in videos["file_path"]["$regex"]
    assert {"file_type": "video"} in videos["$or"] and {"file_type": "photo"} not in videos["$or"]
    recent = query_for("photos/recent", under="/Home/Phone Backup")
    assert {"file_type": {"$in": ["photo", "video"]}} in recent["$or"]


def test_recently_added_sorts_by_when_it_was_added():
    files = MagicMock()
    files.count_documents.return_value = 0
    files.aggregate.return_value = []
    Files.get_files_by_path(files, path="photos/recent", owner_id="42", page=1, page_size=50, sort_by="added", folders_first=False)
    sort = [stage for stage in files.aggregate.call_args.args[0] if "$sort" in stage][0]["$sort"]
    assert sort == {"_id": -1}


def test_files_listings_and_search_leave_locked_photos_out():
    # Locked photos are marked is_vault, which every Files view already leaves out
    for query in (query_for("/Home/Phone Backup/Camera"), query_for("all", kind="media"), query_for("/", q="IMG")):
        assert query["is_vault"] == {"$ne": True}


def test_an_unlocked_vault_still_hides_the_locked_folder():
    request = MagicMock()
    with patch.object(vault, "is_vault_unlocked", return_value=True):
        assert vault.hide_vault_unless_unlocked(request) == {"photo_locked": {"$ne": True}}


def test_the_vault_pin_never_opens_a_locked_photo():
    request = MagicMock()
    request.session = {"vault_unlocked": True, "vault_unlocked_at": 10**12}
    with patch.object(vault, "is_vault_unlocked", return_value=True):
        assert vault.can_open_private(request, {"is_vault": True, "photo_locked": True}) is False
        assert vault.can_open_private(request, {"is_vault": True}) is True


@pytest.fixture
def locked_db():
    coll = MagicMock()
    coll.find_one.return_value = None
    db = {"PhotosLocked": coll, "VaultConfig": MagicMock(find_one=MagicMock(return_value={"email": "me@example.com"}))}
    app.dependency_overrides[require_auth] = lambda: User(username="bob", telegram_user_id=42)
    pin_limiter.success("locked:42")
    with patch.object(photos_locked, "get_vault_db", return_value=db):
        yield coll
    app.dependency_overrides.pop(require_auth, None)


class TestApi:
    def test_set_up_then_unlock_with_its_own_pin(self, client, locked_db):
        assert client.get("/api/photos/locked/status").json()["is_setup"] is False
        assert client.post("/api/photos/locked/setup", json={"pin": "12a4"}).status_code == 400
        assert client.post("/api/photos/locked/setup", json={"pin": "1234"}).status_code == 200
        saved = locked_db.update_one.call_args.args[1]["$set"]
        assert "1234" not in str(saved) and saved["pin_hash"]
        locked_db.find_one.return_value = saved
        status = client.get("/api/photos/locked/status").json()
        assert status["is_setup"] and status["is_unlocked"] and status["can_reset"]

        client.post("/api/photos/locked/lock")
        assert client.get("/api/photos/locked/status").json()["is_unlocked"] is False
        assert client.post("/api/photos/locked/unlock", json={"pin": "9999"}).status_code == 401
        assert client.post("/api/photos/locked/unlock", json={"pin": "1234"}).status_code == 200
        assert client.get("/api/photos/locked/status").json()["is_unlocked"] is True

    def test_the_listing_needs_it_unlocked(self, client, locked_db):
        with patch("telestore.api.routes.files.browse.database"):
            assert client.get("/files", params={"path": "photos/locked"}).status_code == 403

    def test_moving_in_marks_it_hidden_and_moving_out_needs_the_pin(self, client, locked_db):
        locked_db.find_one.return_value = {"pin_salt": "00" * 16, "pin_hash": "x"}
        fid = str(ObjectId())
        with patch.object(photos_locked, "database") as db:
            db.Files.update_many.return_value.modified_count = 1
            res = client.post("/api/photos/locked/move", json={"file_ids": [fid], "locked": True})
            query, update = db.Files.update_many.call_args.args
        assert res.json()["changed"] == 1
        assert update["$set"]["is_vault"] is True and update["$set"]["photo_locked"] is True
        assert query["is_vault"] == {"$ne": True} and query["owner_id"] == {"$in": ["bob", "42"]} or query["owner_id"]["$in"]
        with patch.object(photos_locked, "database"):
            assert client.post("/api/photos/locked/move", json={"file_ids": [fid], "locked": False}).status_code == 403

    def test_moving_needs_a_pin_set_up(self, client, locked_db):
        res = client.post("/api/photos/locked/move", json={"file_ids": [str(ObjectId())], "locked": True})
        assert res.status_code == 404
