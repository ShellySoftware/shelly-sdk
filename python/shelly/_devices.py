import json
import re
from typing import Any

from shelly._storage import CoreUnavailable, Volume, core_request, snake

DEVICE_NAME = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
DEVICE_PROBLEMS = {
    "device-offline": "the device is not on the network",
    "device-refused": "the device refused",
    "device-not-found": "there is no such device in the Devices section"
}


class DeviceError(RuntimeError):
    def __init__(self, text: str, code: str) -> None:
        super().__init__(text)
        self.code = code


class Device:
    def __init__(self, name: str) -> None:
        if not isinstance(name, str) or not DEVICE_NAME.match(name):
            raise TypeError(f"devices.get: wrong device name {name}")
        self.name = name

    def _call(self, operation: str, body: dict[str, Any] | None = None) -> Any:
        try:
            status, raw = core_request(f"/__core/device/{self.name}/{operation}", "GET" if body is None else "POST", None if body is None else json.dumps(body).encode("utf-8"), "application/json")
        except CoreUnavailable:
            raise RuntimeError("devices work only inside Shelly") from None
        try:
            answer = json.loads(raw) if raw else None
        except ValueError:
            answer = None
        if status == 403:
            raise RuntimeError(f"devices: the project may not use \"{self.name}\" — add it to devices in [permissions] and let the owner allow it")
        if status >= 400:
            code = answer.get("code") if isinstance(answer, dict) else None
            reason = answer.get("reason") if isinstance(answer, dict) else None
            problem = DEVICE_PROBLEMS.get(code or "", f"answered {status}")
            raise DeviceError(f"devices: \"{self.name}\" — {problem}{f': {reason}' if reason else ''}", code or "device-failed")
        return snake(answer)

    def status(self) -> Any:
        return self._call("status")

    def play(self, source: str | dict[str, Any], title: str | None = None) -> None:
        if isinstance(source, str):
            body: dict[str, Any] = {"url": source}
        elif isinstance(source, dict) and isinstance(source.get("url"), str):
            body = {"url": source["url"]}
        elif isinstance(source, dict) and isinstance(source.get("path"), str):
            volume = source.get("volume")
            name = volume.name if isinstance(volume, Volume) else volume
            if not isinstance(name, str):
                raise TypeError("device.play: give a link or { volume, path }")
            body = {"volume": name, "path": source["path"]}
        else:
            raise TypeError("device.play: give a link or { volume, path }")
        label = title if title is not None else source.get("title") if isinstance(source, dict) else None
        if label is not None:
            body["title"] = str(label)
        self._call("play", body)

    def pause(self) -> None:
        self._call("pause", {})

    def resume(self) -> None:
        self._call("resume", {})

    def stop(self) -> None:
        self._call("stop", {})

    def seek(self, seconds: float) -> None:
        self._call("seek", {"seconds": float(seconds)})

    def volume(self, level: float) -> None:
        self._call("volume", {"level": float(level)})


class _Devices:
    def get(self, name: str) -> Device:
        return Device(name)


devices = _Devices()