import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { defineConfig, type Connect, type Plugin, type ProxyOptions } from "vite";
import { egressProxy } from "./egress-proxy.ts";

// unkernel runs each pod's kernel in a Web Worker with shared memory, which
// needs a cross-origin isolated page.
const isolation = {
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Embedder-Policy": "require-corp",
};

// Alpine's mirrors send no CORS headers, so a pod's apk reaches them through
// this same-origin path (see APK_MIRROR_PATH in src/protocol.ts).
const proxy: Record<string, ProxyOptions> = {
	"/apk-mirror": {
		target: "https://dl-cdn.alpinelinux.org",
		changeOrigin: true,
		rewrite: (path) => path.replace(/^\/apk-mirror/, ""),
	},
};

/** Container registries and their token services, which the page pulls images from (see REGISTRY_PATH in src/protocol.ts). */
const REGISTRY_HOSTS = new Set([
	"registry-1.docker.io", "auth.docker.io", "ghcr.io", "quay.io", "registry.k8s.io", "public.ecr.aws", "mcr.microsoft.com", "gcr.io",
]);
const PASSED_REQUEST = ["authorization", "accept", "range"];
const PASSED_RESPONSE = ["content-type", "content-length", "docker-content-digest", "www-authenticate", "content-range"];

/**
 * /registry/<host>/<path> is a GET of https://<host>/<path>, made by the dev
 * server because registries send no CORS headers. Redirects (blob storage on
 * a CDN) are followed here, so the page sees only the final response.
 */
const registry: Connect.NextHandleFunction = (req: IncomingMessage, res: ServerResponse, next) => {
	const m = /^\/registry\/([^/]+)(\/.*)$/.exec(req.url ?? "");
	if (!m) return next();
	const [, host = "", path = "/"] = m;
	if (!REGISTRY_HOSTS.has(host) && !host.endsWith(".pkg.dev")) {
		res.statusCode = 403;
		res.end(`registry host ${host} is not allowed`);
		return;
	}
	const headers: Record<string, string> = {};
	for (const name of PASSED_REQUEST) {
		const value = req.headers[name];
		if (typeof value === "string") headers[name] = value;
	}
	fetch(`https://${host}${path}`, { method: req.method === "HEAD" ? "HEAD" : "GET", headers, redirect: "follow" }).then(
		(upstream) => {
			res.statusCode = upstream.status;
			for (const name of PASSED_RESPONSE) {
				const value = upstream.headers.get(name);
				if (value !== null) res.setHeader(name, value);
			}
			if (!upstream.body) return void res.end();
			Readable.fromWeb(upstream.body as never).on("error", () => res.destroy()).pipe(res);
		},
		(err: unknown) => {
			res.statusCode = 502;
			res.end(`registry fetch failed: ${String(err)}`);
		},
	);
};

const registryProxy: Plugin = {
	name: "registry-proxy",
	configureServer: (server) => void server.middlewares.use(registry),
	configurePreviewServer: (server) => void server.middlewares.use(registry),
};

export default defineConfig({
	// webernetes is vendored as a submodule and built from source with the app.
	resolve: { alias: { "@ngrok/webernetes": fileURLToPath(new URL("vendor/webernetes/src/index.ts", import.meta.url)) } },
	plugins: [registryProxy, egressProxy],
	server: { headers: isolation, proxy },
	preview: { headers: isolation, proxy },
	optimizeDeps: { exclude: ["unkernel"] },
	worker: { format: "es" },
	build: { target: "esnext" },
});
