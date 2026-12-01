<div align="center">

# @shelly/sdk

**Everything a Shelly project can do, in one small package.**

HTTP routes, a SQLite database, background jobs, settings, files on your volumes, devices and notifications — for apps that run on your [Shelly](https://github.com/ShellySoftware/shelly) home server.

[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e)](LICENSE)
[![Shelly](https://img.shields.io/badge/runs%20on-Shelly-ff3b3b)](https://github.com/ShellySoftware/shelly)

</div>

## Install

Projects running on a Shelly server get the SDK automatically — there is nothing to install there. For completions and type checks in your own editor:

```sh
npm install --save-dev github:ShellySoftware/shelly-sdk
```

## A project in two files

`shelly.toml` describes the project. The core reads it without starting your code and asks the owner for every permission:

```toml
id = "photo-inbox"
language = "typescript"
name = { en = "Photo inbox", ru = "Входящие фото" }

[permissions]
volumes = ["tank/photos"]
jobs = true
notifications = true

[settings]
keepDays = { type = "number", min = 1, max = 365, default = 30 }
folder = { type = "choice", options = ["inbox", "camera"] }
```

Projects made before `shelly.toml` describe themselves in `shelly.config.ts` with `defineProject`, `allow` and `setting`. The core still reads it, and the app moves it to `shelly.toml` in one click.

`src/main.ts` is the server. It runs on Node.js without a build step, so imports use `.ts` and types are imported with `import type`:

```ts
import { database, http, jobs, log, notifications, settings, storage } from "@shelly/sdk";

const photos = storage.volume("tank/photos");

await database.run("CREATE TABLE IF NOT EXISTS seen (path TEXT PRIMARY KEY, at INTEGER)");

http.get("/photos", async () => photos.list(settings.folder));

http.post("/photos/:name/seen", async request => {
	await database.run("INSERT OR REPLACE INTO seen VALUES (?, ?)", request.params.name, Date.now());
	return { ok: true }
})

jobs.every("count-new", "1h", async () => {
	const files = await photos.list(settings.folder);
	log.info(`${files.length} photos in ${settings.folder}`);
	if (files.length > 100) await notifications.send(`${files.length} photos are waiting`);
})
```

A page in `ui/` (plain HTML, React or Vue) talks to these routes with `fetch("api/photos")`.

## What is inside

| Module | What it does | Permission in `[permissions]` |
| --- | --- | --- |
| `settings`, `project` | Read the current settings and the project id, version and address | — |
| `http` | `get` / `post` / `put` / `delete` routes, errors, files and custom answers | — |
| `database` | The project's own SQLite: `all`, `get`, `run`, `transaction`, `migrate` | — |
| `store` | A small key-value store for flags and counters | — |
| `password` | Hash and check passwords | — |
| `storage.volume` | List, read, write, move, remove and watch files on a ZFS volume | `volumes = [name]` |
| `storage.remote` | The same for an S3-compatible bucket connected to the server | `remotes = [name]` |
| `jobs` | Run code `every("1h")` or on a `cron` schedule | `jobs = true` |
| `notifications` | Send a notification to the Shelly app | `notifications = true` |
| `devices` | Play, pause and seek on a TV, Chromecast or speaker | `devices = [name]` |
| `live` | `live.send(channel, data)` pushes fresh data to the open project pages; pages get it with `live.on` or `useLive` | — |
| `http.socket` | A WebSocket on a project path for two-way talk; pages connect with `socket()` from `@shelly/sdk/ui` | — |
| `server` | React to disk and pool events | — |
| `log` | Lines in the project's log | — |
| `@shelly/sdk/react`, `@shelly/sdk/vue`, `@shelly/sdk/ui` | Helpers for project pages | — |

The full list with signatures is in [`index.d.ts`](index.d.ts), and the Shelly editor shows the same documentation next to your code.

## License

[MIT](LICENSE)