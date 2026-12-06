"""The speed test, and a clear message when a file's Telegram message holds no file."""

import asyncio
from types import SimpleNamespace

import pytest

from telestore_drive import telegram as tg
from telestore_drive.service import DriveService


class _Bg:
    def run(self, coro, timeout=None):
        return asyncio.run(coro)


def _service(last_big, telegram="connected", parts=None, result=(64 * 1024 * 1024, 4.0)):
    s = DriveService.__new__(DriveService)
    s.telegram = telegram
    s.bg = _Bg()
    asked = []

    async def speed_test(chat, message, pieces):
        asked.append((chat, message, pieces))
        return result
    s.account = SimpleNamespace(speed_test=speed_test)
    s.reader = SimpleNamespace(last_big=last_big, place=lambda fid: {"parts": parts or []})
    return s, asked


def test_the_speed_test_measures_the_last_big_file():
    parts = [{"chat_id": -1, "message_id": 5, "size": 30 * 1024 * 1024, "start": 0},
             {"chat_id": -1, "message_id": 6, "size": 200 * 1024 * 1024, "start": 30 * 1024 * 1024}]
    s, asked = _service(("f1", "movie.mp4"), parts=parts)
    text = s.speed_test()
    assert asked == [(-1, 6, 64)]  # the biggest part, 64 MB of it
    assert text.startswith("16.0 MB/s") and "movie.mp4" in text


def test_the_speed_test_needs_a_file_and_telegram():
    assert "first" in _service(None)[0].speed_test()
    assert "isn't connected" in _service(("f", "a"), telegram="connecting")[0].speed_test()


def test_a_message_with_no_file_says_so():
    class Client:
        async def get_messages(self, chat, message):
            return SimpleNamespace(empty=False, text="hello")  # no document, video…
    account = tg.TelegramAccount(1, "x")
    account.client = Client()
    account.known_chats.add(-100)
    with pytest.raises(tg.TelegramError, match="no file in it"):
        asyncio.run(account.piece(-100, 7, 0))
