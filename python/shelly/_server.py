import asyncio
import base64
import dataclasses
import importlib
import json
import os
import re
import signal
import sys
import traceback
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from http import HTTPStatus
from typing import Any
from urllib.parse import parse_qsl, unquote, urlsplit

from shelly._events import listeners
from shelly._http import Answer, FileAnswer, HttpError, Request, Route, routes, socket_routes
from shelly._jobs import call, registered, run_job, set_job_enabled, start_jobs
from shelly._live import LiveClient, clients, last_payloads, main_loop
from shelly._output import log
from shelly._socket import Socket, accept_key

PORT = 3000
BODY_LIMIT = 64 * 1024 * 1024
HEAD_LIMIT = 64 * 1024
MANUAL_RUN_WAIT_S = 50
LIVE_PING_S = 20
FILE_CHUNK = 256 * 1024
JOB_PATH = re.compile(r"^/__shelly/jobs/([a-z0-9-]{1,40})/(run|enable|disable)$")
EVENT_PATH = re.compile(r"^/__shelly/events/([a-z]{1,20})$")
INTERNAL_HEADERS = {"host", "connection", "content-length", "transfer-encoding", "cookie"}
FILE_TYPES = {
    ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".txt": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
    ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".wav": "audio/wav",
    ".pdf": "application/pdf", ".zip": "application/zip"
}


def _limit(name: str, fallback: int) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except ValueError:
        return fallback
    return value if 1 <= value <= 10_000 else fallback


LIVE_CLIENTS = _limit("SHELLY_LIVE_PAGES", 500)
SOCKETS_LIMIT = _limit("SHELLY_SOCKETS", 1000)
open_sockets = 0


class BadRequest(Exception):
    def __init__(self, status: int, text: str) -> None:
        super().__init__(text)
        self.status = status


def _encode(value: Any) -> Any:
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return dataclasses.asdict(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (set, frozenset, tuple)):
        return list(value)
    raise TypeError(f"{type(value).__name__} cannot be turned into JSON")


def to_json(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=_encode).encode("utf-8")


def _match(pattern: str, path: str) -> dict[str, str] | None:
    wanted = [part for part in pattern.split("/") if part]
    given = [part for part in path.split("/") if part]
    if len(wanted) != len(given):
        return None
    params: dict[str, str] = {}
    for part, value in zip(wanted, given):
        if part.startswith(":"):
            params[part[1:]] = unquote(value)
        elif part != value:
            return None
    return params


def _cookies(header: str | None) -> dict[str, str]:
    found: dict[str, str] = {}
    for part in (header or "").split(";"):
        at = part.find("=")
        if at < 1:
            continue
        found[part[:at].strip()] = unquote(part[at + 1:].strip())
    return found


def _head(status: int, headers: dict[str, Any]) -> bytes:
    try:
        phrase = HTTPStatus(status).phrase
    except ValueError:
        phrase = ""
    lines = [f"HTTP/1.1 {status} {phrase}", *[f"{name}: {value}" for name, value in headers.items()]]
    return ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1", errors="replace")


