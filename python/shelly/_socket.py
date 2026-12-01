import asyncio
import base64
import hashlib
import json
import re
import struct
import traceback
import uuid
from typing import Any, Callable

from shelly._jobs import call
from shelly._live import main_loop
from shelly._output import log

HANDSHAKE_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MESSAGE_BYTES = 1024 * 1024
PING_S = 25
EVENT_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$")
CONTINUATION, TEXT, BINARY, CLOSE, PING, PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA


def accept_key(key: str) -> str:
    return base64.b64encode(hashlib.sha1(f"{key}{HANDSHAKE_GUID}".encode()).digest()).decode()


def frame_of(opcode: int, payload: bytes) -> bytes:
    length = len(payload)
    if length < 126:
        head = bytes([0x80 | opcode, length])
    elif length < 65_536:
        head = bytes([0x80 | opcode, 126]) + struct.pack(">H", length)
    else:
        head = bytes([0x80 | opcode, 127]) + struct.pack(">Q", length)
    return head + payload


def unmask(raw: bytes, mask: bytes) -> bytes:
    if not raw:
        return raw
    full = (mask * (len(raw) // 4 + 1))[:len(raw)]
    return (int.from_bytes(raw, "big") ^ int.from_bytes(full, "big")).to_bytes(len(raw), "big")


def close_frame(code: int, reason: str = "") -> bytes:
    return frame_of(CLOSE, struct.pack(">H", code) + reason[:100].encode("utf-8"))


class Socket:
    def __init__(self, writer: asyncio.StreamWriter, route: str, path: str, params: dict[str, str], query: dict[str, str], ip: str | None, is_owner: bool) -> None:
        self.id = str(uuid.uuid4())
        self.path = path
        self.params = params
        self.query = query
        self.ip = ip
        self.is_owner = is_owner
        self._route = route
        self._writer = writer
        self._handlers: dict[str, list[Callable[..., Any]]] = {}
        self._close_handlers: list[Callable[..., Any]] = []
        self._is_open = True
        self._is_alive = True

    @property
    def is_open(self) -> bool:
        return self._is_open

    def _report(self, error: BaseException) -> None:
        log.error(f"http.socket(\"{self._route}\") handler failed — {''.join(traceback.format_exception(error)).strip()}")

    def _run(self, listeners: list[Callable[..., Any]], data: Any) -> None:
        loop = asyncio.get_running_loop()
        for listener in list(listeners):
            task = loop.create_task(call(listener, data) if data is not _NO_DATA else call(listener))

            def done(finished: "asyncio.Task[Any]") -> None:
                if not finished.cancelled() and finished.exception() is not None:
                    self._report(finished.exception())

            task.add_done_callback(done)

    def _write(self, data: bytes) -> None:
        def write() -> None:
            if not self._writer.is_closing():
                self._writer.write(data)

        main_loop.call(write)

    def _finish(self) -> None:
        if not self._is_open:
            return
        self._is_open = False
        self._run(self._close_handlers, _NO_DATA)

    def send(self, event: str, data: Any = None) -> None:
        if not isinstance(event, str) or not EVENT_NAME.match(event):
            raise TypeError("socket.send: the event is letters, digits and : . _ -, up to 64 characters")
        if not self._is_open:
            return
        payload = json.dumps({"event": event, "data": data}, ensure_ascii=False, separators=(",", ":"), default=str).encode("utf-8")
        if len(payload) > MESSAGE_BYTES:
            raise ValueError("socket.send: the data is bigger than 1 MB")
        self._write(frame_of(TEXT, payload))

    def on(self, event: str, listener: Callable[..., Any] | None = None) -> Any:
        def add(handler: Callable[..., Any]) -> Callable[..., Any]:
            self._handlers.setdefault(event, []).append(handler)
            return handler

        return add(listener) if listener is not None else add

    def on_close(self, listener: Callable[..., Any] | None = None) -> Any:
        def add(handler: Callable[..., Any]) -> Callable[..., Any]:
            self._close_handlers.append(handler)
            return handler

        return add(listener) if listener is not None else add

    def close(self, code: int = 1000, reason: str = "") -> None:
        if not self._is_open:
            return

        def shut() -> None:
            if not self._writer.is_closing():
                self._writer.write(close_frame(code, reason))
                self._writer.close()
            self._finish()

        main_loop.call(shut)

    def _deliver(self, opcode: int, payload: bytes) -> None:
        if opcode == BINARY:
            self._run(self._handlers.get("message", []), payload)
            return
        text = payload.decode("utf-8", errors="replace")
        try:
            parsed = json.loads(text)
        except ValueError:
            self._run(self._handlers.get("message", []), text)
            return
        if isinstance(parsed, dict) and isinstance(parsed.get("event"), str) and EVENT_NAME.match(parsed["event"]):
            self._run(self._handlers.get(parsed["event"], []), parsed.get("data"))
            return
        self._run(self._handlers.get("message", []), parsed)

    async def _pinger(self) -> None:
        while self._is_open:
            await asyncio.sleep(PING_S)
            if not self._is_alive:
                self._writer.close()
                self._finish()
                return
            self._is_alive = False
            self._writer.write(frame_of(PING, b""))

    async def serve(self, reader: asyncio.StreamReader) -> None:
        pinger = asyncio.get_running_loop().create_task(self._pinger())
        message: tuple[int, list[bytes], int] | None = None
        try:
            while self._is_open:
                first, second = await reader.readexactly(2)
                is_final = bool(first & 0x80)
                opcode = first & 0x0F
                length = second & 0x7F
                if length == 126:
                    (length,) = struct.unpack(">H", await reader.readexactly(2))
                elif length == 127:
                    (length,) = struct.unpack(">Q", await reader.readexactly(8))
                if not second & 0x80:
                    self.close(1002, "a client frame must be masked")
                    return
                if length > MESSAGE_BYTES:
                    self.close(1009, "the message is bigger than 1 MB")
                    return
                mask = await reader.readexactly(4)
                raw = await reader.readexactly(length)
                payload = unmask(raw, mask)
                if opcode == CLOSE:
                    self.close()
                    return
                if opcode == PING:
                    self._writer.write(frame_of(PONG, payload))
                    continue
                if opcode == PONG:
                    self._is_alive = True
                    continue
                if opcode in (TEXT, BINARY):
                    if message is not None:
                        self.close(1002, "a new message started before the last one ended")
                        return
                    message = (opcode, [payload], len(payload))
                elif opcode == CONTINUATION:
                    if message is None:
                        self.close(1002, "a continuation without a message")
                        return
                    message = (message[0], [*message[1], payload], message[2] + len(payload))
                else:
                    self.close(1002, "unknown frame")
                    return
                if message[2] > MESSAGE_BYTES:
                    self.close(1009, "the message is bigger than 1 MB")
                    return
                if not is_final:
                    continue
                kind, parts, _ = message
                message = None
                self._deliver(kind, b"".join(parts))
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            pinger.cancel()
            self._finish()


class _NoData:
    pass


_NO_DATA: Any = _NoData()