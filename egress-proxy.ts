import { lookup } from "node:dns/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { BlockList, connect, isIP, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, createWebSocketStream } from "ws";
import type { Plugin } from "vite";
import { EGRESS_PATH } from "./src/protocol.ts";

/**
 * A pod's way out of the cluster. The page carries each connection a pod
 * makes to its HTTP proxy (169.254.1.1:3128) over a WebSocket to
 * EGRESS_PATH, and this end hands it to an HTTP CONNECT proxy on loopback,
 * which dials the host the pod asked for. Only public addresses are dialed,
 * so a pod cannot reach this machine or its network, and only the page's
 * own origin may open the WebSocket.
 */

const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const) {
	PRIVATE.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) PRIVATE.addSubnet(net, bits, "ipv6");

async function publicAddress(host: string): Promise<{ address: string; family: number }> {
	const resolved = isIP(host) ? { address: host, family: isIP(host) } : await lookup(host);
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(resolved.address)?.[1];
	const address = mapped ?? resolved.address;
	const family = mapped ? 4 : resolved.family;
	if (PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4")) throw new Error(`${host} is not a public address`);
	return { address, family };
}

/** HTTP CONNECT only: the pod's client speaks TLS (or anything else) through the tunnel. */
function connectProxy(): Server {
	const server = createServer((_req, res) => {
		res.writeHead(405, { "content-type": "text/plain" }).end("only CONNECT is supported\n");
	});
	server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
		const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? "");
		if (!m) return void client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
		const [, host = "", port = ""] = m;
		publicAddress(host).then(
			({ address }) => {
				const upstream = connect(Number(port), address);
				upstream.once("connect", () => {
					client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
					if (head.length) upstream.write(head);
					upstream.pipe(client).on("error", () => upstream.destroy());
					client.pipe(upstream).on("error", () => client.destroy());
				});
				upstream.on("error", (err) => {
					if (client.writable) client.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n${err.message}\n`);
					client.destroy();
				});
				client.on("error", () => upstream.destroy());
			},
			(err: unknown) => client.end(`HTTP/1.1 403 Forbidden\r\n\r\n${err instanceof Error ? err.message : String(err)}\n`),
		);
	});
	return server.listen(0, "127.0.0.1");
}

function attach(httpServer: Server | null): void {
	if (!httpServer) return;
	const proxy = connectProxy();
	const wss = new WebSocketServer({ noServer: true });
	httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		if (new URL(req.url ?? "/", "http://x").pathname !== EGRESS_PATH) return;
		if (req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) {
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			const stream = createWebSocketStream(ws);
			const upstream = connect((proxy.address() as AddressInfo).port, "127.0.0.1");
			stream.pipe(upstream).on("error", () => stream.destroy());
			upstream.pipe(stream).on("error", () => upstream.destroy());
			stream.on("error", () => upstream.destroy());
			upstream.on("error", () => stream.destroy());
		});
	});
	httpServer.on("close", () => {
		proxy.close();
		wss.close();
	});
}

export const egressProxy: Plugin = {
	name: "egress-proxy",
	configureServer: (server) => attach(server.httpServer as Server | null),
	configurePreviewServer: (server) => attach(server.httpServer as Server | null),
};
