"""Photos' library and albums: one library folder, albums as lists of photos (a photo in many albums,
taken out of one and still in the library), phone folders kept on photos, the one-time move out of
/Home/Phone Backup, and apps not updated yet still backing up there.

The albums, the move and the API run against a real MongoDB when TEST_MONGO_URL is set (e.g. a
throwaway `docker run -p 27099:27017 mongo:7`); CI sets it.
"""

import os
from unittest.mock import MagicMock, patch

import pytest
from bson import ObjectId

from telestore.api.app import app
from telestore.db.repositories.files import Files
from telestore.security.credentials import User, require_auth
from telestore.services import photo_library as pl
from telestore.services.photo_library import LIBRARY, AlbumError, Albums


# ── Paths ──
def test_the_old_phone_backup_folders_are_recognised_in_any_case():
    assert pl.old_backup_folder("/Home/Phone Backup") == ""
    assert pl.old_backup_folder("/home/phone backup/Camera/") == "Camera"
    assert pl.old_backup_folder("/Home/Phone Backup/WhatsApp Images/sub") == "WhatsApp Images"
    assert pl.old_backup_folder("/Home/Phone Backups") is None
    assert pl.old_backup_folder("/Home/Movies") is None and pl.old_backup_folder(None) is None


def test_uploads_to_the_old_backup_go_into_the_library_keeping_the_phone_folder():
    assert pl.library_target("/Home/Phone Backup/Camera") == (LIBRARY, "Camera")
    assert pl.library_target("/Home/Phone Backup") == (LIBRARY, None)
    assert pl.library_target("/Home/Phone Backup/Uploads") == (LIBRARY, None)  # uploaded by hand
    assert pl.library_target("/Home/Movies") == ("/Home/Movies", None)


def test_an_old_apps_listings_read_the_library():
    assert pl.old_listing("/Home/Phone Backup/Camera") == {"path": LIBRARY, "device_folder": "Camera"}
    assert pl.old_listing("/Home/Phone Backup") == {"path": LIBRARY, "device_folder": None}
    assert pl.old_listing("/Home/Phone Backup/Uploads") == {"path": LIBRARY, "device_folder": ""}
    assert pl.old_listing("/Home/Movies") is None
    assert pl.old_under("/Home/Phone Backup") == LIBRARY and pl.old_under("/Home/X") == "/Home/X"


def test_phone_folder_names_are_cleaned():
    assert pl.device_folder_name("  Camera ") == "Camera"
    assert pl.device_folder_name("a/b") is None and pl.device_folder_name("") is None
    assert len(pl.device_folder_name("x" * 500)) == pl.MAX_NAME


# ── What a listing asks the database ──
def query_for(path, **kw):
    files = MagicMock()
    files.find.return_value = []
    Files.get_files_by_path(files, path=path, owner_id="42", **kw)
    return files.find.call_args.args[0]


def test_an_albums_listing_is_its_photos_archived_ones_too():
    a, b = ObjectId(), ObjectId()
    query = query_for("all", kind="media", album_ids=[str(a), str(b), "junk"])
    assert query["_id"] == {"$in": [a, b]}
    assert "archived" not in query and query["photo_trashed"] == {"$ne": True}


def test_a_phone_folders_listing_is_the_photos_from_it():
    assert query_for("all", kind="media", device_folder="Camera")["device_folder"] == "Camera"
    assert query_for("all", kind="media", device_folder="")["device_folder"] == {"$in": [None, ""]}
    assert query_for(LIBRARY, device_folder="Camera") == {
        "file_path": LIBRARY, "trashed": {"$ne": True}, "is_vault": {"$ne": True}, "device_folder": "Camera",
        "owner_id": "42"}
    assert "archived" in query_for("all", kind="media")  # the timeline still leaves archived ones out


