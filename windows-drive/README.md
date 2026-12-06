# TeleStore Drive for Windows

Your TeleStore as a drive in File Explorer, like Google Drive for desktop. It runs in the tray, starts
with Windows, and adds a drive (T: unless that's taken) with three folders:

| Folder      | What it holds | Deleting there | Also |
|-------------|---------------|----------------|------|
| **Home**    | your files and folders | moves to Trash | copy in, save, rename, move, new folder |
| **Starred** | starred files and folders | unstars | drag a file from Home onto it to star it |
| **Trash**   | deleted items | deletes forever | drag back to Home to restore |

## How the data flows

- **Opening a file** reads it straight from your own Telegram storage channel with your Telegram
  account, the way Telegram Desktop downloads: 1 MB pieces (Telegram gives files out only in pieces),
  up to 8 connections per Telegram data centre kept open, and many pieces on the way at once. A file
  read in order (a copy, a video playing) streams ahead of where it's being read; seeking only fetches
  what's needed there. Fewer pieces go at once after Telegram asks to wait. The TeleStore server only
  says which messages hold the file.
- **Copying a file in** finishes at once: the file is kept on this PC, shows in the drive, and uploads
  in the background straight to Telegram (big files in 1.95 GB parts). The server then records it.
- **Changing a file** that's on Telegram copies it to this PC first; the new version uploads when the
  file is closed, and the old version goes to Trash.
- Apps' temporary files (`~$x.docx`, `*.tmp`, `Thumbs.db`) stay on this PC and are never uploaded.
  Empty files can't be stored in Telegram, so they stay on this PC until they have content.
- Opened files are kept on this PC up to a size set in Settings (10 GB by default), oldest first out.
- Changes made on the website or phone show in the drive within about 30 seconds. A folder's list is
  never waited for just because it got old (File Explorer gets the last one at once while the new one
  comes), and anything File Explorer waits more than 2 seconds for is written to the log.
- Shared files and the Private Vault aren't on the drive.

## The tray window

Storage used, **Transfers** (uploads with retry and remove, and files being opened), **Notifications**
(the website's bell) and **Settings**: TeleStore sign-in, Telegram connection, drive letter, how much
to keep on this PC, upload speed, a download speed test (up to 64 MB of the last big file you opened,
straight from Telegram), start with Windows and updates.

## Building and testing

```
pip install -r requirements.txt pytest
python -m pytest tests          # on Linux the mount test uses libfuse; on Windows, WinFsp
python -m telestore_drive        # run it from source
```

The drive is served through [WinFsp](https://winfsp.dev)'s FUSE layer with
[mfusepy](https://pypi.org/project/mfusepy/). CI (`.github/workflows/windows-drive.yml`) runs the tests
on Linux and on Windows (where they mount a real drive letter), then builds
`TeleStoreDrive-Setup-<version>.exe`, which bundles WinFsp's installer (pinned by SHA-256) and runs it
only when WinFsp isn't on the PC. Merges to main publish the `windows-drive-latest` pre-release (Beta
updates); a `windows-drive-v1.2.0` tag publishes a Stable one.

This is a separate app from the older TeleStore for Windows (`windows/`): its own installer, settings
(`%APPDATA%\TeleStore Drive`), cache (`%LOCALAPPDATA%\TeleStore Drive`) and update channel.
