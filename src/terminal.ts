import type * as w8s from "@ngrok/webernetes";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { RESOURCE_NAMES, VERBS, kubectl } from "./kubectl.ts";

const PROMPT = "\x1b[36m$\x1b[0m ";

export interface Shell {
	term: Terminal;
	blur(): void;
}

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

	const history: string[] = [];
	let line = "";
	let cursor = 0;
	let historyAt = 0;
	let busy = false;

	const write = (s: string) => term.write(s.replace(/\r?\n/g, "\r\n"));
	const redraw = () => {
		term.write(`\r\x1b[K${PROMPT}${line}`);
		const back = line.length - cursor;
		if (back > 0) term.write(`\x1b[${back}D`);
	};
	const prompt = () => {
		line = "";
		cursor = 0;
		term.write(`\r\n${PROMPT}`);
	};
	const insert = (s: string) => {
		line = line.slice(0, cursor) + s + line.slice(cursor);
		cursor += s.length;
		redraw();
	};

	const runLine = async (input: string) => {
		const words = splitWords(input);
		if (!words.length) return;
		history.push(input);
		const [cmd, ...args] = words;
		if (cmd === "clear") {
			term.clear();
			return;
		}
		if (cmd === "help") {
			write("This shell runs kubectl against the cluster in this tab. Try: kubectl get pods -o wide\n");
			return;
		}
		if (cmd !== "kubectl" && cmd !== "k") {
			write(`${cmd}: command not found\n`);
			return;
		}
		await kubectl(cluster, args, {
			out: (t) => write(t),
			err: (t) => write(`\x1b[31m${t}\x1b[0m`),
		});
	};

	const submit = async () => {
		const input = line;
		term.write("\r\n");
		busy = true;
		try {
			await runLine(input.trim());
		} catch (e) {
			write(`\x1b[31m${e instanceof Error ? e.message : String(e)}\x1b[0m\n`);
		}
		busy = false;
		historyAt = history.length;
		line = "";
		cursor = 0;
		term.write(PROMPT);
	};

	const complete = async () => {
		const before = line.slice(0, cursor);
		const words = splitWords(before);
		if (/\s$/.test(before) || !before) words.push("");
		const partial = words.at(-1) ?? "";
		const index = words.length - 1;
		let options: string[] = [];
		if (index === 0) options = ["kubectl", "clear", "help"];
		else if (index === 1) options = VERBS;
		else if (index === 2 && ["get", "describe", "delete"].includes(words[1]!)) options = RESOURCE_NAMES;
		else if (words[1] === "exec" || words.at(-2)?.match(/^(pods?|po)$/)) {
			const pods = await cluster.api.corev1.listNamespacedPod({ namespace: "default" });
			options = pods.items.map((p) => p.metadata?.name ?? "");
		}
		const matches = options.filter((o) => o.startsWith(partial));
		if (matches.length === 1) {
			insert(`${matches[0]!.slice(partial.length)} `);
		} else if (matches.length > 1) {
			const common = matches.reduce((a, b) => {
				let i = 0;
				while (i < a.length && a[i] === b[i]) i++;
				return a.slice(0, i);
			});
			if (common.length > partial.length) insert(common.slice(partial.length));
			else {
				term.write(`\r\n${matches.join("  ")}\r\n`);
				redraw();
			}
		}
	};

	term.onData((data) => {
		if (busy) return;
		if (data.length > 1 && !data.startsWith("\x1b")) {
			const [first, ...rest] = data.replace(/\r\n?/g, "\n").split("\n");
			insert(first!);
			if (rest.length) void submit();
			return;
		}
		switch (data) {
			case "\r":
				void submit();
				return;
			case "\x7f":
			case "\b":
				if (cursor > 0) {
					line = line.slice(0, cursor - 1) + line.slice(cursor);
					cursor--;
					redraw();
				}
				return;
			case "\x1b[3~":
				line = line.slice(0, cursor) + line.slice(cursor + 1);
				redraw();
				return;
			case "\x1b[D":
				if (cursor > 0) cursor--, term.write(data);
				return;
			case "\x1b[C":
				if (cursor < line.length) cursor++, term.write(data);
				return;
			case "\x1b[H":
			case "\x1bOH":
			case "\x01":
				cursor = 0;
				redraw();
				return;
			case "\x1b[F":
			case "\x1bOF":
			case "\x05":
				cursor = line.length;
				redraw();
				return;
			case "\x1b[A":
				if (historyAt > 0) {
					line = history[--historyAt]!;
					cursor = line.length;
					redraw();
				}
				return;
			case "\x1b[B":
				historyAt = Math.min(history.length, historyAt + 1);
				line = history[historyAt] ?? "";
				cursor = line.length;
				redraw();
				return;
			case "\x03":
				term.write("^C");
				prompt();
				return;
			case "\x0c":
				term.clear();
				redraw();
				return;
			case "\x15":
				line = line.slice(cursor);
				cursor = 0;
				redraw();
				return;
			case "\t":
				void complete();
				return;
		}
		if (data >= " " && !data.startsWith("\x1b")) insert(data);
	});

	term.write(PROMPT);
	return { term, blur: () => term.blur() };
}

function splitWords(s: string): string[] {
	const words: string[] = [];
	let cur = "";
	let quote: string | undefined;
	let has = false;
	for (const ch of s) {
		if (quote) {
			if (ch === quote) quote = undefined;
			else cur += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			has = true;
		} else if (/\s/.test(ch)) {
			if (cur || has) words.push(cur);
			cur = "";
			has = false;
		} else {
			cur += ch;
		}
	}
	if (cur || has) words.push(cur);
	return words;
}
