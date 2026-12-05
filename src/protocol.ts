// The HTTP contract between a desktop pod and anything in the cluster that
// views it, over webernetes' pod network, so everything crosses as strings.
// The page asks for status this way, but takes a running desktop's pixels and
// sends its input directly (src/screens.ts).

export const DESKTOP_PORT = 6080;
export const SCREEN = { width: 1280, height: 800 } as const;
/** Each desktop pod's VM. */
export const DESKTOP_VM = { memoryMiB: 512, cpus: 1 } as const;
export const APK_MIRROR_PATH = "/apk-mirror";

export type DesktopPhase = "booting" | "installing" | "starting" | "running" | "failed" | "stopping";

export interface DesktopStatus {
	phase: DesktopPhase;
	detail: string;
	frameSeq: number;
}

/** GET /frame: the latest screen as a base64 JPEG. */
export interface DesktopFrame {
	seq: number;
	width: number;
	height: number;
	jpeg: string;
}

/** POST /input: a batch of events, applied in order. Coordinates are 0..1 of the screen. */
export type DesktopInput =
	| { t: "move"; x: number; y: number }
	| { t: "button"; button: number; down: boolean }
	| { t: "wheel"; clicks: number }
	| { t: "key"; code: string; down: boolean }
	| { t: "release" };
export const REGISTRY_PATH = "/registry";
/** The WebSocket that carries a pod's proxied connection out of the cluster (see egress-proxy.ts). */
export const EGRESS_PATH = "/egress";
