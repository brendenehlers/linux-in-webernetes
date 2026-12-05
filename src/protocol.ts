// The HTTP contract between a desktop pod and anything that views it. The
// viewer only ever reaches a pod through webernetes (a Service and
// cluster.fetch), so everything crosses as strings.

export const DESKTOP_PORT = 6080;
export const SCREEN = { width: 1280, height: 800 } as const;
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
