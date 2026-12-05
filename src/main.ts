import type * as w8s from "@ngrok/webernetes";
import { checkSupport } from "unkernel";
import { DesktopClient, createDesktops, isDesktopImage, scaleDesktops, startCluster } from "./cluster.ts";
import type { DesktopInput, DesktopStatus } from "./protocol.ts";
import { screens, type DesktopScreen } from "./screens.ts";
import { mountShell, type Shell } from "./terminal.ts";

const STATUS_INTERVAL_MS = 1000;
const THUMBNAIL_INTERVAL_MS = 250;

const $ = <T extends HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
const statusEl = $<HTMLSpanElement>("#cluster-status");
const addButton = $<HTMLButtonElement>("#add");
const removeButton = $<HTMLButtonElement>("#remove");
const nodesEl = $<HTMLElement>("#nodes");

interface DesktopView {
	uid: string;
	name: string;
	card: HTMLElement;
	client: DesktopClient | undefined;
	/** Until the pod's screen is up, what it reports over the pod network. */
	status: DesktopStatus | undefined;
	busy: boolean;
	lastPoll: number;
	/** The pod's screen as last drawn: its frameSeq, when, and the pixels (reused for each frame). */
	drawn: number;
	lastDraw: number;
	pixels: ImageData | undefined;
}

const views = new Map<string, DesktopView>();
let viewing: DesktopView | undefined;
let shell: Shell | undefined;

async function main(): Promise<void> {
	const support = await checkSupport();
	if (!crossOriginIsolated || !support.ok) {
		statusEl.textContent = [...(crossOriginIsolated ? [] : ["page is not cross-origin isolated"]), ...support.problems].join("; ");
		return;
	}
	const cluster = await startCluster();
	for (const node of ["pending", "node-1", "node-2", "node-3"]) nodeColumn(node);
	statusEl.textContent = "";
	shell = mountShell($("#terminal"), cluster);
	await cluster.informer("pods", (type, pod) => onPod(cluster, type, pod)).start();

	await createDesktops(cluster, Number(new URLSearchParams(location.search).get("desktops") ?? 1));
	// One scale at a time: each reads the replicas the last one wrote.
	let scaling = Promise.resolve();
	const scaleBy = (delta: number) => () => {
		scaling = scaling.then(() => scaleDesktops(cluster, delta)).catch((err: unknown) => console.warn("scale failed", err));
	};
	addButton.onclick = scaleBy(1);
	removeButton.onclick = scaleBy(-1);
	addButton.disabled = removeButton.disabled = false;

	requestAnimationFrame(render);
	wireViewer();
}

function onPod(cluster: w8s.Cluster, type: string, pod: w8s.V1Pod): void {
	const uid = pod.metadata?.uid;
	if (!uid || !isDesktopImage(pod.spec?.containers[0]?.image)) return;
	let view = views.get(uid);
	if (type === "delete") {
		if (!view) return;
		view.card.remove();
		views.delete(uid);
		if (viewing === view) closeViewer();
		return;
	}
	if (!view) {
		const name = pod.metadata?.namespace === "default" ? pod.metadata.name! : `${pod.metadata?.namespace}/${pod.metadata?.name}`;
		view = {
			uid, name, card: podCard(cluster, pod), client: undefined, status: undefined, busy: false, lastPoll: 0,
			drawn: -1, lastDraw: 0, pixels: undefined,
		};
		views.set(uid, view);
	}
	if (!view.client && pod.status?.podIP) view.client = new DesktopClient(cluster, pod.status.podIP);

	const column = nodeColumn(pod.spec?.nodeName ?? "pending");
	if (view.card.parentElement !== column) column.append(view.card);
	const container = pod.status?.containerStatuses?.[0];
	const ready = container?.ready === true;
	const phase = pod.metadata?.deletionTimestamp ? "Terminating" : pod.status?.phase ?? "Pending";
	setBadge(view.card, ".phase", phase, phase === "Running" ? "ok" : phase === "Terminating" ? "bad" : "warn");
	setBadge(view.card, ".ready", ready ? "Ready" : "NotReady", ready ? "ok" : "muted");
	const restarts = container?.restartCount ?? 0;
	setBadge(view.card, ".restarts", restarts ? `${restarts} restarts` : "", "warn");
}

function nodeColumn(node: string): HTMLElement {
	const existing = nodesEl.querySelector<HTMLElement>(`.node[data-node="${node}"] .pods`);
	if (existing) return existing;
	const section = document.createElement("section");
	section.className = "node";
	section.dataset.node = node;
	section.innerHTML = `<h2>${node === "pending" ? "unscheduled" : node}</h2><div class="pods"></div>`;
	nodesEl.append(section);
	return $<HTMLElement>(".pods", section);
}