class Connection:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.reader = reader
        self.writer = writer

    async def send(self, status: int, data: Any = None, is_closing: bool = False) -> None:
        body = b"" if data is None and status != 200 else to_json(data)
        headers = {"content-type": "application/json; charset=utf-8", "content-length": len(body)}
        if is_closing:
            headers["connection"] = "close"
        self.writer.write(_head(status, headers) + body)
        await self.writer.drain()

    async def send_custom(self, answer: Answer) -> None:
        headers: dict[str, Any] = dict(answer.headers)
        body = answer.body
        if body is None:
            raw = b""
        elif isinstance(body, str):
            headers.setdefault("content-type", "text/plain; charset=utf-8")
            raw = body.encode("utf-8")
        elif isinstance(body, (bytes, bytearray, memoryview)):
            headers.setdefault("content-type", "application/octet-stream")
            raw = bytes(body)
        else:
            headers.setdefault("content-type", "application/json; charset=utf-8")
            raw = to_json(body)
        if answer.cookies:
            headers["x-shelly-cookies"] = base64.b64encode(json.dumps(answer.cookies, separators=(",", ":")).encode("utf-8")).decode()
        headers["content-length"] = len(raw)
        self.writer.write(_head(answer.status, headers) + raw)
        await self.writer.drain()

    async def send_file(self, headers: dict[str, str], path: str) -> None:
        try:
            if not os.path.isfile(path):
                raise FileNotFoundError(path)
            size = os.path.getsize(path)
        except OSError:
            await self.send(404, {"code": "project-error", "text": "no such file"})
            return
        kind = FILE_TYPES.get(os.path.splitext(path)[1].lower(), "application/octet-stream")
        start, end, status = 0, size - 1, 200
        extra: dict[str, Any] = {}
        wanted = re.match(r"^bytes=(\d*)-(\d*)$", headers.get("range", ""))
        if wanted and (wanted.group(1) or wanted.group(2)):
            start = int(wanted.group(1)) if wanted.group(1) else max(0, size - int(wanted.group(2)))
            end = min(int(wanted.group(2)), size - 1) if wanted.group(1) and wanted.group(2) else size - 1
            if start > end or start >= size:
                self.writer.write(_head(416, {"content-range": f"bytes */{size}", "content-length": 0}))
                await self.writer.drain()
                return
            status = 206
            extra["content-range"] = f"bytes {start}-{end}/{size}"
        length = max(end - start + 1, 0)
        self.writer.write(_head(status, {"content-type": kind, "accept-ranges": "bytes", **extra, "content-length": length}))
        loop = asyncio.get_running_loop()
        with open(path, "rb") as file:
            file.seek(start)
            left = length
            while left > 0:
                chunk = await loop.run_in_executor(None, file.read, min(FILE_CHUNK, left))
                if not chunk:
                    break
                left -= len(chunk)
                self.writer.write(chunk)
                await self.writer.drain()

    async def read_head(self) -> tuple[str, str, dict[str, str]] | None:
        try:
            raw = await self.reader.readuntil(b"\r\n\r\n")
        except asyncio.IncompleteReadError:
            return None
        except asyncio.LimitOverrunError:
            raise BadRequest(431, "the headers are too big") from None
        lines = raw.decode("latin-1").split("\r\n")
        parts = lines[0].split(" ")
        if len(parts) != 3:
            raise BadRequest(400, "a bad request line")
        headers: dict[str, str] = {}
        for line in lines[1:]:
            if not line:
                continue
            name, _, value = line.partition(":")
            key = name.strip().lower()
            headers[key] = f"{headers[key]}, {value.strip()}" if key in headers else value.strip()
        return parts[0], parts[1], headers

    async def read_body(self, headers: dict[str, str]) -> bytes:
        if "chunked" in headers.get("transfer-encoding", "").lower():
            chunks: list[bytes] = []
            size = 0
            while True:
                line = await self.reader.readuntil(b"\r\n")
                length = int(line.split(b";")[0].strip() or b"0", 16)
                if length == 0:
                    await self.reader.readuntil(b"\r\n")
                    return b"".join(chunks)
                size += length
                if size > BODY_LIMIT:
                    raise BadRequest(413, "the body is too big")
                chunks.append(await self.reader.readexactly(length))
                await self.reader.readexactly(2)
        length = int(headers.get("content-length", "0") or "0")
        if length > BODY_LIMIT:
            raise BadRequest(413, "the body is too big")
        return await self.reader.readexactly(length) if length > 0 else b""


