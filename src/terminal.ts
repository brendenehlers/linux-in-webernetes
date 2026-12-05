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
		fontFamily: "ui-monospace, Menlo, Consolas, monospace",
		fontSize: 13,
		cursorBlink: true,
		theme: { background: "#0a0f1d", foreground: "#e2e8f0", cursor: "#38bdf8" },
	});
	const fit = new FitAddon();
	term.loadAddon(fit);
	term.open(el);
	fit.fit();
	new ResizeObserver(() => fit.fit()).observe(el);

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
