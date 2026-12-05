import type { NetBackend, NetConnection, NetConnectionEvents } from "unkernel";

export interface HttpRequest {
	method: string;
	url: URL;
	headers: Headers;
	body: Uint8Array;
	/** Aborted when the guest closes the connection. */
	signal: AbortSignal;
}

export type HttpReply =
	| { kind: "body"; status: number; contentType: string; body: string }
	/** Chunked, for watches: each yielded string is sent as it comes. */
	| { kind: "stream"; status: number; contentType: string; chunks: AsyncIterable<string> }
	| { kind: "websocket"; protocol: string; run(ws: WebSocketPeer): Promise<void> };

export type HttpHandler = (req: HttpRequest) => Promise<HttpReply>;

export interface WebSocketPeer {
	send(data: Uint8Array): void;
	close(): void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * A NetBackend that answers TCP connections to one host name with `handler`,
 * speaking HTTP/1.1 (and WebSocket after an upgrade) itself. fetchRoutes()
 * only answers plain request/response HTTP, and kubectl exec needs a
 * WebSocket.
 */
export function httpHostBackend(names: readonly string[], address: string, handler: HttpHandler): NetBackend {
	return {
		lookup: async (name) => {
			const bare = name.toLowerCase().replace(/\.$/, "");
			if (names.some((n) => bare === n || bare.startsWith(`${n}.`))) return [address];
			throw new Error(`no such host: ${name}`);
		},
		connect: (addr, ev) => {
			if (addr.host !== address) {
				queueMicrotask(() => ev.onClose(new Error(`connection refused: ${addr.host}:${addr.port}`)));
				return closedConnection;
			}
			return new HttpConnection(addr.host, ev, handler);
		},
	};
}

const closedConnection: NetConnection = {
	write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0,
};

class HttpConnection implements NetConnection {
	readonly buffered = 0;
	private input: Uint8Array = new Uint8Array(0);
	private busy = false;
	private closed = false;
	private inputEnded = false;
	private ws: ((data: Uint8Array) => void) | undefined;
	private readonly abort = new AbortController();

	constructor(private readonly host: string, private readonly ev: NetConnectionEvents, private readonly handler: HttpHandler) {
		queueMicrotask(() => ev.onConnect());
	}

	write(data: Uint8Array): void {
		if (this.ws) return this.ws(data);
		this.input = concat(this.input, data);
		void this.pump();
	}

	/** The guest half-closed: answer what it sent, then close. */
	end(): void {
		this.inputEnded = true;
		if (!this.busy && !this.ws) this.close();
	}

	destroy(): void {
		this.close();
	}

	pause(): void {}
	resume(): void {}

	private send(data: string | Uint8Array): void {
		if (!this.closed) this.ev.onData(typeof data === "string" ? encoder.encode(data) : data);
	}

	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.abort.abort();
		this.ev.onEnd();
		this.ev.onClose(null);
	}

	private async pump(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		try {
			for (let req = this.parse(); req && !this.closed; req = this.parse()) {
				const reply = await this.handler(req).catch((e: unknown): HttpReply => ({
					kind: "body", status: 500, contentType: "text/plain", body: String(e),
				}));
				await this.reply(req, reply);
				if (this.ws) return;
			}
		} finally {
			this.busy = false;
		}
		if (this.inputEnded && !this.ws) this.close();
	}

	private parse(): HttpRequest | undefined {
		const end = indexOf(this.input, "\r\n\r\n");
		if (end < 0) return undefined;
		const [line = "", ...lines] = decoder.decode(this.input.subarray(0, end)).split("\r\n");
		const [method = "GET", target = "/"] = line.split(" ");
		const headers = new Headers();
		for (const l of lines) {
			const i = l.indexOf(":");
			if (i > 0) headers.append(l.slice(0, i).trim(), l.slice(i + 1).trim());
		}
		let rest: Uint8Array = this.input.subarray(end + 4);
		let body: Uint8Array;
		if (headers.get("transfer-encoding")?.toLowerCase().includes("chunked")) {
			const decoded = dechunk(rest);
			if (!decoded) return undefined;
			[body, rest] = decoded;
		} else {
			const length = Number(headers.get("content-length") ?? 0);
			if (rest.length < length) return undefined;
			body = rest.slice(0, length);
			rest = rest.subarray(length);
		}
		this.input = rest.slice();
		const url = new URL(target, `http://${headers.get("host") ?? this.host}`);
		return { method, url, headers, body, signal: this.abort.signal };
	}

