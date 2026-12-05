import type * as w8s from "@ngrok/webernetes";
import { checkSupport } from "unkernel";
import { DESKTOPS, DesktopClient, createDesktops, isDesktopImage, scaleDesktops, startCluster } from "./cluster.ts";
import type { DesktopInput, DesktopPhase } from "./protocol.ts";
import { screens, type DesktopScreen } from "./screens.ts";
import { mountShell, type Shell } from "./terminal.ts";

const STATUS_INTERVAL_MS = 1000;
const THUMBNAIL_INTERVAL_MS = 250;
const MAX_EVENTS = 40;
const MAX_REPLICA_DOTS = 12;
const UNSCHEDULED = "";

const $ = <T extends HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};

type Tone = "ok" | "warn" | "bad" | "muted";

interface DesktopView {
	uid: string;
	name: string;
	namespace: string;
	nodeName: string;
	tile: HTMLElement;
	state: { label: string; tone: Tone };
	client: DesktopClient | undefined;
	busy: boolean;
	lastPoll: number;
	/** The pod's screen as last drawn: its frameSeq, when, and the pixels (reused for each frame). */
	drawn: number;
	lastDraw: number;
	pixels: ImageData | undefined;
	/** Something other than black has been drawn since the screen came up. */
	painted: boolean;
}

interface NodePanel {
	el: HTMLElement;
	desktops: HTMLElement;
	others: HTMLElement;
	ready: HTMLElement;
}

const views = new Map<string, DesktopView>();
const otherPods = new Map<string, { chip: HTMLElement; nodeName: string }>();
const nodes = new Map<string, NodePanel>();
const events = new Map<string, { event: w8s.CoreV1Event; count: number; at: number }>();
let focused: DesktopView | undefined;
let unreadEvents = false;
let shell: Shell | undefined;

const wall = $<HTMLElement>("#wall");
const focusView = $<HTMLElement>("#focus");
const focusScreen = $<HTMLCanvasElement>("#focus-screen");

async function main(): Promise<void> {
	const support = await checkSupport();
	if (!crossOriginIsolated || !support.ok) {
		wall.append(el("p", "hint", ["Unsupported browser.", ...(crossOriginIsolated ? [] : ["The page is not cross-origin isolated."]), ...support.problems].join(" ")));
		return;
	}
	const cluster = await startCluster();
	nodePanel(UNSCHEDULED);
	shell = mountShell($("#terminal"), cluster);
	wireDrawer();
	wireEvents();
	wireFocus();

	await cluster.informer("nodes", (type, node) => onNode(type, node)).start();
	await cluster.informer("pods", (type, pod) => onPod(cluster, type, pod)).start();
	await cluster.informer("deployments", (type, d) => onDeployment(type, d)).start();
	await cluster.informer("events", (type, e) => onEvent(type, e)).start();

	await createDesktops(cluster, Number(new URLSearchParams(location.search).get("desktops") ?? 1));
	const add = $<HTMLButtonElement>("#add");
	const remove = $<HTMLButtonElement>("#remove");
	// One scale at a time: each reads the replicas the last one wrote.
	let scaling = Promise.resolve();
	const scaleBy = (delta: number) => () => {
		scaling = scaling.then(() => scaleDesktops(cluster, delta)).catch((err: unknown) => console.warn("scale failed", err));
	};
	add.onclick = scaleBy(1);
	remove.onclick = scaleBy(-1);
	add.disabled = remove.disabled = false;

	setInterval(renderEvents, 5000);
	requestAnimationFrame(render);
}


