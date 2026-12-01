import base64
import hashlib
import hmac
import json
import os
import posixpath
import secrets
import sqlite3
import threading
import unicodedata
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any, Iterator

from shelly._http import HttpError

PASSWORD_COST = 16384
PASSWORD_LIMIT = 1024


def _app_root() -> str:
    return os.environ.get("SHELLY_APP", "/app")


def _data_root() -> str:
    return os.environ.get("SHELLY_DATA", "/shelly/data")


@dataclass
class RunResult:
    changes: int
    last_id: int


_lock = threading.RLock()
_connection: sqlite3.Connection | None = None


def _open() -> sqlite3.Connection:
    global _connection
    if _connection is None:
        os.makedirs(_data_root(), exist_ok=True)
        connection = sqlite3.connect(os.path.join(_data_root(), "database.sqlite"), check_same_thread=False, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode = WAL")
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA busy_timeout = 5000")
        connection.execute("CREATE TABLE IF NOT EXISTS shelly_store (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        connection.execute("CREATE TABLE IF NOT EXISTS shelly_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)")
        _connection = connection
    return _connection


def _value(value: Any) -> Any:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return value


def _checked(sql: object) -> str:
    if not isinstance(sql, str):
        raise TypeError("database: the query must be a string")
    return sql


class _Database:
    def all(self, sql: str, *values: Any) -> list[dict[str, Any]]:
        with _lock:
            return [dict(row) for row in _open().execute(_checked(sql), [_value(value) for value in values]).fetchall()]

    def get(self, sql: str, *values: Any) -> dict[str, Any] | None:
        with _lock:
            row = _open().execute(_checked(sql), [_value(value) for value in values]).fetchone()
            return dict(row) if row is not None else None

    def run(self, sql: str, *values: Any) -> RunResult:
        with _lock:
            cursor = _open().execute(_checked(sql), [_value(value) for value in values])
            return RunResult(cursor.rowcount if cursor.rowcount >= 0 else 0, cursor.lastrowid or 0)

    @contextmanager
    def transaction(self) -> Iterator[None]:
        with _lock:
            connection = _open()
            if connection.in_transaction:
                yield
                return
            connection.execute("BEGIN IMMEDIATE")
            try:
                yield
            except BaseException:
                connection.execute("ROLLBACK")
                raise
            connection.execute("COMMIT")

    def migrate(self, folder: str) -> None:
        root = posixpath.join(_app_root(), posixpath.normpath(f"/{folder or ''}").lstrip("/"))
        try:
            names = sorted(name for name in os.listdir(root) if name.endswith(".sql"))
        except (FileNotFoundError, NotADirectoryError):
            raise HttpError(404, f"no folder {folder}") from None
        with _lock:
            connection = _open()
            applied = {row["name"] for row in connection.execute("SELECT name FROM shelly_migrations").fetchall()}
            for name in [item for item in names if item not in applied]:
                with open(posixpath.join(root, name), encoding="utf-8") as file:
                    sql = file.read()
                stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                quoted = name.replace("'", "''")
                try:
                    connection.executescript(f"BEGIN;\n{sql}\n;INSERT INTO shelly_migrations (name, applied_at) VALUES ('{quoted}', '{stamp}');\nCOMMIT;")
                except sqlite3.Error as error:
                    if connection.in_transaction:
                        connection.execute("ROLLBACK")
                    raise RuntimeError(f"database.migrate: {name} failed — {error}") from None


class _Store:
    def get(self, key: str) -> Any:
        with _lock:
            row = _open().execute("SELECT value FROM shelly_store WHERE key = ?", [str(key)]).fetchone()
            return json.loads(row["value"]) if row is not None else None

    def set(self, key: str, value: Any) -> None:
        with _lock:
            _open().execute("INSERT INTO shelly_store (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [str(key), json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)])

    def remove(self, key: str) -> None:
        with _lock:
            _open().execute("DELETE FROM shelly_store WHERE key = ?", [str(key)])


def _checked_password(text: object) -> bytes:
    if not isinstance(text, str) or len(text) == 0 or len(text) > PASSWORD_LIMIT:
        raise TypeError(f"password: the password must be a string from 1 to {PASSWORD_LIMIT} characters")
    return unicodedata.normalize("NFKC", text).encode("utf-8")


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _derive(text: bytes, salt: bytes, cost: int, length: int) -> bytes:
    return hashlib.scrypt(text, salt=salt, n=cost, r=8, p=1, dklen=length, maxmem=256 * 1024 * 1024)


class _Password:
    def hash(self, text: str) -> str:
        salt = secrets.token_bytes(16)
        key = _derive(_checked_password(text), salt, PASSWORD_COST, 32)
        return f"scrypt${PASSWORD_COST}${_b64(salt)}${_b64(key)}"

    def check(self, text: str, stored: str | None) -> bool:
        parts = str(stored or "").split("$")
        if len(parts) != 4 or parts[0] != "scrypt" or not parts[1].isdigit() or not parts[2] or not parts[3]:
            return False
        expected = _unb64(parts[3])
        actual = _derive(_checked_password(text), _unb64(parts[2]), int(parts[1]), len(expected))
        return hmac.compare_digest(actual, expected)


database = _Database()
store = _Store()
password = _Password()