	private async reply(req: HttpRequest, reply: HttpReply): Promise<void> {
		if (reply.kind === "body") {
			const body = encoder.encode(reply.body);
			this.send(head(reply.status, { "Content-Type": reply.contentType, "Content-Length": String(body.length) }));
			this.send(body);
			return;
		}
		if (reply.kind === "stream") {
			this.send(head(reply.status, { "Content-Type": reply.contentType, "Transfer-Encoding": "chunked" }));
			try {
				for await (const chunk of reply.chunks) {
					if (this.closed) return;
					const bytes = encoder.encode(chunk);
					this.send(`${bytes.length.toString(16)}\r\n`);
					this.send(bytes);
					this.send("\r\n");
				}
			} finally {
				this.send("0\r\n\r\n");
			}
			return;
		}
		const key = req.headers.get("sec-websocket-key") ?? "";
		const digest = await crypto.subtle.digest("SHA-1", encoder.encode(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`));
		this.send(head(101, {
			Upgrade: "websocket",
			Connection: "Upgrade",
			"Sec-WebSocket-Accept": btoa(String.fromCharCode(...new Uint8Array(digest))),
			"Sec-WebSocket-Protocol": reply.protocol,
		}));
		const frames = new WebSocketFrames(() => this.close());
		this.ws = (data) => frames.push(data);
		if (this.input.length) frames.push(this.input);
		await reply.run({
			send: (data) => this.send(wsFrame(0x2, data)),
			close: () => {
				this.send(wsFrame(0x8, new Uint8Array([0x03, 0xe8])));
				this.close();
			},
		});
	}
}

/** Reads the client's frames only to notice a close. */
class WebSocketFrames {
	private buf: Uint8Array = new Uint8Array(0);
	constructor(private readonly onClose: () => void) {}

	push(data: Uint8Array): void {
		this.buf = concat(this.buf, data);
		for (;;) {
			if (this.buf.length < 2) return;
			const opcode = this.buf[0]! & 0x0f;
			const masked = (this.buf[1]! & 0x80) !== 0;
			let len = this.buf[1]! & 0x7f;
			let off = 2;
			if (len === 126) {
				if (this.buf.length < 4) return;
				len = (this.buf[2]! << 8) | this.buf[3]!;
				off = 4;
			} else if (len === 127) {
				if (this.buf.length < 10) return;
				len = Number(new DataView(this.buf.buffer, this.buf.byteOffset + 2, 8).getBigUint64(0));
				off = 10;
			}
			const total = off + (masked ? 4 : 0) + len;
			if (this.buf.length < total) return;
			this.buf = this.buf.slice(total);
			if (opcode === 0x8) return this.onClose();
		}
	}
}

function wsFrame(opcode: number, payload: Uint8Array): Uint8Array {
	const n = payload.length;
	const header = n < 126 ? [0x80 | opcode, n]
		: n < 65536 ? [0x80 | opcode, 126, n >> 8, n & 0xff]
		: [0x80 | opcode, 127, 0, 0, 0, 0, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
	return concat(new Uint8Array(header), payload);
}

const REASONS: Record<number, string> = {
	101: "Switching Protocols", 200: "OK", 201: "Created", 202: "Accepted", 400: "Bad Request", 404: "Not Found",
	405: "Method Not Allowed", 409: "Conflict", 415: "Unsupported Media Type", 422: "Unprocessable Entity", 500: "Internal Server Error",
};

function head(status: number, headers: Record<string, string>): string {
	const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
	return `HTTP/1.1 ${status} ${REASONS[status] ?? "Status"}\r\n${lines}\r\n`;
}

function dechunk(data: Uint8Array): [body: Uint8Array, rest: Uint8Array] | undefined {
	const parts: Uint8Array[] = [];
	let off = 0;
	for (;;) {
		const eol = indexOf(data.subarray(off), "\r\n");
		if (eol < 0) return undefined;
		const size = parseInt(decoder.decode(data.subarray(off, off + eol)), 16);
		off += eol + 2;
		if (size === 0) {
			if (data.length < off + 2) return undefined;
			return [parts.reduce(concat, new Uint8Array(0)), data.subarray(off + 2)];
		}
		if (data.length < off + size + 2) return undefined;
		parts.push(data.subarray(off, off + size));
		off += size + 2;
	}
}

function indexOf(data: Uint8Array, needle: string): number {
	const n = encoder.encode(needle);
	outer: for (let i = 0; i <= data.length - n.length; i++) {
		for (let j = 0; j < n.length; j++) if (data[i + j] !== n[j]) continue outer;
		return i;
	}
	return -1;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}
