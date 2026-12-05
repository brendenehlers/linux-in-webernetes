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
/** The Wisp server the VMs reach the internet through (see wisp-server.ts); the trailing slash is Wisp's. */
export const WISP_PATH = "/wisp/";

/** The cluster's Service range, and the range its nodes' pod CIDRs come from (clear of unkernel's 10.0.2.0/24). */
export const SERVICE_CIDR = "10.96.0.0/12";
export const POD_SUBNET = "10.244.0.0/16";