function nodePanel(name: string): NodePanel {
	const existing = nodes.get(name);
	if (existing) return existing;
	const section = el("section", name === UNSCHEDULED ? "node unscheduled" : "node");
	section.dataset.node = name;
	const head = el("div", "node-head");
	const ready = el("span", "dot tone-muted");
	head.append(ready, el("span", "node-name", name === UNSCHEDULED ? "unscheduled" : name));
	const body = el("div", "node-body");
	const desktops = el("div", "desktops");
	const others = el("div", "others");
	body.append(desktops, others);
	section.append(head, body);
	const panel = { el: section, desktops, others, ready };
	nodes.set(name, panel);
	// Unscheduled first, then nodes by name.
	const after = [...nodes.keys()].filter((n) => n !== UNSCHEDULED && n > name).sort()[0];
	if (name === UNSCHEDULED) wall.prepend(section);
	else wall.insertBefore(section, after ? nodes.get(after)!.el : null);
	return panel;
}

function onNode(type: string, node: w8s.V1Node): void {
	const name = node.metadata?.name;
	if (!name) return;
	if (type === "delete") {
		nodes.get(name)?.el.remove();
		nodes.delete(name);
		return;
	}
	const panel = nodePanel(name);
	const ready = node.status?.conditions?.find((c) => c.type === "Ready")?.status === "True";
	panel.ready.className = `dot ${ready ? "tone-ok" : "tone-bad"}`;
	panel.ready.title = ready ? "Ready" : "NotReady";
}



function podState(pod: w8s.V1Pod): { label: string; tone: Tone } {
	if (pod.metadata?.deletionTimestamp) return { label: "Terminating", tone: "muted" };
	const container = pod.status?.containerStatuses?.[0];
	const waiting = container?.state?.waiting?.reason;
	if (waiting && waiting !== "ContainerCreating") return { label: waiting, tone: "bad" };
	switch (pod.status?.phase) {
		case "Running":
			return container?.ready ? { label: "Ready", tone: "ok" } : { label: "Starting", tone: "warn" };
		case "Succeeded":
			return { label: "Completed", tone: "muted" };
		case "Failed":
			return { label: "Failed", tone: "bad" };
		default:
			return { label: "Pending", tone: "warn" };
	}
}

function onPod(cluster: w8s.Cluster, type: string, pod: w8s.V1Pod): void {
	const uid = pod.metadata?.uid;
	if (!uid || pod.metadata?.namespace === "kube-system") return;
	if (!isDesktopImage(pod.spec?.containers[0]?.image)) return onOtherPod(type, pod, uid);

	let view = views.get(uid);
	if (type === "delete") {
		if (!view) return;
		view.tile.remove();
		views.delete(uid);
		if (focused === view) closeFocus();
		return;
	}
	if (!view) {
		view = {
			uid, name: pod.metadata!.name!, namespace: pod.metadata!.namespace ?? "default", nodeName: UNSCHEDULED,
			tile: el("article"), state: podState(pod), client: undefined, busy: false, lastPoll: 0,
			drawn: -1, lastDraw: 0, pixels: undefined, painted: false,
		};
		view.tile = desktopTile(cluster, view);
		views.set(uid, view);
	}
	if (!view.client && pod.status?.podIP) view.client = new DesktopClient(cluster, pod.status.podIP);
	view.nodeName = pod.spec?.nodeName ?? UNSCHEDULED;
	const panel = nodePanel(view.nodeName);
	if (view.tile.parentElement !== panel.desktops) panel.desktops.append(view.tile);

	view.state = podState(pod);
	const restarts = pod.status?.containerStatuses?.[0]?.restartCount ?? 0;
	$<HTMLElement>(".dot", view.tile).className = `dot tone-${view.state.tone}`;
	$<HTMLElement>(".tile-name", view.tile).title = `${view.name} · ${view.state.label}${restarts ? ` · ${restarts} restarts` : ""}`;
	$<HTMLElement>(".restarts", view.tile).textContent = restarts ? `↻${restarts}` : "";
	if (focused === view) updateFocusBar();
}

