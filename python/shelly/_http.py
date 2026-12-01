import posixpath
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping

ANSWER_HEADERS = {"content-type", "cache-control", "content-disposition", "location"}
COOKIE_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class HttpError(Exception):
    def __init__(self, status: int, text: str | None = None) -> None:
        super().__init__(text or f"HTTP {status}")
        self.status = status
        self.text = text or f"HTTP {status}"


@dataclass
class Answer(Exception):
    status: int = 200
    headers: dict[str, str] = field(default_factory=dict)
    cookies: list[dict[str, Any]] = field(default_factory=list)
    body: Any = None


@dataclass
class FileAnswer:
    path: str


@dataclass
class Request:
    method: str
    path: str
    params: dict[str, str]
    query: dict[str, str]
    body: Any
    raw_body: bytes | None
    headers: dict[str, str]
    cookies: dict[str, str]
    ip: str | None
    is_owner: bool


@dataclass
class Route:
    method: str
    path: str
    handler: Callable[..., Any]


routes: list[Route] = []
socket_routes: list[Route] = []


def inside_volume(root: str, path: object) -> str:
    clean = posixpath.normpath(f"/{'' if path is None else path}")
    if ".." in clean.split("/"):
        raise HttpError(400, "the path leaves the volume")
    return posixpath.join(root, clean.lstrip("/"))


def _checked_path(kind: str, path: object) -> str:
    if not isinstance(path, str) or not path.startswith("/"):
        raise TypeError(f"http.{kind}: the path must start with /")
    return path


class _Http:
    HttpError = HttpError

    def _route(self, method: str, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        checked = _checked_path(method.lower(), path)

        def register(handler: Callable[..., Any]) -> Callable[..., Any]:
            if not callable(handler):
                raise TypeError(f"http.{method.lower()}: the handler must be a function")
            routes.append(Route(method, checked, handler))
            return handler

        return register

    def get(self, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._route("GET", path)

    def post(self, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._route("POST", path)

    def put(self, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._route("PUT", path)

    def delete(self, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        return self._route("DELETE", path)

    def socket(self, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        checked = _checked_path("socket", path)

        def register(handler: Callable[..., Any]) -> Callable[..., Any]:
            if not callable(handler):
                raise TypeError("http.socket: the handler must be a function")
            socket_routes.append(Route("SOCKET", checked, handler))
            return handler

        return register

    def error(self, status: int, text: str | None = None) -> HttpError:
        return HttpError(status, text)

    def respond(self, status: int = 200, headers: Mapping[str, object] | None = None, cookies: Mapping[str, Any] | None = None, body: Any = None) -> Answer:
        if not isinstance(status, int) or isinstance(status, bool) or status < 200 or status > 599:
            raise TypeError("http.respond: status must be a number from 200 to 599")
        kept: dict[str, str] = {}
        for name, value in (headers or {}).items():
            if name.lower() not in ANSWER_HEADERS:
                raise TypeError(f"http.respond: the header {name} cannot be set")
            kept[name.lower()] = str(value)
        cookie_list: list[dict[str, Any]] = []
        for name, cookie in (cookies or {}).items():
            if not COOKIE_NAME.match(name) or name.lower().startswith("shelly"):
                raise TypeError(f"http.respond: wrong cookie name {name}")
            if cookie is None or isinstance(cookie, str):
                cookie_list.append({"name": name, "value": cookie})
                continue
            value = cookie.get("value")
            entry: dict[str, Any] = {"name": name, "value": None if value is None else str(value)}
            if cookie.get("max_age") is not None:
                entry["maxAge"] = int(cookie["max_age"])
            cookie_list.append(entry)
        return Answer(status, kept, cookie_list, body)

    def file(self, volume: Any, path: str) -> FileAnswer:
        root = getattr(volume, "_root", None)
        if not isinstance(root, str):
            raise TypeError("http.file: the first argument must come from storage.volume")
        return FileAnswer(inside_volume(root, path))


http = _Http()