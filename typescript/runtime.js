import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { acceptKey, openSocket } from "./socket.js";
import { extname } from "node:path";
import { register } from "node:module";

register("./resolve-hook.js", import.meta.url);

const { CUSTOM_ANSWER, FILE_ANSWER, http, listeners, liveClients, liveLast, log, routes, sockets } = await import("./index.js");
const { registered, runJob, setJobEnabled, startJobs } = await import("./jobs.js");

const FILE_TYPES = {
	".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".txt": "text/plain; charset=utf-8",
	".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
	".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".wav": "audio/wav",
	".pdf": "application/pdf", ".zip": "application/zip"
}

const sendFile = async (request, response, file) => {
	const info = await stat(file).catch(() => null);
	if (!info?.isFile()) throw http.error(404, "no such file");
	const headers = { "content-type": FILE_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "accept-ranges": "bytes" }
	const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "");
	if (range && (range[1] || range[2])) {
		const start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
		const end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
		if (start > end || start >= info.size) {
			response.writeHead(416, { "content-range": `bytes */${info.size}` });
			return response.end();
		}
		response.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${info.size}`, "content-length": end - start + 1 });
		return createReadStream(file, { start, end }).pipe(response);
	}
	response.writeHead(200, { ...headers, "content-length": info.size });
	createReadStream(file).pipe(response);
}

const PORT = 3000;
const BODY_LIMIT = 64 * 1024 * 1024;
const ENTRY = process.env.SHELLY_ENTRY ?? "/app/src/main.ts";

const matchPath = (pattern, path) => {
	const wanted = pattern.split("/").filter(Boolean);
	const given = path.split("/").filter(Boolean);
	if (wanted.length !== given.length) return null;
	const params = {}
	for (const [index, part] of wanted.entries()) {
		if (part.startsWith(":")) params[part.slice(1)] = decodeURIComponent(given[index]);
		else if (part !== given[index]) return null;
	}
	return params;
}

const readBody = request => new Promise((resolve, reject) => {
	const chunks = [];
	let size = 0;
	request.on("data", chunk => {
		size += chunk.length;
		if (size > BODY_LIMIT) {
			reject(http.error(413, "the body is too big"));
			request.destroy();
			return;
		}
		chunks.push(chunk);
	});
	request.on("end", () => {
		const raw = Buffer.concat(chunks);
		if (raw.length === 0) return resolve({ body: null, raw: null });
		const bytes = new Uint8Array(raw);
		if ((request.headers["content-type"] ?? "").includes("application/json")) {
			try {
				return resolve({ body: JSON.parse(raw.toString("utf8")), raw: bytes });
			} catch {
				return reject(http.error(400, "the body is not valid JSON"));
			}
		}
		resolve({ body: bytes, raw: bytes });
	});
	request.on("error", reject);
});

const cookiesOf = header => Object.fromEntries((header ?? "").split(";").flatMap(part => {
	const at = part.indexOf("=");
	if (at < 1) return [];
	const value = part.slice(at + 1).trim();
	try {
		return [[part.slice(0, at).trim(), decodeURIComponent(value)]];
	} catch {
		return [[part.slice(0, at).trim(), value]];
	}
}));

const INTERNAL_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "cookie"]);

const visibleHeaders = headers => Object.fromEntries(Object.entries(headers).filter(([name, value]) => (
	typeof value === "string" && !INTERNAL_HEADERS.has(name) && !name.startsWith("x-shelly-")
)));

const sendCustom = (response, answer) => {
	const headers = { ...answer.headers }
	let body = answer.body;
	if (body === undefined || body === null) body = Buffer.alloc(0);
	else if (typeof body === "string") {
		headers["content-type"] ??= "text/plain; charset=utf-8";
		body = Buffer.from(body, "utf8");
	} else if (body instanceof Uint8Array) {
		headers["content-type"] ??= "application/octet-stream";
		body = Buffer.from(body);
	} else {
		headers["content-type"] ??= "application/json; charset=utf-8";
		body = Buffer.from(JSON.stringify(body), "utf8");
	}
	if (answer.cookies.length > 0) headers["x-shelly-cookies"] = Buffer.from(JSON.stringify(answer.cookies)).toString("base64");
	response.writeHead(answer.status, { ...headers, "content-length": body.length });
	response.end(body);
}

const send = (response, status, data) => {
	const body = data === undefined ? "" : JSON.stringify(data);
	response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
	response.end(body);
}

const JOB_PATH = /^\/__shelly\/jobs\/([a-z0-9-]{1,40})\/(run|enable|disable)$/;
const EVENT_PATH = /^\/__shelly\/events\/([a-z]{1,20})$/;

const deliver = async (request, response, name) => {
	const handlers = listeners.get(name) ?? [];
	const { body } = await readBody(request).catch(() => ({ body: null }));
	const results = await Promise.allSettled(handlers.map(async handler => handler(body)));
	results.forEach(result => {
		if (result.status === "rejected") log.error(`server.on("${name}") failed — ${result.reason instanceof Error ? result.reason.stack ?? result.reason.message : String(result.reason)}`);
	});
	send(response, 200, { handled: handlers.length });
}
const MANUAL_RUN_WAIT_MS = 50_000;
const LIVE_PING_MS = 20_000;
const limitOf = (value, fallback) => {
	const number = Number(value);
	return Number.isInteger(number) && number >= 1 && number <= 10_000 ? number : fallback;
}
const LIVE_CLIENTS = limitOf(process.env.SHELLY_LIVE_PAGES, 500);

const openLive = (request, response) => {
	if (liveClients.size >= LIVE_CLIENTS) return send(response, 503, { code: "too-many-pages" });
	const isOwner = request.headers["x-shelly-owner"] === "1";
	response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
	response.write("retry: 3000\n\n");
	const client = { isOwner, write: payload => response.write(`data: ${payload}\n\n`) }
	for (const { payload, isPublic } of liveLast.values()) {
		if (isOwner || isPublic) client.write(payload);
	}
	liveClients.add(client);
	const ping = setInterval(() => response.write(": ping\n\n"), LIVE_PING_MS);
	const close = () => {
		clearInterval(ping);
		liveClients.delete(client);
	}
	request.on("close", close);
	response.on("error", close);
}

const internal = async (request, response, url) => {
	if (request.headers["x-shelly-internal"] !== "1") return send(response, 404, { code: "not-found" });
	if (request.method === "GET" && url.pathname === "/__shelly/live") return openLive(request, response);
	if (request.method !== "POST") return send(response, 404, { code: "not-found" });
	const event = EVENT_PATH.exec(url.pathname);
	if (event) return deliver(request, response, event[1]);
	const match = JOB_PATH.exec(url.pathname);
	const job = match ? registered.get(match[1]) : null;
	if (!job) return send(response, 404, { code: "not-found" });
	if (match[2] !== "run") {
		setJobEnabled(job, match[2] === "enable");
		return send(response, 200, { isEnabled: job.isEnabled });
	}
	const finished = await Promise.race([runJob(job), new Promise(resolve => setTimeout(() => resolve(null), MANUAL_RUN_WAIT_MS))]);
	send(response, finished ? 200 : 202, finished ?? { name: job.name, isRunning: true });
}

const server = createServer(async (request, response) => {
	const url = new URL(request.url ?? "/", "http://project");
	if (url.pathname.startsWith("/__shelly/")) return internal(request, response, url);
	const found = routes.flatMap(item => {
		if (item.method !== request.method) return [];
		const params = matchPath(item.path, url.pathname);
		return params ? [{ ...item, params }] : [];
	})[0];
	if (!found) return send(response, 404, { code: "not-found" });
	try {
		const { body, raw } = request.method === "GET" || request.method === "DELETE" ? { body: null, raw: null } : await readBody(request);
		const result = await found.handler({
			method: request.method,
			path: url.pathname,
			params: found.params,
			query: Object.fromEntries(url.searchParams),
			body,
			rawBody: raw,
			headers: visibleHeaders(request.headers),
			cookies: cookiesOf(request.headers.cookie),
			ip: typeof request.headers["x-shelly-ip"] === "string" ? request.headers["x-shelly-ip"] : null,
			isOwner: request.headers["x-shelly-owner"] === "1"
		});
		if (result?.[FILE_ANSWER]) return await sendFile(request, response, result[FILE_ANSWER]);
		if (result?.[CUSTOM_ANSWER]) return sendCustom(response, result[CUSTOM_ANSWER]);
		send(response, 200, result ?? null);
	} catch (error) {
		if (error?.[CUSTOM_ANSWER]) return sendCustom(response, error[CUSTOM_ANSWER]);
		if (error instanceof http.HttpError) return send(response, error.status, { code: "project-error", text: error.message });
		log.error(`${request.method} ${url.pathname} failed — ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
		send(response, 500, { code: "project-error", text: "the project failed to answer" });
	}
});