function onOtherPod(type: string, pod: w8s.V1Pod, uid: string): void {
	const existing = otherPods.get(uid);
	if (type === "delete") {
		existing?.chip.remove();
		otherPods.delete(uid);
		return;
	}
	const chip = existing?.chip ?? el("span", "podchip");
	const state = podState(pod);
	const ns = pod.metadata?.namespace === "default" ? "" : `${pod.metadata?.namespace}/`;
	chip.replaceChildren(el("span", `dot tone-${state.tone}`), document.createTextNode(`${ns}${pod.metadata?.name}`));
	chip.title = `${state.label} · ${pod.spec?.containers.map((c) => c.image).join(", ")}`;
	const nodeName = pod.spec?.nodeName ?? UNSCHEDULED;
	const panel = nodePanel(nodeName);
	if (chip.parentElement !== panel.others) panel.others.append(chip);
	otherPods.set(uid, { chip, nodeName });
}

/** A desktop pod: its screen (opens the focus view), state, name, restarts and delete. */
function desktopTile(cluster: w8s.Cluster, view: DesktopView): HTMLElement {
	const tile = el("article", "tile");
	const screen = el("button", "screen");
	screen.setAttribute("aria-label", `Open ${view.name}`);
	screen.append(statusOverlay());
	screen.onclick = () => openFocus(view);

	const foot = el("div", "tile-foot");
	const name = el("span", "tile-name mono", view.name.slice(view.name.lastIndexOf("-") + 1));
	const del = el("button", "delete");
	del.setAttribute("aria-label", `Delete ${view.name}`);
	del.title = "Delete pod (the deployment replaces it)";
	const disarm = () => {
		armed = undefined;
		del.classList.remove("armed");
	};
	let armed: ReturnType<typeof setTimeout> | undefined;
	del.onclick = async () => {
		if (!armed) {
			del.classList.add("armed");
			armed = setTimeout(disarm, 3000);
			return;
		}
		clearTimeout(armed);
		del.disabled = true;
		await cluster.api.corev1.deleteNamespacedPod({ name: view.name, namespace: view.namespace }).catch(() => {});
	};
	foot.append(el("span", "dot tone-muted"), name, el("span", "restarts mono"), del);
	tile.append(screen, foot);
	return tile;
}

const PHASE_WORDS: Record<DesktopPhase, string> = {
	installing: "preparing",
	booting: "booting",
	starting: "starting",
	running: "starting",
	failed: "failed",
	stopping: "stopping",
};

function statusOverlay(): HTMLElement {
	const overlay = el("div", "screen-status");
	overlay.append(el("div", "spinner"), el("div", "status-text", "pending"));
	return overlay;
}

function setStatus(holder: HTMLElement, word: string, detail = ""): void {
	const text = holder.querySelector<HTMLElement>(".status-text");
	if (!text) return;
	text.textContent = word;
	text.title = detail;
}

/**
 * Each animation frame: a running desktop's new pixels go straight from its
 * VM onto its tile (a few times a second) and the focus view (every frame).
 * A desktop with no screen yet shows the status it reports over the pod network.
 */
