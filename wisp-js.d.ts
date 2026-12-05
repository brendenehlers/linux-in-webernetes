declare module "@mercuryworkshop/wisp-js/server" {
	import type { IncomingMessage } from "node:http";
	import type { Duplex } from "node:stream";
	export const server: {
		routeRequest(request: IncomingMessage, socket: Duplex, head: Buffer): void;
	};
	export const logging: {
		readonly WARN: number;
		set_level(level: number): void;
	};
}
