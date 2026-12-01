<div align="center">

# @shelly/sdk

**Everything a Shelly project can do — in TypeScript or Python.**

HTTP routes and WebSockets, a SQLite database, background jobs, settings, files on your volumes, devices, live updates and notifications — for apps that run on your [Shelly](https://github.com/ShellySoftware/shelly) home server.

[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e)](LICENSE)
[![Shelly](https://img.shields.io/badge/runs%20on-Shelly-ff3b3b)](https://github.com/ShellySoftware/shelly)

</div>

## Two languages, one SDK

The server part of a project is written in TypeScript or Python. Both get the same abilities, the same permissions and the same database, so a project can even switch languages and keep its data. The page in `ui/` is plain HTML, React or Vue either way.

| | TypeScript | Python |
| --- | --- | --- |
| Entry | `src/main.ts` | `src/main.py` |
| Runs on | Node.js 22, no build step | Python 3.13 |
| Packages | `package.json` from npm, install scripts never run | `requirements.txt` from PyPI, ready-made wheels only |
| SDK | [`typescript/`](typescript) — `import { http } from "@shelly/sdk"` | [`python/`](python) — `from shelly import http` |

Projects on a Shelly server get the SDK automatically — there is nothing to install there.

## A project

```
my-project/
├── shelly.toml        what the project is and what it asks for
├── src/main.ts        or src/main.py — the server
├── package.json       or requirements.txt — packages, if any
└── ui/index.html      the page, optional
```

`shelly.toml` describes the project. The core reads it without starting your code, and every permission stays off until the owner allows it:

```toml
id = "photo-inbox"
language = "python"
name = { en = "Photo inbox", ru = "Входящие фото" }
icon = "assets/icon.svg"

[permissions]
volumes = ["tank/photos"]
network = ["api.telegram.org"]
jobs = true
notifications = true

[settings]
keepDays = { type = "number", min = 1, max = 365, default = 30 }
folder = { type = "choice", options = ["inbox", "camera"] }
token = { type = "secret" }

[ui]
framework = "react"
```

A typo never passes silently: an unknown key or a wrong value stops the deploy with the line of the problem. Settings types are `number`, `choice`, `toggle`, `volume`, `folders` and `secret`. Projects made before `shelly.toml` describe themselves in `shelly.config.ts`; the core still reads it, and the app moves it to `shelly.toml` in one click.

## The server in TypeScript

`src/main.ts` runs on Node.js without a build step, so local imports end in `.ts` and types come in with `import type`:

```ts
import { database, http, jobs, live, notifications, settings, storage } from "@shelly/sdk";

const photos = storage.volume("tank/photos");

await database.migrate("migrations");

http.get("/photos", async () => photos.list(String(settings.folder)));

http.post("/photos/:name/seen", async request => {
	await database.run("INSERT OR REPLACE INTO seen (path, at) VALUES (?, ?)", request.params.name, Date.now());
	live.send("seen", { name: request.params.name });
	return { ok: true }
});

jobs.every("count-new", "1h", async () => {
	const files = await photos.list(String(settings.folder));
	if (files.length > 100) await notifications.send(`${files.length} photos are waiting`);
	return { count: files.length }
});
```

## The server in Python

`src/main.py` uses decorators. A handler is a plain function — it runs in a thread pool, so blocking calls are fine — or an `async def`:

```python
import time

from shelly import database, http, jobs, live, notifications, settings, storage

photos = storage.volume("tank/photos")

database.migrate("migrations")


@http.get("/photos")
def list_photos(request):
    return photos.list(settings["folder"])


@http.post("/photos/:name/seen")
def seen(request):
    database.run("INSERT OR REPLACE INTO seen (path, at) VALUES (?, ?)", request.params["name"], time.time())
    live.send("seen", {"name": request.params["name"]})
    return {"ok": True}


@jobs.every("count-new", "1h")
def count_new():
    files = photos.list(settings["folder"])
    if len(files) > 100:
        notifications.send(f"{len(files)} photos are waiting")
    return {"count": len(files)}
```

Names follow each language: `request.is_owner` and `request.raw_body` in Python, `request.isOwner` and `request.rawBody` in TypeScript. `database.transaction()` is a `with` block in Python and takes a function in TypeScript. The Python SDK uses only the standard library, so it never clashes with your packages.

## The page

The page talks to the server through `@shelly/sdk/ui`. It works the same whichever language the server uses:

```html
<script type="module">
	import { api, app, live } from "@shelly/sdk/ui";

	const photos = await api.get("/photos");
	live.on("seen", ({ name }) => app.toast(`${name} is seen`));
	document.documentElement.dataset.theme = app.theme;
</script>
```

`@shelly/sdk/react` and `@shelly/sdk/vue` add `useApi`, `useLive`, `useSocket`, `useMedia` and `useAppTheme`.

## What is inside

| Module | What it does | In `[permissions]` |
| --- | --- | --- |
| `settings`, `project` | The current settings and the project id, version and address | — |
| `http` | `get` / `post` / `put` / `delete` routes, `socket`, `error`, `file` and `respond` with cookies | — |
| `database` | The project's own SQLite: `all`, `get`, `run`, `transaction`, `migrate` | — |
| `store` | A small key-value store for flags and counters | — |
| `password` | Hash and check passwords (scrypt) | — |
| `storage.volume` | List, read, write, move, remove and watch files on a ZFS volume | `volumes = [name]` |
| `storage.remote` | The same for an S3-compatible storage connected to the server | `remotes = [name]` |
| `jobs` | Run code `every` 15m, 1h or 1d, or on a `cron` schedule | `jobs = true` |
| `notifications` | Send a notification to the Shelly app | `notifications = true` |
| `devices` | Play, pause, seek and set the volume on a TV, Chromecast or speaker | `devices = [name]` |
| `live` | Push fresh data to every open page of the project | — |
| `server` | React to disk and pool events | — |
| `log` | Lines in the project's log | — |
| outside requests | Any HTTP client in either language; every other address stays closed | `network = [host]` |

The full TypeScript signatures are in [`typescript/index.d.ts`](typescript/index.d.ts). The Shelly editor shows the same documentation next to your code, with Python signatures and examples in Python projects, checks Python with Ruff and formats both languages.

## In your own editor

For TypeScript completions and type checks outside Shelly:

```sh
npm install --save-dev github:ShellySoftware/shelly-sdk
```

For Python, point your editor at the `python/` folder of this repository, for example `"python.analysis.extraPaths": ["path/to/shelly-sdk/python"]` in VS Code.

## License

[MIT](LICENSE)