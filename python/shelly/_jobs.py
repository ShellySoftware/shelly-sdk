import asyncio
import inspect
import json
import re
import time
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Callable

from shelly._live import main_loop
from shelly._output import emit

NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
INTERVAL = re.compile(r"^(\d+)(m|h|d)$")
UNIT_MS = {"m": 60_000, "h": 3_600_000, "d": 86_400_000}
MIN_INTERVAL_MS = 60_000
OUTPUT_LIMIT = 500
CRON_FIELDS = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 6)]
CRON_FIELD = re.compile(r"^(\*|(\d+)(?:-(\d+))?)(?:/(\d+))?$")
MAX_CRON_LOOKAHEAD_MINUTES = 366 * 24 * 60


def now_ms() -> int:
    return int(time.time() * 1000)


async def call(handler: Callable[..., Any], *args: Any) -> Any:
    if inspect.iscoroutinefunction(handler):
        return await handler(*args)
    result = await asyncio.to_thread(handler, *args)
    if inspect.isawaitable(result):
        return await result
    return result


@dataclass(eq=False)
class Job:
    name: str
    schedule: str
    next: Callable[[int], int | None]
    handler: Callable[..., Any]
    timer: asyncio.TimerHandle | None = None
    next_run_at: int | None = None
    running: "asyncio.Task[dict[str, Any]] | None" = None
    is_enabled: bool = True


registered: dict[str, Job] = {}


def _cron_field(text: str, bounds: tuple[int, int]) -> set[int]:
    low, high = bounds
    values: set[int] = set()
    for part in text.split(","):
        match = CRON_FIELD.match(part)
        if not match:
            raise TypeError(f"jobs.cron: wrong field {text}")
        start = low if match.group(1) == "*" else int(match.group(2))
        if match.group(1) == "*":
            end = high
        elif match.group(3) is not None:
            end = int(match.group(3))
        else:
            end = high if match.group(4) else start
        step = int(match.group(4)) if match.group(4) else 1
        if start < low or end > high or start > end or step < 1:
            raise TypeError(f"jobs.cron: wrong field {text}")
        values.update(range(start, end + 1, step))
    return values


def _parse_cron(expression: str) -> list[set[int]]:
    fields = str(expression).split()
    if len(fields) != 5:
        raise TypeError("jobs.cron: the expression needs five fields, like 0 3 * * *")
    return [_cron_field(item, CRON_FIELDS[index]) for index, item in enumerate(fields)]


def _next_cron(fields: list[set[int]], start: int) -> int | None:
    minutes, hours, days, months, weekdays = fields
    moment = datetime.fromtimestamp(start / 1000).replace(second=0, microsecond=0) + timedelta(minutes=1)
    for _ in range(MAX_CRON_LOOKAHEAD_MINUTES):
        if moment.minute in minutes and moment.hour in hours and moment.day in days and moment.month in months and (moment.weekday() + 1) % 7 in weekdays:
            return int(moment.timestamp() * 1000)
        moment += timedelta(minutes=1)
    return None


def _register(name: str, schedule: str, upcoming: Callable[[int], int | None]) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    if not isinstance(name, str) or not NAME.match(name):
        raise TypeError(f"jobs: wrong job name {name} — use a-z, 0-9 and dashes")
    if name in registered:
        raise TypeError(f"jobs: the job {name} is already defined")

    def add(handler: Callable[..., Any]) -> Callable[..., Any]:
        if not callable(handler):
            raise TypeError(f"jobs: the job {name} needs a function")
        registered[name] = Job(name, schedule, upcoming, handler)
        return handler

    return add


def _output_of(value: Any) -> str:
    if value is None:
        return ""
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)
    return text[:OUTPUT_LIMIT]


async def _run(job: Job) -> dict[str, Any]:
    started_at = now_ms()
    result = "success"
    output = ""
    try:
        output = _output_of(await call(job.handler))
    except Exception as error:
        result = "failed"
        output = str(error)[:OUTPUT_LIMIT]
    run = {"name": job.name, "startedAt": started_at, "durationMs": now_ms() - started_at, "result": result, "output": output}
    job.running = None
    _schedule(job)
    emit("job", **run, nextRunAt=job.next_run_at)
    return run


def run_job(job: Job) -> "asyncio.Task[dict[str, Any]]":
    if job.running is None:
        job.running = asyncio.get_running_loop().create_task(_run(job))
    return job.running


def _schedule(job: Job) -> None:
    if job.timer is not None:
        job.timer.cancel()
    job.timer = None
    job.next_run_at = job.next(now_ms()) if job.is_enabled else None
    if job.next_run_at is None:
        return
    loop = main_loop.loop
    if loop is None:
        return
    job.timer = loop.call_later(max(job.next_run_at - now_ms(), 0) / 1000, lambda: run_job(job))


def _announce() -> None:
    emit("jobs", jobs=[{"name": job.name, "schedule": job.schedule, "nextRunAt": job.next_run_at} for job in registered.values()])


def start_jobs(is_allowed: bool, disabled: set[str]) -> None:
    for job in registered.values():
        job.is_enabled = is_allowed and job.name not in disabled
        _schedule(job)
    _announce()


def set_job_enabled(job: Job, is_enabled: bool) -> None:
    job.is_enabled = is_enabled
    _schedule(job)
    _announce()


class _Jobs:
    def every(self, name: str, interval: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        match = INTERVAL.match(str(interval))
        step = int(match.group(1)) * UNIT_MS[match.group(2)] if match else 0
        if step < MIN_INTERVAL_MS:
            raise TypeError("jobs.every: the interval is like 15m, 1h or 1d, and at least 1m")
        return _register(name, str(interval), lambda start: start + step)

    def cron(self, name: str, expression: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        fields = _parse_cron(expression)
        return _register(name, str(expression).strip(), lambda start: _next_cron(fields, start))


class _Notifications:
    def send(self, text: str) -> None:
        if not isinstance(text, str) or not text.strip():
            raise TypeError("notifications.send: the text is empty")
        emit("notify", text=text.strip()[:255])


jobs = _Jobs()
notifications = _Notifications()