# ── Apps not updated yet ──
class TestOldApps:
    def setup_method(self):
        app.dependency_overrides[require_auth] = lambda: User(username="bob", telegram_user_id=42)

    def teardown_method(self):
        app.dependency_overrides.pop(require_auth, None)

    def test_listing_an_old_backup_folder_lists_the_library_from_that_phone_folder(self, client):
        with patch("telestore.api.routes.files.browse.database") as db:
            db.Files.get_files_by_path.return_value = ([], 0)
            client.get("/files", params={"path": "/Home/Phone Backup/Camera", "page": 1, "page_size": 500})
            kw = db.Files.get_files_by_path.call_args.kwargs
            assert kw["path"] == LIBRARY and kw["device_folder"] == "Camera"
            client.get("/files", params={"path": "all", "kind": "media", "under": "/Home/Phone Backup",
                                         "page": 1, "page_size": 50})
            assert db.Files.get_files_by_path.call_args.kwargs["under"] == LIBRARY

    def test_making_the_old_folders_makes_the_library(self, client):
        with patch("telestore.api.routes.folders.database") as db:
            res = client.post("/folders/create-path", json={"fullPath": "/Home/Phone Backup/Camera"})
        assert res.status_code == 200
        db.Files.add_folder.assert_called_once_with(pl.LIBRARY_NAME, pl.LIBRARY_PARENT, "42")
        db.Files.create_folder_path.assert_not_called()

    def test_a_direct_upload_to_the_old_backup_goes_into_the_library(self):
        from telestore.api.routes.direct import PrepareRequest, _check
        with patch("telestore.api.routes.direct._storage_chat", return_value=-100):
            _, path, _, _ = _check(PrepareRequest(path="/Home/Phone Backup/Camera", filename="a.jpg", filesize=5),
                                   User(username="bob", telegram_user_id=42))
        assert path == LIBRARY

    def test_adding_to_an_album_by_moving_puts_it_in_the_library_and_the_album(self, client):
        fid = str(ObjectId())
        albums = MagicMock()
        with patch("telestore.api.routes.files.manage.database") as db, \
                patch("telestore.api.routes.photo_albums.albums_for", return_value=albums):
            db.Files.check_file_owner.return_value = True
            db.Files.is_trashed_folder_path.return_value = False
            db.Files.find_one.return_value = {"_id": ObjectId(fid), "file_type": "photo", "file_path": LIBRARY}
            res = client.post("/files/move", json={"file_id": fid, "target_path": "/Home/Phone Backup/Wardrobe"})
            assert res.status_code == 200
            assert db.Files.update_one.call_args.args[1] == {"$set": {"file_path": LIBRARY, "is_vault": False}}
        albums.add_by_name.assert_called_once_with("Wardrobe", [fid])


# ── With a real database ──
@pytest.fixture
def mongo():
    url = os.getenv("TEST_MONGO_URL")
    if not url:
        pytest.skip("TEST_MONGO_URL not set")
    from pymongo import MongoClient
    db = MongoClient(url, serverSelectionTimeoutMS=3000)["telestore_photo_library_test"]
    for name in ("Files", "PhotoAlbums", "ServerSettings"):
        db[name].drop()
    yield db
    for name in ("Files", "PhotoAlbums", "ServerSettings"):
        db[name].drop()


def photo(db, name, path=LIBRARY, owner="42", **extra):
    doc = {"file_name": name, "file_type": "photo", "file_path": path, "owner_id": owner, "file_size": 100,
           "modified_date": "2026-12-01T10:00:00+00:00", **extra}
    return str(db["Files"].insert_one(doc).inserted_id)


def test_a_photo_can_be_in_many_albums_and_leaving_one_keeps_it(mongo):
    a, b = photo(mongo, "a.jpg"), photo(mongo, "b.jpg")
    theirs = photo(mongo, "c.jpg", owner="99")
    albums = Albums(mongo["PhotoAlbums"], Files(mongo["Files"]), "42", ["bob", "42"])
    trip = albums.create("Trip", [a, theirs])  # someone else's photo isn't added
    assert trip["count"] == 1
    best = albums.create("Best", [a, b])
    assert albums.add(trip["id"], [a, b]) == 1  # a was in it already
    assert albums.remove(trip["id"], [a]) == 1
    assert albums.file_ids(trip["id"]) == [b] and albums.file_ids(best["id"]) == [a, b]
    assert mongo["Files"].count_documents({"file_path": LIBRARY}) == 3  # nothing moved or deleted
    with pytest.raises(AlbumError) as e:
        albums.create("trip")
    assert e.value.status == 409
    albums.rename(best["id"], "Favourite trip")
    albums.delete(trip["id"])
    assert [x["name"] for x in albums.list()] == ["Favourite trip"]
    with pytest.raises(AlbumError) as e:
        Albums(mongo["PhotoAlbums"], Files(mongo["Files"]), "99", ["99"]).add(best["id"], [theirs])
    assert e.value.status == 404  # not their album


def test_the_backup_learns_which_photos_the_library_has(mongo):
    photo(mongo, "IMG_1.jpg", file_size=100)
    photo(mongo, "IMG_2.jpg", file_size=100, trashed=True)
    photo(mongo, "IMG_3.jpg", path="/Home/Other", file_size=100)
    asked = [{"name": "IMG_1.jpg", "size": 100}, {"name": "IMG_1.jpg", "size": 101},
             {"name": "IMG_2.jpg", "size": 100}, {"name": "IMG_3.jpg", "size": 100}]
    assert pl.existing(mongo["Files"], ["42"], asked) == [True, False, False, False]


