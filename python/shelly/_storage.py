import base64
import http.client
import json
import os
import posixpath
import re
import shutil
import threading
import time
from typing import Any, Callable
from urllib.parse import unquote, urlencode, urlsplit

from shelly._http import HttpError, inside_volume
from shelly._output import log

VOLUMES_ROOT = "/shelly/volumes"
VOLUME_NAME = re.compile(r"^[a-z0-9_-]+(/[a-z0-9_-]+)*$", re.IGNORECASE)
REMOTE_NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
WATCH_INTERVAL_S = 2.0
WATCH_LIMIT = 20_000
CORE_TIMEOUT_S = 60


def snake(value: Any) -> Any:
    if isinstance(value, list):
        return [snake(item) for item in value]
    if isinstance(value, dict):
        return {re.sub(r"(?<=[a-z0-9])([A-Z])", lambda match: f"_{match.group(1).lower()}", key): snake(item) for key, item in value.items()}
    return value


class CoreUnavailable(RuntimeError):
    pass


def core_request(path: str, method: str, body: bytes | None = None, content_type: str = "application/octet-stream") -> tuple[int, bytes]:
    proxy = urlsplit(os.environ.get("HTTP_PROXY", ""))
    if not proxy.hostname:
        raise CoreUnavailable("this works only inside Shelly")
    auth = base64.b64encode(f"{unquote(proxy.username or '')}:{unquote(proxy.password or '')}".encode()).decode()
    headers = {"proxy-authorization": f"Basic {auth}"}
    if body is not None:
        headers["content-type"] = content_type
        headers["content-length"] = str(len(body))
    connection = http.client.HTTPConnection(proxy.hostname, proxy.port or 80, timeout=CORE_TIMEOUT_S)
    try:
        connection.request(method, path, body=body, headers=headers)
        answer = connection.getresponse()
        return answer.status, answer.read()
    finally:
        connection.close()


def _entry(root: str, path: str) -> dict[str, Any]:
    clean = posixpath.normpath(f"/{path}")
    info = os.stat(inside_volume(root, path))
    is_folder = os.path.isdir(inside_volume(root, path))
    return {"name": posixpath.basename(clean) or "/", "path": clean, "kind": "folder" if is_folder else "file", "size": 0 if is_folder else info.st_size, "changed_at": int(info.st_mtime * 1000)}


