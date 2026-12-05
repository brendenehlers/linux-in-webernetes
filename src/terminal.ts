import type * as w8s from "@ngrok/webernetes";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { Pty } from "unkernel";
import { spawnShell, startKubectlVm, type KubectlVm } from "./kubectl-vm.ts";

export interface Shell {
	term: Terminal;
	blur(): void;
}

/** xterm.js on a bash pty in the kubectl VM, respawned when it exits. */
export function mountShell(el: HTMLElement, cluster: w8s.Cluster): Shell {
	const term = new Terminal({
		fontFamily: '"JetBrains Mono", "Cascadia Code", ui-monospace, Menlo, Consolas, monospace',
		fontSize: 13,
		cursorBlink: true,
		theme: {
			background: "#0a0d12",
			foreground: "#d6dde8",
			cursor: "#22d3ee",
			selectionBackground: "#22d3ee40",
			black: "#11151d", red: "#f85149", green: "#3fb950", yellow: "#d29922",
			blue: "#58a6ff", magenta: "#bc8cff", cyan: "#22d3ee", white: "#d6dde8",
			brightBlack: "#5c6678",
		},
	});
	const fit = new FitAddon();
	term.loadAddon(fit);
	term.open(el);
	fit.fit();
	new ResizeObserver(() => fit.fit()).observe(el);

	term.attachCustomKeyEventHandler((e) => clipboardKey(term, e));

	let pty: Pty | undefined;
	term.onData((data) => void pty?.write(data));
	term.onResize(({ cols, rows }) => pty?.resize(cols, rows));

	const attach = async (vm: KubectlVm) => {
		for (;;) {
			pty = await spawnShell(vm, term.cols, term.rows);
			await pty.output.pipeTo(new WritableStream({ write: (bytes) => term.write(bytes) })).catch(() => {});
			await pty.ended.catch(() => {});
			pty = undefined;
			term.write("\r\n\x1b[2m[shell exited, starting a new one]\x1b[0m\r\n");
		}
	};

	startKubectlVm(cluster, (text) => term.write(`\x1b[2m${text}\x1b[0m`)).then(
		(vm) => attach(vm),
		(err: unknown) => term.write(`\r\n\x1b[31m${err instanceof Error ? err.message : String(err)}\x1b[0m\r\n`),
	);

	return { term, blur: () => term.blur() };
}

/**
 * Windows Terminal's keys: ctrl + c copies when text is selected and is
 * SIGINT otherwise, ctrl + shift + c always copies, and ctrl + v or
 * ctrl + shift + v pastes. Returning false keeps a key from the shell; for a
 * paste that lets the browser's paste event reach xterm, which writes the
 * text (bracketed when bash asks for it).
 */
function clipboardKey(term: Terminal, e: KeyboardEvent): boolean {
	if (e.type !== "keydown" || !e.ctrlKey || e.altKey || e.metaKey) return true;
	const key = e.key.toLowerCase();
	if (key === "v") return false;
	if (key !== "c" || !(e.shiftKey || term.hasSelection())) return true;
	e.preventDefault();
	if (term.hasSelection()) {
		void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
		if (!e.shiftKey) term.clearSelection();
	}
	return false;
}