def test_the_old_phone_backup_moves_into_the_library_once(mongo):
    files = mongo["Files"]
    old = pl.OLD_BACKUP
    files.insert_many([
        {"file_name": "Phone Backup", "file_type": "folder", "file_path": "/Home", "owner_id": "42"},
        {"file_name": "Camera", "file_type": "folder", "file_path": old, "owner_id": "42"},
        {"file_name": "Indroda Nature Park", "file_type": "folder", "file_path": old, "owner_id": "42"},
        {"file_name": "Movies", "file_type": "folder", "file_path": "/Home", "owner_id": "42"},
    ])
    cam = [photo(mongo, f"IMG_{n}.jpg", path=f"{old}/Camera") for n in range(3)]
    park = photo(mongo, "park.jpg", path=f"{old}/Indroda Nature Park")
    upload = photo(mongo, "up.png", path=f"{old}/Uploads")
    binned = photo(mongo, "old.jpg", path=LIBRARY, trashed=True, original_path=f"{old}/Camera")
    elsewhere = photo(mongo, "film.jpg", path="/Home/Movies")
    made = []
    done = pl.migrate(files, mongo["PhotoAlbums"], mongo["ServerSettings"], made.append)
    assert done["moved"] == 6 and done["albums"] == 1 and done["folders_removed"] == 3
    by_id = {str(d["_id"]): d for d in files.find()}
    for i in cam + [park, upload]:
        assert by_id[i]["file_path"] == LIBRARY
    assert all(by_id[i]["device_folder"] == "Camera" for i in cam)
    assert "device_folder" not in by_id[park] and "device_folder" not in by_id[upload]
    assert by_id[binned]["original_path"] == LIBRARY and by_id[binned]["device_folder"] == "Camera"
    assert by_id[elsewhere]["file_path"] == "/Home/Movies"
    album = mongo["PhotoAlbums"].find_one()
    assert album["name"] == "Indroda Nature Park" and album["file_ids"] == [park]
    assert files.count_documents({"file_type": "folder"}) == 1  # Movies is left
    assert made == ["42"]
    assert pl.migrate(files, mongo["PhotoAlbums"], mongo["ServerSettings"], made.append) == {}  # once


class TestApi:
    @pytest.fixture(autouse=True)
    def signed_in(self, mongo):
        app.dependency_overrides[require_auth] = lambda: User(username="bob", telegram_user_id=42)
        files = Files(mongo["Files"])
        with patch("telestore.api.routes.photo_albums.albums_collection", return_value=mongo["PhotoAlbums"]), \
                patch("telestore.api.routes.photo_albums.database.Files", files), \
                patch("telestore.api.routes.files.browse.database.Files", files):
            yield mongo
        app.dependency_overrides.pop(require_auth, None)

    def test_round_trip(self, client, signed_in):
        db = signed_in
        a = photo(db, "a.jpg", device_folder="Camera", taken_at="2026-01-02T10:00:00")
        b = photo(db, "b.jpg", device_folder="Camera", taken_at="2026-05-02T10:00:00", archived=True)
        c = photo(db, "c.jpg", taken_at="2026-03-02T10:00:00")
        made = client.post("/photos/albums", json={"name": "Trip", "file_ids": [a]}).json()
        assert client.post(f"/photos/albums/{made['id']}/add", json={"file_ids": [b, c]}).json() == {"added": 2}
        listed = client.get("/photos/albums").json()
        album = listed["albums"][0]
        assert album["name"] == "Trip" and album["count"] == 3 and album["cover"]["id"] == b  # newest taken
        assert listed["folders"] == [{"name": "Camera", "count": 1, "cover": listed["folders"][0]["cover"]}]
        assert listed["folders"][0]["cover"]["id"] == a  # b is archived: not in the folder's album
        page = client.get("/files", params={"path": "all", "kind": "media", "album": made["id"], "page": 1,
                                            "page_size": 50, "sort_by": "taken", "sort_order": "desc"}).json()
        assert [f["id"] for f in page["files"]] == [b, c, a]
        assert client.post(f"/photos/albums/{made['id']}/remove", json={"file_ids": [c]}).json() == {"removed": 1}
        assert client.patch(f"/photos/albums/{made['id']}", json={"name": "Goa"}).json()["name"] == "Goa"
        assert client.delete(f"/photos/albums/{made['id']}").json() == {"deleted": True}
        assert db["Files"].count_documents({}) == 3  # the photos stay
        assert client.post("/photos/library/exists", json={"items": [{"name": "a.jpg", "size": 100}]}).json() \
            == {"exists": [True]}

    def test_errors_say_why(self, client, signed_in):
        assert client.post("/photos/albums", json={"name": "  "}).status_code == 400
        assert client.post(f"/photos/albums/{ObjectId()}/add", json={"file_ids": []}).status_code == 404
        assert client.get("/files", params={"path": "all", "kind": "media", "album": str(ObjectId())}).status_code == 404