const SOCKETS_LIMIT = limitOf(process.env.SHELLY_SOCKETS, 1000);
let openSockets = 0;

const refuse = (connection, status, text) => connection.end(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);

server.on("upgrade", (request, connection, head) => {
	connection.on("error", () => connection.destroy());
	const url = new URL(request.url ?? "/", "http://project");
	const found = sockets.flatMap(item => {
		const params = matchPath(item.path, url.pathname);
		return params ? [{ ...item, params }] : [];
	})[0];
	const key = request.headers["sec-websocket-key"];
	if (!found) return refuse(connection, 404, "Not Found");
	if (String(request.headers.upgrade ?? "").toLowerCase() !== "websocket" || typeof key !== "string" || request.headers["sec-websocket-version"] !== "13") return refuse(connection, 400, "Bad Request");
	if (openSockets >= SOCKETS_LIMIT) return refuse(connection, 503, "Service Unavailable");
	connection.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${acceptKey(key)}\r\n\r\n`);
	openSockets++;
	const socket = openSocket(connection, head, {
		route: found.path,
		path: url.pathname,
		params: found.params,
		query: Object.fromEntries(url.searchParams),
		ip: typeof request.headers["x-shelly-ip"] === "string" ? request.headers["x-shelly-ip"] : null,
		isOwner: request.headers["x-shelly-owner"] === "1"
	}, found.handler, log);
	socket.onClose(() => openSockets--);
});

try {
	await import(ENTRY);
} catch (error) {
	log.error(`the project did not start — ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
	process.exit(1);
}

server.listen(PORT, () => {
	log.info(`listening, ${routes.length} routes${sockets.length > 0 ? `, ${sockets.length} sockets` : ""}`);
	startJobs(process.env.SHELLY_JOBS_ALLOWED === "1", new Set((process.env.SHELLY_DISABLED_JOBS ?? "").split(",").filter(Boolean)));
});

const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);