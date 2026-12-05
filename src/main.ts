import type * as w8s from "@ngrok/webernetes";
import { checkSupport } from "unkernel";
import { DesktopClient, NAMESPACE, addDesktop, deleteDesktop, startCluster } from "./cluster.ts";
import type { DesktopInput, DesktopStatus } from "./protocol.ts";

const $ = <T extends HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
const statusEl = $<HTMLSpanElement>("#cluster-status");
const addButton = $<HTMLButtonElement>("#add");
const nodesEl = $<HTMLElement>("#nodes");

interface DesktopView {
	client: DesktopClient;
	card: HTMLElement;
	seq: number;
	status: DesktopStatus | undefined;
	busy: boolean;
	lastPoll: number;
}

const views = new Map<string, DesktopView>();
let viewing: DesktopView | undefined;
let nextIndex = 1;

async function main(): Promise<void> {
	const support = await checkSupport();
	if (!crossOriginIsolated || !support.ok) {
		statusEl.textContent = `this browser can't run it: ${[
			...(crossOriginIsolated ? [] : ["page is not cross-origin isolated"]),
			...support.problems,
		].join("; ")}`;
		return;
	}
	const cluster = await startCluster();
	for (const node of ["node-1", "node-2", "node-3"]) nodeColumn(node);
	statusEl.textContent = "cluster up: 3 nodes";
	await cluster.informer("pods", (type, pod) => onPod(cluster, type, pod), { namespace: NAMESPACE }).start();

	addButton.disabled = false;
	addButton.onclick = () => void spawn(cluster);
	const initial = Number(new URLSearchParams(location.search).get("desktops") ?? 2);
	for (let i = 0; i < initial; i++) await spawn(cluster);

	setInterval(() => tick(), 100);
	wireViewer();
}

async function spawn(cluster: w8s.Cluster): Promise<void> {
	const ref = await addDesktop(cluster, nextIndex++);
	const view: DesktopView = {
		client: new DesktopClient(cluster, ref),
		card: podCard(cluster, ref.name),
		seq: -1,
		status: undefined,
		busy: false,
		lastPoll: 0,
	};
	views.set(ref.name, view);
	nodeColumn("pending").append(view.card);
}

function onPod(cluster: w8s.Cluster, type: string, pod: w8s.V1Pod): void {
	const name = pod.metadata?.name;
	if (!name || !pod.metadata?.labels?.desktop) return;
	const view = views.get(name);
	if (!view) return;
	if (type === "delete") {
		view.card.remove();
		views.delete(name);
		if (viewing === view) closeViewer();
		return;
	}
	const column = nodeColumn(pod.spec?.nodeName ?? "pending");
	if (view.card.parentElement !== column) column.append(view.card);

	const container = pod.status?.containerStatuses?.[0];
	const ready = container?.ready === true;
	const phase = pod.metadata.deletionTimestamp ? "Terminating" : pod.status?.phase ?? "Pending";
	setBadge(view.card, ".phase", phase, phase === "Running" ? "ok" : phase === "Terminating" ? "bad" : "warn");
	setBadge(view.card, ".ready", ready ? "Ready" : "NotReady", ready ? "ok" : "muted");
	const restarts = container?.restartCount ?? 0;
	setBadge(view.card, ".restarts", `restarts ${restarts}`, restarts ? "warn" : "muted");
	$<HTMLElement>(".ip", view.card).textContent = pod.status?.podIP ?? "";
	void cluster;
}

function nodeColumn(node: string): HTMLElement {
	let col = nodesEl.querySelector<HTMLElement>(`.node[data-node="${node}"] .pods`);
	if (col) return col;
	const section = document.createElement("section");
	section.className = "node";
	section.dataset.node = node;
	section.innerHTML = `<h2>${node === "pending" ? "unscheduled" : node}</h2><div class="pods"></div>`;
	if (node === "pending") nodesEl.prepend(section);
	else nodesEl.append(section);
	col = $<HTMLElement>(".pods", section);
	return col;
}

function podCard(cluster: w8s.Cluster, name: string): HTMLElement {
	const card = document.createElement("article");
	card.className = "pod";
	card.innerHTML = `
		<div class="pod-head"><b></b><span class="badge phase"></span><span class="badge ready"></span><span class="badge restarts"></span></div>
		<div class="screen"><div class="placeholder">waiting for the pod…</div></div>
		<p class="detail"><span class="ip"></span> <span class="text"></span></p>
		<form class="exec"><input spellcheck="false" /><pre></pre></form>
		<div class="pod-foot"><button class="open">open desktop</button><button class="delete">delete pod</button></div>`;
	$<HTMLElement>("b", card).textContent = name;
	const input = $<HTMLInputElement>(".exec input", card);
	input.placeholder = `kubectl exec ${name} -- uname -a`;
	const out = $<HTMLPreElement>(".exec pre", card);
	$<HTMLFormElement>(".exec", card).onsubmit = async (e) => {
		e.preventDefault();
		const argv = input.value.trim().split(/\s+/).filter(Boolean);
		if (!argv.length) return;
		out.textContent = `$ ${argv.join(" ")}\n…`;
		const r = await cluster.exec(NAMESPACE, name, "desktop", argv).catch((err: unknown) => ({
			exitCode: -1, stdout: "", stderr: String(err),
		}));
		out.textContent = `$ ${argv.join(" ")}\n${r.stdout}${r.stderr}${r.exitCode ? `(exit ${r.exitCode})` : ""}`;
	};
	$<HTMLButtonElement>(".open", card).onclick = () => openViewer(name);
	$<HTMLElement>(".screen", card).onclick = () => openViewer(name);
	$<HTMLButtonElement>(".delete", card).onclick = async (e) => {
		(e.currentTarget as HTMLButtonElement).disabled = true;
		await deleteDesktop(cluster, name);
	};
	return card;
}

