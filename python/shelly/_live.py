import asyncio
import json
import re
import threading
from dataclasses import dataclass
from typing import Any, Callable

LIVE_CHANNEL = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$")
LIVE_BYTES = 1024 * 1024
LIVE_CHANNELS = 200


@dataclass(eq=False)
class LiveClient:
    is_owner: bool
    write: Callable[[str], None]


class _Loop:
    loop: asyncio.AbstractEventLoop | None = None

    def call(self, action: Callable[[], None]) -> None:
        loop = self.loop
        if loop is None or loop.is_closed():
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            action()
        else:
            loop.call_soon_threadsafe(action)


main_loop = _Loop()
clients: set[LiveClient] = set()
last: dict[str, tuple[str, bool]] = {}
_lock = threading.Lock()


def last_payloads() -> list[tuple[str, bool]]:
    with _lock:
        return list(last.values())


class _Live:
    def send(self, channel: str, data: Any = None, is_public: bool = False) -> None:
        if not isinstance(channel, str) or not LIVE_CHANNEL.match(channel):
            raise TypeError("live.send: the channel is letters, digits and : . _ -, up to 64 characters")
        payload = json.dumps({"channel": channel, "data": data}, ensure_ascii=False, separators=(",", ":"), default=str)
        if len(payload.encode("utf-8")) > LIVE_BYTES:
            raise ValueError("live.send: the data is bigger than 1 MB")
        with _lock:
            if channel not in last and len(last) >= LIVE_CHANNELS:
                del last[next(iter(last))]
            last.pop(channel, None)
            last[channel] = (payload, is_public is True)

        def broadcast() -> None:
            for client in list(clients):
                if client.is_owner or is_public is True:
                    client.write(payload)

        main_loop.call(broadcast)


live = _Live()