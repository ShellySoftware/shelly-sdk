import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, watch as watchFolder } from "node:fs";
import { request as httpRequest } from "node:http";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { promisify } from "node:util";

export { jobs, notifications } from "./jobs.js";

const VOLUMES_ROOT = "/shelly/volumes";
const WATCH_SETTLE_MS = 300;
const SETTINGS_FILE = "/shelly/settings.json";
const DATA_ROOT = process.env.SHELLY_DATA ?? "/shelly/data";
const APP_ROOT = "/app";

const readSettings = () => {
	try {
		return Object.freeze(JSON.parse(readFileSync(SETTINGS_FILE, "utf8").replace(/^﻿/, "")));
	} catch {
		return Object.freeze({});
	}
}

export const defineProject = config => config;

const LIVE_CHANNEL = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;
const LIVE_BYTES = 1024 * 1024;
const LIVE_CHANNELS = 200;

export const liveClients = new Set();
export const liveLast = new Map();

export const live = {
	send(channel, data, options = {}) {
		if (typeof channel !== "string" || !LIVE_CHANNEL.test(channel)) throw new TypeError("live.send: the channel is letters, digits and : . _ -, up to 64 characters");
		const payload = JSON.stringify({ channel, data: data === undefined ? null : data });
		if (Buffer.byteLength(payload) > LIVE_BYTES) throw new RangeError("live.send: the data is bigger than 1 MB");
		const isPublic = options?.isPublic === true;
		if (!liveLast.has(channel) && liveLast.size >= LIVE_CHANNELS) liveLast.delete(liveLast.keys().next().value);
		liveLast.delete(channel);
		liveLast.set(channel, { payload, isPublic });
		for (const client of liveClients) {
			if (client.isOwner || isPublic) client.write(payload);
		}
	}
}

const permission = (kind, target = null) => ({ kind, target });

export const allow = {
	volume: name => permission("volume", name),
	remote: name => permission("remote", name),
	device: name => permission("device", name),
	public: () => permission("public"),
	domain: () => permission("domain"),
	jobs: () => permission("jobs"),
	notifications: () => permission("notify"),
	network: host => permission("network", host)
}

export const setting = {
	volume: () => ({ kind: "volume" }),
	number: options => ({ kind: "number", ...options }),
	toggle: () => ({ kind: "toggle" }),
	choice: options => ({ kind: "choice", options }),
	folders: () => ({ kind: "folders" }),
	secret: () => ({ kind: "secret" })
}

export const settings = readSettings();

export const project = Object.freeze({
	id: process.env.SHELLY_PROJECT_ID ?? "",
	version: process.env.SHELLY_PROJECT_VERSION ?? "",
	address: process.env.SHELLY_PROJECT_ADDRESS ?? ""
});

const write = (level, text) => process.stdout.write(`${JSON.stringify({ level, text: String(text) })}\n`);

export const log = {
	info: text => write("info", text),
	warn: text => write("warning", text),
	error: text => write("error", text)
}

class HttpError extends Error {
	constructor(status, text) {
		super(text ?? `HTTP ${status}`);
		this.status = status;
	}
}

export const routes = [];

const EVENTS = new Set(["disk"]);

export const listeners = new Map();

export const server = {
	on(name, handler) {
		if (!EVENTS.has(name)) throw new TypeError(`server.on: unknown event ${name}, use one of ${[...EVENTS].join(", ")}`);
		if (typeof handler !== "function") throw new TypeError("server.on: the handler must be a function");
		listeners.set(name, [...(listeners.get(name) ?? []), handler]);
	}
}

const route = method => (path, handler) => {
	if (typeof path !== "string" || !path.startsWith("/")) throw new TypeError(`http.${method.toLowerCase()}: the path must start with /`);
	routes.push({ method, path, handler });
}

export const sockets = [];