function render(now: number): void {
	for (const view of views.values()) {
		const screen = screens.get(view.uid);
		if (!screen) {
			showStatus(view, now);
			continue;
		}
		if (view !== focused && now - view.lastDraw < THUMBNAIL_INTERVAL_MS) continue;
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
	const holder = $<HTMLElement>(".screen", view.tile);
	let canvas = holder.querySelector("canvas");
	if (!canvas) {
		holder.prepend((canvas = document.createElement("canvas")));
		setStatus(holder, "loading xfce", "The VM is up; Xfce takes a minute or two to paint on one emulated CPU.");
	}
	if (!view.painted && (view.painted = hasPicture(view.pixels))) holder.querySelector(".screen-status")?.remove();
	for (const target of view === focused ? [canvas, focusScreen] : [canvas]) {
		if (target.width !== frame.width || target.height !== frame.height) {
			target.width = frame.width;
			target.height = frame.height;
		}
		target.getContext("2d")!.putImageData(view.pixels, 0, 0);
	}
}

/** Whether the screen shows anything yet: Xfce paints a while after the VM is up, and until then it is black. */
function hasPicture(pixels: ImageData): boolean {
	let lit = 0;
	for (let i = 0; i < pixels.data.length; i += 4 * 4099) if (pixels.data[i]! | pixels.data[i + 1]! | pixels.data[i + 2]!) lit++;
	return lit > 16;
}

function showStatus(view: DesktopView, now: number): void {
	const holder = $<HTMLElement>(".screen", view.tile);
	if (!holder.querySelector(".screen-status") || holder.querySelector("canvas")) {
		holder.replaceChildren(statusOverlay());
		view.drawn = -1;
		view.pixels = undefined;
		view.painted = false;
	}
	const client = view.client;
	if (!client || view.busy || now - view.lastPoll < STATUS_INTERVAL_MS) return;
	view.busy = true;
	view.lastPoll = now;
	void client.status().then((status) => {
		if (status) setStatus(holder, PHASE_WORDS[status.phase], status.detail);
	}).finally(() => (view.busy = false));
}


function openFocus(view: DesktopView): void {
	focused = view;
	view.drawn = -1;
	wall.hidden = true;
	focusView.hidden = false;
	updateFocusBar();
	shell?.blur();
	focusScreen.focus();
}

function closeFocus(): void {
	send({ t: "release" });
	const view = focused;
	focused = undefined;
	focusView.hidden = true;
	wall.hidden = false;
	view?.tile.querySelector<HTMLElement>(".screen")?.focus();
}

function updateFocusBar(): void {
	if (!focused) return;
	$<HTMLElement>("#focus-name").textContent = focused.name;
	$<HTMLElement>("#focus-node").textContent = focused.nodeName || "unscheduled";
	const state = $<HTMLElement>("#focus-state");
	state.className = `dot tone-${focused.state.tone}`;
	state.title = focused.state.label;
}

function send(ev: DesktopInput): void {
	if (focused) screens.get(focused.uid)?.input(ev);
}

function pointer(e: MouseEvent): { x: number; y: number } {
	const r = focusScreen.getBoundingClientRect();
	return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
}

function wireFocus(): void {
	$<HTMLButtonElement>("#focus-back").onclick = closeFocus;
	focusScreen.addEventListener("blur", () => send({ t: "release" }));
	focusScreen.addEventListener("pointermove", (e) => send({ t: "move", ...pointer(e) }));
	focusScreen.addEventListener("pointerdown", (e) => {
		e.preventDefault();
		focusScreen.focus();
		send({ t: "move", ...pointer(e) });
		send({ t: "button", button: e.button, down: true });
	});
	focusScreen.addEventListener("pointerup", (e) => send({ t: "button", button: e.button, down: false }));
	focusScreen.addEventListener("contextmenu", (e) => e.preventDefault());
	focusScreen.addEventListener("wheel", (e) => {
		e.preventDefault();
		send({ t: "wheel", clicks: e.deltaY < 0 ? 1 : -1 });
	}, { passive: false });
	const key = (down: boolean) => (e: KeyboardEvent) => {
		if (document.activeElement === focusScreen && focused) {
			e.preventDefault();
			e.stopPropagation();
			send({ t: "key", code: e.code, down });
			return;
		}
		if (down && e.key === "Escape" && focused && !(e.target as HTMLElement).closest("#drawer")) closeFocus();
	};
	window.addEventListener("keydown", key(true), true);
	window.addEventListener("keyup", key(false), true);
}


function onDeployment(type: string, d: w8s.V1Deployment): void {
	if (d.metadata?.name !== DESKTOPS.name || d.metadata?.namespace !== DESKTOPS.namespace) return;
	const desired = type === "delete" ? 0 : d.spec?.replicas ?? 0;
	const ready = type === "delete" ? 0 : d.status?.readyReplicas ?? 0;
	$<HTMLOutputElement>("#deploy-replicas").textContent = String(desired);
	const dots = $<HTMLElement>("#deploy-ready");
	dots.setAttribute("aria-label", `${ready} of ${desired} ready`);
	dots.title = `${ready}/${desired} ready`;
	dots.replaceChildren(...(desired > MAX_REPLICA_DOTS
		? [el("span", `mono tone-${ready === desired ? "ok" : "warn"}`, `${ready}/${desired}`)]
		: Array.from({ length: desired }, (_, i) => el("span", i < ready ? "replica ready" : "replica"))));
}

const eventTime = (e: w8s.CoreV1Event) => {
	const t = e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? e.metadata?.creationTimestamp;
	return t ? new Date(t as string | Date).getTime() : 0;
};

function ago(ms: number): string {
	const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	return `${Math.floor(s / 3600)}h`;
}

const eventObject = (e: w8s.CoreV1Event) => `${(e.involvedObject.kind ?? "").toLowerCase()}/${e.involvedObject.name}`;

/** Repeats of an event (the same reason, object and message) are one row with a count, as kubectl shows them. */
function onEvent(type: string, e: w8s.CoreV1Event): void {
	if (type === "delete" || e.metadata?.namespace === "kube-system") return;
	const key = `${e.reason}|${eventObject(e)}|${e.message}`;
	const row = events.get(key);
	if (row) {
		if (type === "add") row.count++;
		row.event = e;
		row.at = Math.max(row.at, eventTime(e));
	} else {
		events.set(key, { event: e, count: 1, at: eventTime(e) });
	}
	if (type === "add") unreadEvents = true;
	if (events.size > MAX_EVENTS) {
		const oldest = [...events].sort((a, b) => a[1].at - b[1].at)[0];
		if (oldest) events.delete(oldest[0]);
	}
	renderEvents();
}

function renderEvents(): void {
	const rows = [...events.values()].sort((a, b) => b.at - a.at);
	const open = !$<HTMLElement>("#events-panel").hidden;
	if (open) unreadEvents = false;
	$<HTMLElement>("#events-unread").hidden = !unreadEvents;
	const list = $<HTMLOListElement>("#events-list");
	if (!open) return;
	list.replaceChildren(...(rows.length ? rows.map(({ event: e, count, at }) => {
		const li = el("li", "event");
		const time = el("time", "", ago(at));
		time.dateTime = new Date(at).toISOString();
		const reason = el("span", `reason tone-${e.type === "Warning" ? "warn" : "muted"}`, e.reason ?? "");
		if (count > 1) reason.append(el("span", "repeat", ` ×${count}`));
		const head = el("div", "event-head");
		head.append(reason, el("span", "object", eventObject(e)));
		li.append(time, head, el("span", "message", e.message ?? ""));
		return li;
	}) : [el("li", "events-empty", "No events yet.")]));
}

function wireEvents(): void {
	const toggle = $<HTMLButtonElement>("#events-toggle");
	const panel = $<HTMLElement>("#events-panel");
	const set = (open: boolean) => {
		panel.hidden = !open;
		toggle.setAttribute("aria-expanded", String(open));
		if (open) renderEvents();
	};
	toggle.onclick = () => set(Boolean(panel.hidden));
	document.addEventListener("pointerdown", (e) => {
		if (!panel.hidden && !(e.target as HTMLElement).closest(".events")) set(false);
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && !panel.hidden) set(false);
	});
}


function wireDrawer(): void {
	const drawer = $<HTMLElement>("#drawer");
	const toggle = $<HTMLButtonElement>("#drawer-toggle");
	const set = (open: boolean) => {
		drawer.classList.toggle("closed", !open);
		toggle.setAttribute("aria-expanded", String(open));
		if (open) shell?.term.focus();
	};
	toggle.onclick = () => set(drawer.classList.contains("closed"));
	window.addEventListener("keydown", (e) => {
		if (e.ctrlKey && (e.code === "Backquote" || e.key === "`") && document.activeElement !== focusScreen) {
			e.preventDefault();
			set(drawer.classList.contains("closed"));
		}
	}, true);
}

main().catch((err: unknown) => {
	wall.append(el("p", "hint", err instanceof Error ? err.message : String(err)));
	console.error(err);
});
