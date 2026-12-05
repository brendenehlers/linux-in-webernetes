import { defineConfig } from "vite";

// unkernel runs each pod's kernel in a Web Worker with shared memory, which
// needs a cross-origin isolated page.
const headers = {
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
	server: { headers },
	preview: { headers },
	optimizeDeps: { exclude: ["unkernel"] },
	worker: { format: "es" },
	build: { target: "esnext" },
});
