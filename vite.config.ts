import { fileURLToPath } from "node:url";
import { defineConfig, type ProxyOptions } from "vite";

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

export default defineConfig({
	// webernetes is vendored as a submodule and built from source with the app.
	resolve: { alias: { "@ngrok/webernetes": fileURLToPath(new URL("vendor/webernetes/src/index.ts", import.meta.url)) } },
	server: { headers: isolation, proxy },
	preview: { headers: isolation, proxy },
	optimizeDeps: { exclude: ["unkernel"] },
	worker: { format: "es" },
	build: { target: "esnext" },
});