const socketRoute = (path, handler) => {
	if (typeof path !== "string" || !path.startsWith("/")) throw new TypeError("http.socket: the path must start with /");
	if (typeof handler !== "function") throw new TypeError("http.socket: the handler must be a function");
	sockets.push({ path, handler });
}

export const FILE_ANSWER = Symbol.for("shelly.file");
export const CUSTOM_ANSWER = Symbol.for("shelly.answer");

const ANSWER_HEADERS = new Set(["content-type", "cache-control", "content-disposition", "location"]);

const respond = ({ status = 200, headers = {}, cookies = {}, body } = {}) => {
	if (!Number.isInteger(status) || status < 200 || status > 599) throw new TypeError("http.respond: status must be a number from 200 to 599");
	const kept = {}
	for (const [name, value] of Object.entries(headers)) {
		if (!ANSWER_HEADERS.has(name.toLowerCase())) throw new TypeError(`http.respond: the header ${name} cannot be set`);
		kept[name.toLowerCase()] = String(value);
	}
	const cookieList = Object.entries(cookies).map(([name, cookie]) => {
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || name.toLowerCase().startsWith("shelly")) throw new TypeError(`http.respond: wrong cookie name ${name}`);
		if (cookie === null || typeof cookie === "string") return { name, value: cookie }
		return { name, value: cookie.value === null ? null : String(cookie.value), ...(cookie.maxAge === undefined ? {} : { maxAge: Number(cookie.maxAge) }) }
	});
	return { [CUSTOM_ANSWER]: { status, headers: kept, cookies: cookieList, body } }
}

export const http = {
	get: route("GET"),
	post: route("POST"),
	put: route("PUT"),
	delete: route("DELETE"),
	socket: socketRoute,
	error: (status, text) => new HttpError(status, text),
	respond,
	file: (volume, path) => {
		if (!volume?.[FILE_ANSWER]) throw new TypeError("http.file: the first argument must come from storage.volume");
		return { [FILE_ANSWER]: insideVolume(volume[FILE_ANSWER], path) }
	},
	HttpError
}

const insideVolume = (root, path) => {
	const clean = posix.normalize(`/${String(path ?? "")}`);
	if (clean.split("/").includes("..")) throw new HttpError(400, "the path leaves the volume");
	return join(root, clean);
}

const missing = text => error => {
	throw error?.code === "ENOENT" || error?.code === "ENOTDIR" ? new HttpError(404, text) : error;
}

const entryOf = async (root, path) => {
	const full = insideVolume(root, path);
	const info = await stat(full);
	return {
		name: posix.basename(posix.normalize(`/${path}`)) || "/",
		path: posix.normalize(`/${path}`),
		kind: info.isDirectory() ? "folder" : "file",
		size: info.isDirectory() ? 0 : info.size,
		changedAt: info.mtimeMs
	}
}