function setBadge(card: HTMLElement, sel: string, text: string, tone: "ok" | "warn" | "bad" | "muted"): void {
	const el = $<HTMLElement>(sel, card);
	el.textContent = text;
	el.className = `badge ${sel.slice(1)} ${tone}`;
}

function tick(): void {
	const now = performance.now();
	for (const view of views.values()) {
		const interval = view === viewing ? 100 : view.status?.phase === "running" ? 700 : 1000;
		if (view.busy || now - view.lastPoll < interval) continue;
		view.busy = true;
		view.lastPoll = now;
		void poll(view).finally(() => (view.busy = false));
	}
}

async function poll(view: DesktopView): Promise<void> {
	if (view.status?.phase !== "running" || view.seq < 0) {
		view.status = await view.client.status();
		$<HTMLElement>(".text", view.card).textContent = view.status
			? `${view.status.phase}: ${view.status.detail}`
			: "not reachable through its service yet";
	}
	if (view.status?.phase !== "running") return;
	const frame = await view.client.frame(view.seq);
	if (!frame) return;
	view.seq = frame.seq;
	const src = `data:image/jpeg;base64,${frame.jpeg}`;
	const screen = $<HTMLElement>(".screen", view.card);
	let img = screen.querySelector("img");
	if (!img) {
		screen.replaceChildren((img = document.createElement("img")));
		img.alt = "";
		img.draggable = false;
	}
	img.src = src;
	if (view === viewing) viewerScreen.src = src;
}

const viewer = $<HTMLDivElement>("#viewer");
const viewerScreen = $<HTMLImageElement>("#viewer-screen");
let queue: DesktopInput[] = [];
let pendingMove: DesktopInput | undefined;
let sending = false;

function openViewer(name: string): void {
	const view = views.get(name);
	if (!view) return;
	viewing = view;
	$<HTMLElement>("#viewer-title").textContent = `${name} via NodePort ${view.client.ref.nodePort}`;
	viewerScreen.src = $<HTMLImageElement>(".screen img", view.card)?.src ?? "";
	viewer.hidden = false;
	viewerScreen.focus();
}

function closeViewer(): void {
	if (viewing) void viewing.client.input([{ t: "release" }]);
	viewing = undefined;
	viewer.hidden = true;
	queue = [];
	pendingMove = undefined;
}

function send(ev: DesktopInput): void {
	if (pendingMove) {
		queue.push(pendingMove);
		pendingMove = undefined;
	}
	queue.push(ev);
	void flush();
}

async function flush(): Promise<void> {
	if (sending || !viewing) return;
	if (pendingMove) {
		queue.push(pendingMove);
		pendingMove = undefined;
	}
	if (!queue.length) return;
	const batch = queue;
	queue = [];
	sending = true;
	await viewing.client.input(batch);
	sending = false;
	void flush();
}

function pointer(e: MouseEvent): { x: number; y: number } {
	const r = viewerScreen.getBoundingClientRect();
	return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
}

function wireViewer(): void {
	$<HTMLButtonElement>("#viewer-close").onclick = closeViewer;
	viewerScreen.addEventListener("pointermove", (e) => {
		pendingMove = { t: "move", ...pointer(e) };
		void flush();
	});
	viewerScreen.addEventListener("pointerdown", (e) => {
		e.preventDefault();
		viewerScreen.focus();
		send({ t: "move", ...pointer(e) });
		send({ t: "button", button: e.button, down: true });
	});
	viewerScreen.addEventListener("pointerup", (e) => send({ t: "button", button: e.button, down: false }));
	viewerScreen.addEventListener("contextmenu", (e) => e.preventDefault());
	viewerScreen.addEventListener("wheel", (e) => {
		e.preventDefault();
		send({ t: "wheel", clicks: e.deltaY < 0 ? 1 : -1 });
	}, { passive: false });
	const key = (down: boolean) => (e: KeyboardEvent) => {
		if (!viewing || document.activeElement !== viewerScreen) return;
		e.preventDefault();
		send({ t: "key", code: e.code, down });
	};
	window.addEventListener("keydown", key(true));
	window.addEventListener("keyup", key(false));
	viewerScreen.addEventListener("blur", () => viewing && send({ t: "release" }));
}

main().catch((err: unknown) => {
	statusEl.textContent = `failed: ${err instanceof Error ? err.message : String(err)}`;
	console.error(err);
});
