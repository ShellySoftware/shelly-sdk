import json
import os
from types import MappingProxyType
from typing import Any, Mapping

SETTINGS_FILE = "/shelly/settings.json"


def _read_settings() -> Mapping[str, Any]:
    try:
        with open(SETTINGS_FILE, encoding="utf-8-sig") as file:
            values = json.load(file)
        return MappingProxyType(values if isinstance(values, dict) else {})
    except (OSError, ValueError):
        return MappingProxyType({})


class _Project:
    __slots__ = ()

    @property
    def id(self) -> str:
        return os.environ.get("SHELLY_PROJECT_ID", "")

    @property
    def version(self) -> str:
        return os.environ.get("SHELLY_PROJECT_VERSION", "")

    @property
    def address(self) -> str:
        return os.environ.get("SHELLY_PROJECT_ADDRESS", "")


settings = _read_settings()
project = _Project()