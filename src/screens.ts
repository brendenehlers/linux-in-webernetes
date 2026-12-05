import type { DisplayFrame } from "unkernel";
import type { DesktopInput } from "./protocol.ts";

/** A running desktop's VM display and input devices, as the page uses them. */
export interface DesktopScreen {
	/** Changes when the VM has new pixels. */
	readonly frameSeq: number;
	/** The latest pixels as RGBA (into `out` when it fits); also asks the VM for newer ones. */
	frame(out?: Uint8ClampedArray): DisplayFrame | null;
	/** Asks the VM for newer pixels without converting the current ones. */
	requestFrame(): void;
	input(ev: DesktopInput): void;
}

/**
 * The page's side door to running desktops, by pod UID. Pixels and input go
 * straight between the page and the pod's VM, with no encoding, instead of as
 * JPEGs and JSON over the pod network. A desktop container adds its own entry
 * once Xfce is up and removes it when it stops. Its HTTP endpoints stay up for
 * everything inside the cluster.
 */
export const screens = new Map<string, DesktopScreen>();