function podCard(cluster: w8s.Cluster, pod: w8s.V1Pod): HTMLElement {
	const name = pod.metadata!.name!;
	const namespace = pod.metadata!.namespace ?? "default";
	const card = document.createElement("article");
	card.className = "pod";
	card.innerHTML = `
		<div class="pod-head"><b></b><span class="badge phase"></span><span class="badge ready"></span><span class="badge restarts"></span><button class="delete" title="delete pod (its controller replaces it)">×</button></div>
		<div class="screen"><div class="placeholder"></div></div>`;
	$<HTMLElement>("b", card).textContent = name;
	$<HTMLElement>(".screen", card).onclick = () => openViewer(pod.metadata!.uid!);
	$<HTMLButtonElement>(".delete", card).onclick = async (e) => {
		(e.currentTarget as HTMLButtonElement).disabled = true;
		await cluster.api.corev1.deleteNamespacedPod({ name, namespace }).catch(() => {});
	};
	return card;
}

function setBadge(card: HTMLElement, sel: string, text: string, tone: "ok" | "warn" | "bad" | "muted"): void {
	const el = $<HTMLElement>(sel, card);
	el.textContent = text;
	el.className = `badge ${sel.slice(1)} ${tone}`;
}

/**
 * Each animation frame: a running desktop's new pixels go straight from its
 * VM onto its card (a few times a second) and the open viewer (every frame).
 * A desktop with no screen yet shows the status it reports over the pod network.
 */
function render(now: number): void {
	for (const view of views.values()) {
		const screen = screens.get(view.uid);
		if (!screen) {
			showStatus(view, now);
			continue;
		}
		if (view !== viewing && now - view.lastDraw < THUMBNAIL_INTERVAL_MS) continue;
		if (screen.frameSeq === view.drawn) {
			screen.requestFrame();
			continue;
		}
		draw(view, screen);
		view.lastDraw = now;
	}
	requestAnimationFrame(render);
}

function draw(view: DesktopView, screen: DesktopScreen): void {
	view.drawn = screen.frameSeq;
	const frame = screen.frame(view.pixels?.data);
	if (!frame) return;
	if (frame.data !== view.pixels?.data) {
		// The first frame, or a new mode: frame() made its own array, which may be shared memory.
		view.pixels = new ImageData(new Uint8ClampedArray(frame.data), frame.width, frame.height);
	}
	const holder = $<HTMLElement>(".screen", view.card);
	let canvas = holder.querySelector("canvas");
	if (!canvas) holder.replaceChildren((canvas = document.createElement("canvas")));
	for (const target of view === viewing ? [canvas, viewerScreen] : [canvas]) {
		if (target.width !== frame.width || target.height !== frame.height) {
			target.width = frame.width;
			target.height = frame.height;
		}
		target.getContext("2d")!.putImageData(view.pixels, 0, 0);
	}
}

function showStatus(view: DesktopView, now: number): void {
	const holder = $<HTMLElement>(".screen", view.card);
	if (!holder.querySelector(".placeholder")) {
		holder.innerHTML = `<div class="placeholder"></div>`;
		view.drawn = -1;
		view.pixels = undefined;
	}
	const client = view.client;
	if (!client || view.busy || now - view.lastPoll < STATUS_INTERVAL_MS) return;
	view.busy = true;
	view.lastPoll = now;
	void client.status().then((status) => {
		view.status = status;
		$<HTMLElement>(".placeholder", view.card).textContent = status?.detail ?? "";
	}).finally(() => (view.busy = false));
}

const viewer = $<HTMLDivElement>("#viewer");
const viewerScreen = $<HTMLCanvasElement>("#viewer-screen");

function openViewer(uid: string): void {
	const view = views.get(uid);
	if (!view || !screens.has(uid)) return;
	viewing = view;
	view.drawn = -1;
	$<HTMLElement>("#viewer-title").textContent = view.name;
	viewer.hidden = false;
	shell?.blur();
}

function closeViewer(): void {
	send({ t: "release" });
	viewing = undefined;
	viewer.hidden = true;
}

function send(ev: DesktopInput): void {
	if (viewing) screens.get(viewing.uid)?.input(ev);
}

function pointer(e: MouseEvent): { x: number; y: number } {
	const r = viewerScreen.getBoundingClientRect();
	return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
}

function wireViewer(): void {
	$<HTMLButtonElement>("#viewer-close").onclick = closeViewer;
	viewerScreen.addEventListener("pointermove", (e) => send({ t: "move", ...pointer(e) }));
	viewerScreen.addEventListener("pointerdown", (e) => {
		e.preventDefault();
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
		if (!viewing) return;
		e.preventDefault();
		e.stopPropagation();
		send({ t: "key", code: e.code, down });
	};
	window.addEventListener("keydown", key(true), true);
	window.addEventListener("keyup", key(false), true);
	window.addEventListener("blur", () => viewing && send({ t: "release" }));
}

main().catch((err: unknown) => {
	statusEl.textContent = `failed: ${err instanceof Error ? err.message : String(err)}`;
	console.error(err);
});
