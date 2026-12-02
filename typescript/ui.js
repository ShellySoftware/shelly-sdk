const ROOT_META = document.querySelector('meta[name="shelly-root"]');
const ROOT = ROOT_META ? new URL(ROOT_META.getAttribute("content") ?? "./", document.baseURI) : new URL("../", import.meta.url);
const PAGE = new URL(document.URL);

const at = path => new URL(path.replace(/^\/+/, ""), ROOT);

class ApiError extends Error {
	constructor(status, code, text) {
		super(text || code || `HTTP ${status}`);
		this.status = status;
		this.code = code;
	}
}

const answer = async response => {
	const text = await response.text();
	const data = text ? JSON.parse(text) : null;
	if (!response.ok) throw new ApiError(response.status, data?.code ?? null, data?.text ?? null);
	return data;
}

const call = (method, path, body) => fetch(at(`api/${String(path).replace(/^\/+/, "")}`), {
	method,
	headers: body === undefined ? {} : { "content-type": "application/json" },
	body: body === undefined ? undefined : JSON.stringify(body)
}).then(answer);

export const settings = Object.freeze(await fetch(at("__shelly/settings.json")).then(answer).catch(() => ({})));

export const api = {
	get: path => call("GET", path),
	post: (path, body) => call("POST", path, body),
	put: (path, body) => call("PUT", path, body),
	delete: path => call("DELETE", path),
	upload: (path, file, options = {}) => new Promise((resolve, reject) => {
		const request = new XMLHttpRequest();
		request.open("POST", at(`api/${String(path).replace(/^\/+/, "")}`));
		request.setRequestHeader("content-type", file.type || "application/octet-stream");
		request.upload.onprogress = event => event.lengthComputable && options.onProgress?.(event.loaded / event.total);
		request.onload = () => answer(new Response(request.responseText, { status: request.status })).then(resolve, reject);
		request.onerror = () => reject(new ApiError(0, "network", "the upload did not go through"));
		request.send(file);
	}),
	ApiError
}

const MEDIA_TYPES = {
	jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", avif: "image/avif",
	mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska",
	mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", flac: "audio/flac"
}

const mediaLink = (volume, path) => at(`media?${new URLSearchParams({ volume, path })}`).href;

