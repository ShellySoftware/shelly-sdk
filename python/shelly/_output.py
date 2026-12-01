import json
import sys
import threading
from typing import Any

_lock = threading.Lock()


def _write(payload: dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), default=str)
    with _lock:
        sys.stdout.write(f"{line}\n")
        sys.stdout.flush()


def emit(event: str, **fields: Any) -> None:
    _write({"event": event, **fields})


class _Log:
    def info(self, text: object) -> None:
        _write({"level": "info", "text": str(text)})

    def warn(self, text: object) -> None:
        _write({"level": "warning", "text": str(text)})

    def error(self, text: object) -> None:
        _write({"level": "error", "text": str(text)})


log = _Log()