const openVolume = name => {
	if (typeof name !== "string" || !/^[a-z0-9_-]+(\/[a-z0-9_-]+)*$/i.test(name)) throw new TypeError(`storage.volume: wrong volume name ${name}`);
	const root = join(VOLUMES_ROOT, name);
	return {
		[FILE_ANSWER]: root,
		name,
		async list(path = "/") {
			const folder = posix.normalize(`/${path}`);
			const names = await readdir(insideVolume(root, folder)).catch(missing(`no folder ${folder}`));
			const entries = await Promise.all(names.filter(item => !item.startsWith(".")).map(item => entryOf(root, posix.join(folder, item)).catch(() => null)));
			return entries.filter(Boolean).sort((left, right) => (left.kind === right.kind ? left.name.localeCompare(right.name) : left.kind === "folder" ? -1 : 1));
		},
		async read(path) {
			return new Uint8Array(await readFile(insideVolume(root, path)).catch(missing(`no file ${path}`)));
		},
		async write(path, data) {
			const full = insideVolume(root, path);
			await mkdir(posix.dirname(full.replaceAll("\\", "/")), { recursive: true });
			await writeFile(full, typeof data === "string" ? data : Buffer.from(data));
		},
		async move(from, to) {
			const target = insideVolume(root, to);
			await mkdir(posix.dirname(target.replaceAll("\\", "/")), { recursive: true });
			await rename(insideVolume(root, from), target);
		},
		async remove(path) {
			const trash = join(root, ".trash", `${Date.now()}-${posix.basename(posix.normalize(`/${path}`))}`);
			await mkdir(join(root, ".trash"), { recursive: true });
			await rename(insideVolume(root, path), trash).catch(async error => {
				if (error.code !== "EXDEV") throw error;
				await rm(insideVolume(root, path), { recursive: true });
			});
		},
		async info(path) {
			return entryOf(root, path).catch(error => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
		},
		watch(path, handler) {
			if (typeof handler !== "function") throw new TypeError("volume.watch: the handler must be a function");
			const base = posix.normalize(`/${path ?? ""}`);
			const pending = new Map();
			let timer = null;
			const flush = async () => {
				timer = null;
				const batch = [...pending];
				pending.clear();
				for (const [changed, type] of batch) {
					const entry = await entryOf(root, changed).catch(() => null);
					try {
						await handler({ kind: entry ? (type === "rename" ? "added" : "changed") : "removed", path: changed, entry });
					} catch (error) {
						log.error(`volume.watch("${base}") handler failed — ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
					}
				}
			}
			let watcher;
			try {
				watcher = watchFolder(insideVolume(root, base), { recursive: true }, (type, file) => {
					if (!file) return;
					const changed = posix.join(base, String(file).replaceAll("\\", "/"));
					if (changed.split("/").some(part => part.startsWith("."))) return;
					pending.set(changed, pending.get(changed) === "rename" ? "rename" : type);
					clearTimeout(timer);
					timer = setTimeout(() => void flush(), WATCH_SETTLE_MS);
				});
			} catch (error) {
				if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw new HttpError(404, `volume.watch: no folder ${base}`);
				throw error;
			}
			watcher.on("error", error => log.error(`volume.watch("${base}") stopped — ${error.message}`));
			return () => {
				clearTimeout(timer);
				watcher.close();
			}
		}
	}
}

const coreRequest = (path, method, body, contentType) => new Promise((resolve, reject) => {
	let proxy;
	try {
		proxy = new URL(process.env.HTTP_PROXY ?? "");
	} catch {
		reject(new Error("this works only inside Shelly"));
		return;
	}
	const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64");
	const data = body === undefined ? null : typeof body === "string" ? Buffer.from(body) : Buffer.from(body);
	const outgoing = httpRequest({
		host: proxy.hostname, port: Number(proxy.port || 80), method, agent: false, path,
		headers: { "proxy-authorization": `Basic ${auth}`, ...(data ? { "content-type": contentType, "content-length": String(data.length) } : {}) }
	}, answer => {
		const chunks = [];
		answer.on("data", chunk => chunks.push(chunk));
		answer.on("error", reject);
		answer.on("end", () => resolve({ status: answer.statusCode ?? 502, raw: Buffer.concat(chunks) }));
	});
	outgoing.on("error", reject);
	outgoing.end(data ?? undefined);
});

const coreCall = async (name, operation, method, query, body) => {
	const { status, raw } = await coreRequest(`/__core/remote/${name}/${operation}?${new URLSearchParams(query)}`, method, body, "application/octet-stream").catch(error => {
		throw error.message === "this works only inside Shelly" ? new Error("storage.remote works only inside Shelly") : error;
	});
	if (status === 403) throw new Error(`storage.remote: the project may not use "${name}" — add allow.remote("${name}") and let the owner allow it`);
	if (status === 404) throw new HttpError(404, `no file ${query.path}`);
	if (status >= 400) throw new Error(`storage.remote: "${name}" answered ${status}`);
	return raw;
}

const json = raw => (raw.length > 0 ? JSON.parse(raw.toString("utf8")) : null);

const openRemote = name => {
	if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) throw new TypeError(`storage.remote: wrong storage name ${name}`);
	return {
		name,
		async list(path = "/") {
			return json(await coreCall(name, "list", "GET", { path }));
		},
		async read(path) {
			return new Uint8Array(await coreCall(name, "read", "GET", { path }));
		},
		async write(path, data) {
			await coreCall(name, "write", "PUT", { path }, data);
		},
		async move(from, to) {
			await coreCall(name, "move", "POST", { path: from, to });
		},
		async remove(path) {
			await coreCall(name, "remove", "DELETE", { path });
		},
		async info(path) {
			return json(await coreCall(name, "info", "GET", { path }));
		}
	}
}

export const storage = {
	volume: openVolume,
	remote: openRemote
}

const DEVICE_PROBLEMS = {
	"device-offline": "the device is not on the network",
	"device-refused": "the device refused",
	"device-not-found": "there is no such device in the Devices section"
}

const deviceCall = async (name, operation, body) => {
	const { status, raw } = await coreRequest(`/__core/device/${name}/${operation}`, body === undefined ? "GET" : "POST", body === undefined ? undefined : JSON.stringify(body), "application/json").catch(error => {
		throw error.message === "this works only inside Shelly" ? new Error("devices work only inside Shelly") : error;
	});
	const answer = raw.length > 0 ? (() => {
		try {
			return JSON.parse(raw.toString("utf8"));
		} catch {
			return null;
		}
	})() : null;
	if (status === 403) throw new Error(`devices: the project may not use "${name}" — add allow.device("${name}") and let the owner allow it`);
	if (status >= 400) {
		const problem = DEVICE_PROBLEMS[answer?.code] ?? `answered ${status}`;
		const error = new Error(`devices: "${name}" — ${problem}${answer?.reason ? `: ${answer.reason}` : ""}`);
		error.code = answer?.code ?? "device-failed";
		throw error;
	}
	return answer;
}

const sourceOf = source => {
	if (typeof source === "string") return { url: source }
	if (!source || typeof source !== "object") throw new TypeError("device.play: give a link or { volume, path }");
	if (typeof source.url === "string") return { url: source.url, title: source.title }
	const volume = typeof source.volume === "string" ? source.volume : source.volume?.name;
	if (typeof volume !== "string" || typeof source.path !== "string") throw new TypeError("device.play: give a link or { volume, path }");
	return { volume, path: source.path, title: source.title }
}

const openDevice = name => {
	if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new TypeError(`devices.get: wrong device name ${name}`);
	return {
		name,
		status: () => deviceCall(name, "status"),
		play: async source => {
			await deviceCall(name, "play", sourceOf(source));
		},
		pause: async () => {
			await deviceCall(name, "pause", {});
		},
		resume: async () => {
			await deviceCall(name, "resume", {});
		},
		stop: async () => {
			await deviceCall(name, "stop", {});
		},
		seek: async seconds => {
			await deviceCall(name, "seek", { seconds: Number(seconds) });
		},
		volume: async level => {
			await deviceCall(name, "volume", { level: Number(level) });
		}
	}
}

export const devices = {
	get: openDevice
}

let opened = null;

const sqlValue = value => (typeof value === "boolean" ? Number(value) : value === undefined ? null : value instanceof Date ? value.toISOString() : value);

const openDatabase = async () => {
	if (opened) return opened;
	const { DatabaseSync } = await import("node:sqlite");
	mkdirSync(DATA_ROOT, { recursive: true });
	opened = new DatabaseSync(join(DATA_ROOT, "database.sqlite"));
	opened.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
	opened.exec("CREATE TABLE IF NOT EXISTS shelly_store (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
	opened.exec("CREATE TABLE IF NOT EXISTS shelly_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
	return opened;
}

const inTransaction = new AsyncLocalStorage();
let transactionDone = Promise.resolve();

const statement = async sql => {
	if (typeof sql !== "string") throw new TypeError("database: the query must be a string");
	if (!inTransaction.getStore()) await transactionDone;
	return (await openDatabase()).prepare(sql);
}

export const database = {
	async all(sql, ...values) {
		const query = await statement(sql);
		return query.all(...values.map(sqlValue)).map(row => ({ ...row }));
	},
	async get(sql, ...values) {
		const query = await statement(sql);
		const row = query.get(...values.map(sqlValue));
		return row ? { ...row } : null;
	},
	async run(sql, ...values) {
		const query = await statement(sql);
		const result = query.run(...values.map(sqlValue));
		return { changes: Number(result.changes), lastId: Number(result.lastInsertRowid) }
	},
	async transaction(run) {
		if (typeof run !== "function") throw new TypeError("database.transaction: pass a function");
		if (inTransaction.getStore()) return run();
		const previous = transactionDone;
		let finish;
		transactionDone = new Promise(resolve => {
			finish = resolve;
		});
		await previous;
		const db = await openDatabase();
		return inTransaction.run(true, async () => {
			db.exec("BEGIN IMMEDIATE");
			try {
				const result = await run();
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			} finally {
				finish();
			}
		});
	},
	async migrate(folder) {
		const root = join(APP_ROOT, posix.normalize(`/${String(folder ?? "")}`));
		const names = (await readdir(root).catch(missing(`no folder ${folder}`))).filter(name => name.endsWith(".sql")).sort();
		const db = await openDatabase();
		const applied = new Set(db.prepare("SELECT name FROM shelly_migrations").all().map(row => row.name));
		for (const name of names.filter(item => !applied.has(item))) {
			const sql = await readFile(join(root, name), "utf8");
			db.exec("BEGIN");
			try {
				db.exec(sql);
				db.prepare("INSERT INTO shelly_migrations (name, applied_at) VALUES (?, ?)").run(name, new Date().toISOString());
				db.exec("COMMIT");
			} catch (error) {
				db.exec("ROLLBACK");
				throw new Error(`database.migrate: ${name} failed — ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
}

export const store = {
	async get(key) {
		const row = (await statement("SELECT value FROM shelly_store WHERE key = ?")).get(String(key));
		return row ? JSON.parse(row.value) : null;
	},
	async set(key, value) {
		if (value === undefined) throw new TypeError("store.set: the value is missing");
		(await statement("INSERT INTO shelly_store (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")).run(String(key), JSON.stringify(value));
	},
	async remove(key) {
		(await statement("DELETE FROM shelly_store WHERE key = ?")).run(String(key));
	}
}

const derive = promisify(scrypt);
const PASSWORD_COST = 16384;
const PASSWORD_LIMIT = 1024;

const checkedPassword = text => {
	if (typeof text !== "string" || text.length === 0 || text.length > PASSWORD_LIMIT) throw new TypeError(`password: the password must be a string from 1 to ${PASSWORD_LIMIT} characters`);
	return text.normalize("NFKC");
}

export const password = {
	async hash(text) {
		const salt = randomBytes(16);
		const key = await derive(checkedPassword(text), salt, 32, { N: PASSWORD_COST, r: 8, p: 1 });
		return `scrypt$${PASSWORD_COST}$${salt.toString("base64url")}$${key.toString("base64url")}`;
	},
	async check(text, hash) {
		const [kind, cost, salt, key] = String(hash ?? "").split("$");
		if (kind !== "scrypt" || !salt || !key || !/^\d+$/.test(cost ?? "")) return false;
		const expected = Buffer.from(key, "base64url");
		const actual = await derive(checkedPassword(text), Buffer.from(salt, "base64url"), expected.length, { N: Number(cost), r: 8, p: 1 });
		return timingSafeEqual(actual, expected);
	}
}