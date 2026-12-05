"""One asyncio loop in its own thread, where everything that talks to Telegram runs. File Explorer's
requests arrive on the drive's own threads and wait here for their answer."""

import asyncio
import threading
from concurrent.futures import Future
from typing import Optional


class Background:
    def __init__(self, name: str = "telegram"):
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self._run, name=name, daemon=True)
        self.thread.start()

    def _run(self) -> None:
        asyncio.set_event_loop(self.loop)
        self.loop.run_forever()

    def submit(self, coro) -> Future:
        return asyncio.run_coroutine_threadsafe(coro, self.loop)

    def run(self, coro, timeout: Optional[float] = None):
        """Runs [coro] on the loop and waits for its result (from any other thread)."""
        return self.submit(coro).result(timeout)

    def stop(self) -> None:
        self.loop.call_soon_threadsafe(self.loop.stop)