def _sorted(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(entries, key=lambda entry: (entry["kind"] != "folder", entry["name"]))


class Volume:
    def __init__(self, name: str) -> None:
        if not isinstance(name, str) or not VOLUME_NAME.match(name):
            raise TypeError(f"storage.volume: wrong volume name {name}")
        self.name = name
        self._root = posixpath.join(VOLUMES_ROOT, name)

    def list(self, path: str = "/") -> list[dict[str, Any]]:
        folder = posixpath.normpath(f"/{path}")
        try:
            names = os.listdir(inside_volume(self._root, folder))
        except (FileNotFoundError, NotADirectoryError):
            raise HttpError(404, f"no folder {folder}") from None
        entries = []
        for name in names:
            if name.startswith("."):
                continue
            try:
                entries.append(_entry(self._root, posixpath.join(folder, name)))
            except OSError:
                continue
        return _sorted(entries)

    def read(self, path: str) -> bytes:
        try:
            with open(inside_volume(self._root, path), "rb") as file:
                return file.read()
        except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
            raise HttpError(404, f"no file {path}") from None

    def write(self, path: str, data: bytes | str) -> None:
        full = inside_volume(self._root, path)
        os.makedirs(posixpath.dirname(full), exist_ok=True)
        with open(full, "wb") as file:
            file.write(data.encode("utf-8") if isinstance(data, str) else bytes(data))

    def move(self, source: str, target: str) -> None:
        full = inside_volume(self._root, target)
        os.makedirs(posixpath.dirname(full), exist_ok=True)
        try:
            os.rename(inside_volume(self._root, source), full)
        except (FileNotFoundError, NotADirectoryError):
            raise HttpError(404, f"no file {source}") from None

    def remove(self, path: str) -> None:
        full = inside_volume(self._root, path)
        trash = posixpath.join(self._root, ".trash")
        try:
            os.makedirs(trash, exist_ok=True)
            os.rename(full, posixpath.join(trash, f"{int(time.time() * 1000)}-{posixpath.basename(posixpath.normpath(f'/{path}'))}"))
        except (FileNotFoundError, NotADirectoryError):
            raise HttpError(404, f"no file {path}") from None
        except OSError:
            if os.path.isdir(full):
                shutil.rmtree(full)
            else:
                os.remove(full)

    def info(self, path: str) -> dict[str, Any] | None:
        try:
            return _entry(self._root, path)
        except (FileNotFoundError, NotADirectoryError):
            return None

    def watch(self, path: str, handler: Callable[[dict[str, Any]], Any]) -> Callable[[], None]:
        if not callable(handler):
            raise TypeError("volume.watch: the handler must be a function")
        base = posixpath.normpath(f"/{path or ''}")
        if not os.path.isdir(inside_volume(self._root, base)):
            raise HttpError(404, f"volume.watch: no folder {base}")
        stopped = threading.Event()

        def snapshot() -> dict[str, tuple[float, int]]:
            seen: dict[str, tuple[float, int]] = {}
            start = inside_volume(self._root, base)
            for folder, folders, files in os.walk(start):
                folders[:] = [name for name in folders if not name.startswith(".")]
                for name in [*folders, *files]:
                    if name.startswith("."):
                        continue
                    full = os.path.join(folder, name)
                    try:
                        info = os.stat(full)
                    except OSError:
                        continue
                    seen[posixpath.join(base, os.path.relpath(full, start).replace(os.sep, "/"))] = (info.st_mtime, info.st_size)
                    if len(seen) >= WATCH_LIMIT:
                        return seen
            return seen

        def loop() -> None:
            known = snapshot()
            while not stopped.wait(WATCH_INTERVAL_S):
                current = snapshot()
                changes = [("added", item) for item in current if item not in known]
                changes += [("changed", item) for item in current if item in known and current[item] != known[item]]
                changes += [("removed", item) for item in known if item not in current]
                known = current
                for kind, changed in changes:
                    try:
                        handler({"kind": kind, "path": changed, "entry": None if kind == "removed" else self.info(changed)})
                    except Exception as error:
                        log.error(f"volume.watch(\"{base}\") handler failed — {error}")

        threading.Thread(target=loop, name=f"watch {self.name}{base}", daemon=True).start()
        return stopped.set


class Bucket:
    def __init__(self, name: str) -> None:
        if not isinstance(name, str) or not REMOTE_NAME.match(name):
            raise TypeError(f"storage.remote: wrong storage name {name}")
        self.name = name

    def _call(self, operation: str, method: str, query: dict[str, str], body: bytes | None = None) -> bytes:
        try:
            status, raw = core_request(f"/__core/remote/{self.name}/{operation}?{urlencode(query)}", method, body)
        except CoreUnavailable:
            raise RuntimeError("storage.remote works only inside Shelly") from None
        if status == 403:
            raise RuntimeError(f"storage.remote: the project may not use \"{self.name}\" — add it to remotes in [permissions] and let the owner allow it")
        if status == 404:
            raise HttpError(404, f"no file {query.get('path')}")
        if status >= 400:
            raise RuntimeError(f"storage.remote: \"{self.name}\" answered {status}")
        return raw

    def list(self, path: str = "/") -> list[dict[str, Any]]:
        raw = self._call("list", "GET", {"path": path})
        return snake(json.loads(raw)) if raw else []

    def read(self, path: str) -> bytes:
        return self._call("read", "GET", {"path": path})

    def write(self, path: str, data: bytes | str) -> None:
        self._call("write", "PUT", {"path": path}, data.encode("utf-8") if isinstance(data, str) else bytes(data))

    def move(self, source: str, target: str) -> None:
        self._call("move", "POST", {"path": source, "to": target})

    def remove(self, path: str) -> None:
        self._call("remove", "DELETE", {"path": path})

    def info(self, path: str) -> dict[str, Any] | None:
        raw = self._call("info", "GET", {"path": path})
        return snake(json.loads(raw)) if raw else None


class _Storage:
    def volume(self, name: str) -> Volume:
        return Volume(name)

    def remote(self, name: str) -> Bucket:
        return Bucket(name)


storage = _Storage()