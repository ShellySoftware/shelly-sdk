from typing import Any, Callable

EVENTS = {"disk"}

listeners: dict[str, list[Callable[..., Any]]] = {}


class _Server:
    def on(self, name: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        if name not in EVENTS:
            raise TypeError(f"server.on: unknown event {name}, use one of {', '.join(sorted(EVENTS))}")

        def add(handler: Callable[..., Any]) -> Callable[..., Any]:
            if not callable(handler):
                raise TypeError("server.on: the handler must be a function")
            listeners.setdefault(name, []).append(handler)
            return handler

        return add


server = _Server()