"""Captions go to Telegram as plain text (file names like __init__.py stay as they are)."""

from pyrogram import enums

from telestore_drive import telegram


def test_the_client_never_reads_captions_as_formatting():
    import asyncio

    async def make():  # (the app makes it on its Telegram loop)
        return telegram._client(1, "hash")
    assert asyncio.run(make()).parse_mode == enums.ParseMode.DISABLED


def test_pyrogram_would_have_changed_these_names():
    # What Telegram's default (markdown + HTML) does to some ordinary names: why plain text matters
    import asyncio

    from pyrogram.parser import Parser
    parser = Parser(None)
    for name in ("__init__.py", "backup--2024--final.zip"):
        parsed = asyncio.run(parser.parse(f"Uploaded file: {name}", enums.ParseMode.DEFAULT))
        assert parsed["message"] != f"Uploaded file: {name}"
        plain = asyncio.run(parser.parse(f"Uploaded file: {name}", enums.ParseMode.DISABLED))
        assert plain["message"] == f"Uploaded file: {name}"
