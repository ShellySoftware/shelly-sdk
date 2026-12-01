import { createHash, randomUUID } from "node:crypto";

const HANDSHAKE_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MESSAGE_BYTES = 1024 * 1024;
const PING_MS = 25_000;
const EVENT_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;
const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa }

export const acceptKey = key => createHash("sha1").update(`${key}${HANDSHAKE_GUID}`).digest("base64");

const frameOf = (opcode, payload) => {
	const length = payload.length;
	let head;
	if (length < 126) head = Buffer.from([0x80 | opcode, length]);
	else if (length < 65_536) {
		head = Buffer.alloc(4);
		head[0] = 0x80 | opcode;
		head[1] = 126;
		head.writeUInt16BE(length, 2);
	} else {
		head = Buffer.alloc(10);
		head[0] = 0x80 | opcode;
		head[1] = 127;
		head.writeBigUInt64BE(BigInt(length), 2);
	}
	return Buffer.concat([head, payload]);
}

const closeFrame = (code, reason = "") => {
	const text = Buffer.from(reason.slice(0, 100), "utf8");
	const payload = Buffer.alloc(2 + text.length);
	payload.writeUInt16BE(code, 0);
	text.copy(payload, 2);
	return frameOf(OPCODE.close, payload);
}

export const openSocket = (connection, head, info, handler, log) => {
	const handlers = new Map();
	const closeHandlers = new Set();
	let buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
	let message = null;
	let isOpen = true;
	let isAlive = true;

	const report = (where, error) => log.error(`http.socket("${info.route}") ${where} failed — ${error instanceof Error ? error.stack ?? error.message : String(error)}`);

	const run = (list, data) => {
		for (const listener of [...(list ?? [])]) {
			try {
				const result = listener(data);
				if (result instanceof Promise) result.catch(error => report("handler", error));
			} catch (error) {
				report("handler", error);
			}
		}
	}

	const finish = () => {
		if (!isOpen) return;
		isOpen = false;
		clearInterval(ping);
		run(closeHandlers, null);
	}

	const drop = () => {
		connection.destroy();
		finish();
	}

	const close = (code = 1000, reason = "") => {
		if (!isOpen) return;
		connection.end(closeFrame(code, reason));
		finish();
	}

	const deliver = (opcode, payload) => {
		if (opcode === OPCODE.binary) return run(handlers.get("message"), new Uint8Array(payload));
		const text = payload.toString("utf8");
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			return run(handlers.get("message"), text);
		}
		if (typeof parsed?.event === "string" && EVENT_NAME.test(parsed.event)) return run(handlers.get(parsed.event), parsed.data ?? null);
		run(handlers.get("message"), parsed);
	}

	const handle = (opcode, isFinal, payload) => {
		if (opcode === OPCODE.close) return close();
		if (opcode === OPCODE.ping) return connection.write(frameOf(OPCODE.pong, payload));
		if (opcode === OPCODE.pong) {
			isAlive = true;
			return;
		}
		if (opcode === OPCODE.text || opcode === OPCODE.binary) {
			if (message) return close(1002, "a new message started before the last one ended");
			message = { opcode, parts: [payload], size: payload.length }
		} else if (opcode === OPCODE.continuation) {
			if (!message) return close(1002, "a continuation without a message");
			message.parts.push(payload);
			message.size += payload.length;
		} else return close(1002, "unknown frame");
		if (message.size > MESSAGE_BYTES) return close(1009, "the message is bigger than 1 MB");
		if (!isFinal) return;
		const { opcode: kind, parts } = message;
		message = null;
		deliver(kind, Buffer.concat(parts));
	}

	const parse = () => {
		while (isOpen && buffer.length >= 2) {
			const isFinal = (buffer[0] & 0x80) !== 0;
			const opcode = buffer[0] & 0x0f;
			const isMasked = (buffer[1] & 0x80) !== 0;
			let length = buffer[1] & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (buffer.length < 4) return;
				length = buffer.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (buffer.length < 10) return;
				const big = buffer.readBigUInt64BE(2);
				if (big > BigInt(MESSAGE_BYTES)) return close(1009, "the message is bigger than 1 MB");
				length = Number(big);
				offset = 10;
			}
			if (!isMasked) return close(1002, "a client frame must be masked");
			if (length > MESSAGE_BYTES) return close(1009, "the message is bigger than 1 MB");
			if (buffer.length < offset + 4 + length) return;
			const mask = buffer.subarray(offset, offset + 4);
			const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
			for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index & 3];
			buffer = buffer.subarray(offset + 4 + length);
			handle(opcode, isFinal, payload);
		}
	}

	const ping = setInterval(() => {
		if (!isAlive) return drop();
		isAlive = false;
		connection.write(frameOf(OPCODE.ping, Buffer.alloc(0)));
	}, PING_MS);

	const socket = {
		id: randomUUID(),
		path: info.path,
		params: info.params,
		query: info.query,
		ip: info.ip,
		isOwner: info.isOwner,
		get isOpen() {
			return isOpen;
		},
		send(event, data) {
			if (typeof event !== "string" || !EVENT_NAME.test(event)) throw new TypeError("socket.send: the event is letters, digits and : . _ -, up to 64 characters");
			if (!isOpen) return;
			const payload = Buffer.from(JSON.stringify({ event, data: data === undefined ? null : data }), "utf8");
			if (payload.length > MESSAGE_BYTES) throw new RangeError("socket.send: the data is bigger than 1 MB");
			connection.write(frameOf(OPCODE.text, payload));
		},
		on(event, listener) {
			const list = handlers.get(event) ?? new Set();
			list.add(listener);
			handlers.set(event, list);
			return () => list.delete(listener);
		},
		onClose(listener) {
			closeHandlers.add(listener);
			return () => closeHandlers.delete(listener);
		},
		close: () => close(1000)
	}

	connection.setNoDelay(true);
	connection.setTimeout(0);
	connection.on("data", chunk => {
		buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
		parse();
	});
	connection.on("end", () => {
		connection.end();
		finish();
	});
	connection.on("close", finish);
	connection.on("error", drop);

	try {
		const result = handler(socket);
		if (result instanceof Promise) result.catch(error => report("handler", error));
	} catch (error) {
		report("handler", error);
	}
	parse();
	return socket;
}