async def _live(connection: Connection, headers: dict[str, str]) -> None:
    if len(clients) >= LIVE_CLIENTS:
        await connection.send(503, {"code": "too-many-pages"})
        return
    is_owner = headers.get("x-shelly-owner") == "1"
    writer = connection.writer
    writer.write(_head(200, {"content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no", "connection": "close"}) + b"retry: 3000\n\n")

    def write(payload: str) -> None:
        if not writer.is_closing():
            writer.write(f"data: {payload}\n\n".encode("utf-8"))

    client = LiveClient(is_owner, write)
    for payload, is_public in last_payloads():
        if is_owner or is_public:
            write(payload)
    clients.add(client)

    async def ping() -> None:
        while not writer.is_closing():
            await asyncio.sleep(LIVE_PING_S)
            if not writer.is_closing():
                writer.write(b": ping\n\n")

    pinger = asyncio.get_running_loop().create_task(ping())
    try:
        while await connection.reader.read(1024):
            pass
    except ConnectionError:
        pass
    finally:
        pinger.cancel()
        clients.discard(client)


async def _deliver(connection: Connection, name: str, body: bytes) -> None:
    try:
        data = json.loads(body) if body else None
    except ValueError:
        data = None
    handlers = listeners.get(name, [])
    for handler in handlers:
        try:
            await call(handler, data)
        except Exception as error:
            log.error(f"server.on(\"{name}\") failed — {''.join(traceback.format_exception(error)).strip()}")
    await connection.send(200, {"handled": len(handlers)})


async def _internal(connection: Connection, method: str, path: str, headers: dict[str, str], body: bytes) -> bool:
    if headers.get("x-shelly-internal") != "1":
        await connection.send(404, {"code": "not-found"})
        return True
    if method == "GET" and path == "/__shelly/live":
        await _live(connection, headers)
        return False
    if method != "POST":
        await connection.send(404, {"code": "not-found"})
        return True
    event = EVENT_PATH.match(path)
    if event:
        await _deliver(connection, event.group(1), body)
        return True
    match = JOB_PATH.match(path)
    job = registered.get(match.group(1)) if match else None
    if not match or job is None:
        await connection.send(404, {"code": "not-found"})
        return True
    if match.group(2) != "run":
        set_job_enabled(job, match.group(2) == "enable")
        await connection.send(200, {"isEnabled": job.is_enabled})
        return True
    try:
        finished = await asyncio.wait_for(asyncio.shield(run_job(job)), MANUAL_RUN_WAIT_S)
        await connection.send(200, finished)
    except asyncio.TimeoutError:
        await connection.send(202, {"name": job.name, "isRunning": True})
    return True


def _find(table: list[Route], method: str | None, path: str) -> tuple[Route, dict[str, str]] | None:
    for item in table:
        if method is not None and item.method != method:
            continue
        params = _match(item.path, path)
        if params is not None:
            return item, params
    return None


async def _answer(connection: Connection, method: str, target: str, headers: dict[str, str], body: bytes) -> bool:
    url = urlsplit(target)
    path = url.path or "/"
    if path.startswith("/__shelly/"):
        return await _internal(connection, method, path, headers, body)
    found = _find(routes, method, path)
    if found is None:
        await connection.send(404, {"code": "not-found"})
        return True
    route, params = found
    try:
        parsed: Any = None
        raw: bytes | None = None
        if method not in ("GET", "DELETE") and body:
            raw = body
            if "application/json" in headers.get("content-type", ""):
                try:
                    parsed = json.loads(body.decode("utf-8"))
                except ValueError:
                    raise HttpError(400, "the body is not valid JSON") from None
            else:
                parsed = body
        request = Request(
            method=method,
            path=path,
            params=params,
            query=dict(parse_qsl(url.query, keep_blank_values=True)),
            body=parsed,
            raw_body=raw,
            headers={name: value for name, value in headers.items() if name not in INTERNAL_HEADERS and not name.startswith("x-shelly-")},
            cookies=_cookies(headers.get("cookie")),
            ip=headers.get("x-shelly-ip"),
            is_owner=headers.get("x-shelly-owner") == "1"
        )
        result = await call(route.handler, request)
        if isinstance(result, FileAnswer):
            await connection.send_file(headers, result.path)
        elif isinstance(result, Answer):
            await connection.send_custom(result)
        else:
            await connection.writer.drain()
            data = to_json(result)
            connection.writer.write(_head(200, {"content-type": "application/json; charset=utf-8", "content-length": len(data)}) + data)
            await connection.writer.drain()
    except Answer as answer:
        await connection.send_custom(answer)
    except HttpError as error:
        await connection.send(error.status, {"code": "project-error", "text": error.text})
    except (ConnectionError, asyncio.CancelledError):
        raise
    except Exception as error:
        log.error(f"{method} {path} failed — {''.join(traceback.format_exception(error)).strip()}")
        await connection.send(500, {"code": "project-error", "text": "the project failed to answer"})
    return True


