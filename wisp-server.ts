import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";
import type { Plugin } from "vite";
import { WISP_PATH } from "./src/protocol.ts";

/**
 * The VMs' way to the internet: a Wisp server (TCP and UDP streams over one
 * WebSocket) that unkernel's network stack connects to. It dials only public
 * addresses, after resolving names, so a guest cannot reach this machine or
 * its network, and only the page's own origin may connect.
 */
function attach(httpServer: Server | null): void {
	if (!httpServer) return;
	logging.set_level(logging.WARN);
	httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		if (new URL(req.url ?? "/", "http://x").pathname !== WISP_PATH) return;
		if (req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}`) {
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		wisp.routeRequest(req, socket, head);
	});
}

export const wispServer: Plugin = {
	name: "wisp-server",
	configureServer: (server) => attach(server.httpServer as Server | null),
	configurePreviewServer: (server) => attach(server.httpServer as Server | null),
};