const typeOf = path => MEDIA_TYPES[String(path).split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

export const media = {
	async image(volume, path) {
		const response = await fetch(mediaLink(volume, path));
		if (!response.ok) await answer(response);
		const blob = await response.blob();
		const url = URL.createObjectURL(blob);
		return { url, type: blob.type || typeOf(path), size: blob.size, revoke: () => URL.revokeObjectURL(url) }
	},
	async video(volume, path) {
		return { url: mediaLink(volume, path), type: typeOf(path), size: null, revoke: () => undefined }
	},
	async audio(volume, path) {
		return { url: mediaLink(volume, path), type: typeOf(path), size: null, revoke: () => undefined }
	}
}

const listeners = { theme: new Set(), language: new Set() }
const SYSTEM_DARK = matchMedia("(prefers-color-scheme: dark)");
const GIVEN_THEME = PAGE.searchParams.get("theme");
const GIVEN_LANGUAGE = PAGE.searchParams.get("language");
const state = {
	theme: GIVEN_THEME === "dark" || GIVEN_THEME === "light" ? GIVEN_THEME : SYSTEM_DARK.matches ? "dark" : "light",
	language: (GIVEN_LANGUAGE ?? navigator.language).startsWith("ru") ? "ru" : "en"
}

const change = (key, value) => {
	if (typeof value !== "string" || value === state[key]) return;
	state[key] = value;
	listeners[key].forEach(listener => listener(value));
}

addEventListener("message", event => {
	if (event.source !== parent || event.data?.type !== "shelly:app") return;
	for (const key of ["theme", "language"]) change(key, event.data[key]);
});

if (GIVEN_THEME === null) SYSTEM_DARK.addEventListener("change", event => change("theme", event.matches ? "dark" : "light"));

export const app = {
	get theme() {
		return state.theme;
	},
	get language() {
		return state.language;
	},
	on(event, handler) {
		listeners[event]?.add(handler);
		return () => listeners[event]?.delete(handler);
	},
	toast(text, options = {}) {
		parent.postMessage({ type: "shelly:toast", text: String(text), tone: options.tone ?? "neutral" }, "*");
	}
}

const SOCKET_RETRY_MS = 1000;
const SOCKET_RETRY_LIMIT_MS = 30_000;
const SOCKET_QUEUE = 100;

export const socket = path => {
	const handlers = new Map();
	const queue = [];
	const state = { connection: null, timer: null, delay: SOCKET_RETRY_MS, isClosed: false }
	const address = () => {
		const url = at(`api/${String(path).replace(/^\/+/, "")}`);
		url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
		return url;
	}
	const emit = (event, data) => handlers.get(event)?.forEach(handler => handler(data));
	const open = () => {
		const connection = new WebSocket(address());
		state.connection = connection;
		connection.onopen = () => {
			state.delay = SOCKET_RETRY_MS;
			queue.splice(0).forEach(message => connection.send(message));
			emit("open", null);
		}
		connection.onmessage = event => {
			let message;
			try {
				message = JSON.parse(event.data);
			} catch {
				return emit("message", event.data);
			}
			if (typeof message?.event === "string") emit(message.event, message.data ?? null);
			else emit("message", message);
		}
		connection.onclose = () => {
			if (state.connection !== connection) return;
			state.connection = null;
			emit("close", null);
			if (state.isClosed) return;
			state.timer = setTimeout(open, state.delay);
			state.delay = Math.min(state.delay * 2, SOCKET_RETRY_LIMIT_MS);
		}
	}
	open();
	return {
		get isOpen() {
			return state.connection?.readyState === WebSocket.OPEN;
		},
		send(event, data) {
			const message = JSON.stringify({ event, data: data === undefined ? null : data });
			if (state.connection?.readyState === WebSocket.OPEN) state.connection.send(message);
			else if (!state.isClosed && queue.length < SOCKET_QUEUE) queue.push(message);
		},
		on(event, handler) {
			const list = handlers.get(event) ?? new Set();
			list.add(handler);
			handlers.set(event, list);
			return () => list.delete(handler);
		},
		close() {
			state.isClosed = true;
			clearTimeout(state.timer);
			queue.length = 0;
			state.connection?.close();
		}
	}
}

const LIVE_RETRY_MS = 1000;
const LIVE_RETRY_LIMIT_MS = 30_000;
const liveHandlers = new Map();
const liveLast = new Map();
const liveState = { source: null, timer: null, delay: LIVE_RETRY_MS }
const IS_APP_FRAME = parent !== window && (location.protocol === "shelly-app:" || location.hostname === "shelly-app.localhost");

const deliverLive = message => {
	if (typeof message?.channel !== "string") return;
	liveLast.set(message.channel, message.data);
	liveHandlers.get(message.channel)?.forEach(handler => handler(message.data));
}

addEventListener("message", event => {
	if (event.source !== parent || event.data?.type !== "shelly:live" || !liveState.source) return;
	deliverLive(event.data);
});

const openLive = () => {
	if (IS_APP_FRAME) {
		liveState.source = { close: () => parent.postMessage({ type: "shelly:live-stop" }, "*") }
		parent.postMessage({ type: "shelly:live-start" }, "*");
		return;
	}
	const source = new EventSource(at("__shelly/live"));
	liveState.source = source;
	source.onopen = () => {
		liveState.delay = LIVE_RETRY_MS;
	}
	source.onmessage = event => {
		try {
			deliverLive(JSON.parse(event.data));
		} catch {
			return;
		}
	}
	source.onerror = () => {
		if (source.readyState !== EventSource.CLOSED || liveState.source !== source) return;
		liveState.source = null;
		liveState.timer = setTimeout(() => {
			liveState.timer = null;
			if (liveHandlers.size > 0) openLive();
		}, liveState.delay);
		liveState.delay = Math.min(liveState.delay * 2, LIVE_RETRY_LIMIT_MS);
	}
}

const closeLive = () => {
	liveState.source?.close();
	liveState.source = null;
	clearTimeout(liveState.timer);
	liveState.timer = null;
	liveState.delay = LIVE_RETRY_MS;
}

export const live = {
	on(channel, handler) {
		const handlers = liveHandlers.get(channel) ?? new Set();
		handlers.add(handler);
		liveHandlers.set(channel, handlers);
		if (liveLast.has(channel)) queueMicrotask(() => handlers.has(handler) && handler(liveLast.get(channel)));
		if (!liveState.source && !liveState.timer) openLive();
		return () => {
			handlers.delete(handler);
			if (handlers.size === 0) liveHandlers.delete(channel);
			if (liveHandlers.size === 0) closeLive();
		}
	}
}