async def _upgrade(connection: Connection, target: str, headers: dict[str, str]) -> None:
    global open_sockets
    url = urlsplit(target)
    found = _find(socket_routes, None, url.path or "/")
    key = headers.get("sec-websocket-key")

    def refuse(status: int) -> None:
        connection.writer.write(_head(status, {"connection": "close", "content-length": 0}))

    if found is None:
        refuse(404)
        return
    if headers.get("upgrade", "").lower() != "websocket" or not key or headers.get("sec-websocket-version") != "13":
        refuse(400)
        return
    if open_sockets >= SOCKETS_LIMIT:
        refuse(503)
        return
    connection.writer.write(_head(101, {"upgrade": "websocket", "connection": "Upgrade", "sec-websocket-accept": accept_key(key)}))
    await connection.writer.drain()
    route, params = found
    socket = Socket(connection.writer, route.path, url.path or "/", params, dict(parse_qsl(url.query, keep_blank_values=True)), headers.get("x-shelly-ip"), headers.get("x-shelly-owner") == "1")
    open_sockets += 1
    try:
        handler = asyncio.get_running_loop().create_task(call(route.handler, socket))

        def done(task: "asyncio.Task[Any]") -> None:
            if not task.cancelled() and task.exception() is not None:
                socket._report(task.exception())

        handler.add_done_callback(done)
        await socket.serve(connection.reader)
    finally:
        open_sockets -= 1


async def _serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    connection = Connection(reader, writer)
    try:
        while True:
            try:
                head = await connection.read_head()
                if head is None:
                    return
                method, target, headers = head
                if headers.get("upgrade"):
                    await _upgrade(connection, target, headers)
                    return
                body = await connection.read_body(headers)
            except BadRequest as problem:
                await connection.send(problem.status, {"code": "project-error", "text": str(problem)}, True)
                return
            except ValueError:
                await connection.send(400, {"code": "project-error", "text": "a bad request"}, True)
                return
            is_kept = await _answer(connection, method, target, headers, body)
            if not is_kept or headers.get("connection", "").lower() == "close":
                return
    except (ConnectionError, asyncio.IncompleteReadError):
        pass
    finally:
        if not writer.is_closing():
            writer.close()


def _import_entry() -> None:
    entry = os.environ.get("SHELLY_ENTRY", "/app/src/main.py")
    folder, file = os.path.split(entry)
    sys.path.insert(0, folder)
    importlib.import_module(os.path.splitext(file)[0])


async def main() -> None:
    loop = asyncio.get_running_loop()
    loop.set_default_executor(ThreadPoolExecutor(max_workers=32, thread_name_prefix="shelly"))
    main_loop.loop = loop
    try:
        _import_entry()
    except BaseException as error:
        log.error(f"the project did not start — {''.join(traceback.format_exception(error)).strip()}")
        sys.exit(1)
    listening = await asyncio.start_server(_serve, "0.0.0.0", PORT, limit=HEAD_LIMIT)
    log.info(f"listening, {len(routes)} routes{f', {len(socket_routes)} sockets' if socket_routes else ''}")
    start_jobs(os.environ.get("SHELLY_JOBS_ALLOWED") == "1", {name for name in os.environ.get("SHELLY_DISABLED_JOBS", "").split(",") if name})
    stopped = asyncio.Event()
    for name in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(name, stopped.set)
        except (NotImplementedError, RuntimeError):
            pass
    await stopped.wait()
    listening.close()


def run() -> None:
    asyncio.run(main())