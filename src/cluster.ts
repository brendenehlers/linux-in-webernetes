import * as w8s from "@ngrok/webernetes";
import { DESKTOP_PORT, type DesktopFrame, type DesktopInput, type DesktopStatus } from "./protocol.ts";
import { POD_DISK_PREFIX, XfceImage } from "./xfce-image.ts";

export const NAMESPACE = "default";
const NODE_PORT_BASE = 30800;

export interface DesktopRef {
	name: string;
	nodePort: number;
}

/**
 * The cluster lives as long as the page, so every pod disk left in OPFS by an
 * earlier page belongs to a pod that no longer exists (unkernel keeps data
 * disks under kwdisk/<name>-<version>).
 */
async function collectOrphanDisks(): Promise<number> {
	const root = await navigator.storage.getDirectory();
	const dir = await root.getDirectoryHandle("kwdisk").catch(() => undefined);
	if (!dir) return 0;
	const names: string[] = [];
	for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) {
		if (name.startsWith(POD_DISK_PREFIX)) names.push(name);
	}
	for (const name of names) await dir.removeEntry(name, { recursive: true }).catch(() => {});
	return names.length;
}

export async function startCluster(): Promise<w8s.Cluster> {
	const orphans = await collectOrphanDisks();
	if (orphans) console.info(`removed ${orphans} pod disks left by an earlier page`);
	const cluster = new w8s.Cluster();
	cluster.registerImage(XfceImage);
	await cluster.init();
	return cluster;
}

/** A bare Pod plus a NodePort Service that selects only it, so each desktop is reachable on its own. */
export async function addDesktop(cluster: w8s.Cluster, index: number): Promise<DesktopRef> {
	const name = `xfce-${index}`;
	const nodePort = NODE_PORT_BASE + index;
	await cluster.apply([
		{
			apiVersion: "v1",
			kind: "Pod",
			metadata: { name, namespace: NAMESPACE, labels: { app: "xfce", desktop: name } },
			spec: {
				containers: [
					{
						name: "desktop",
						image: `${XfceImage.imageName}:${XfceImage.imageVersion}`,
						ports: [{ name: "desktop", containerPort: DESKTOP_PORT }],
						readinessProbe: {
							exec: { command: ["pgrep", "xfdesktop"] },
							initialDelaySeconds: 5,
							periodSeconds: 5,
							timeoutSeconds: 5,
						},
					},
				],
			},
		},
		{
			apiVersion: "v1",
			kind: "Service",
			metadata: { name, namespace: NAMESPACE },
			spec: {
				type: "NodePort",
				selector: { desktop: name },
				// The desktop serves its install progress before the readiness probe passes.
				publishNotReadyAddresses: true,
				ports: [{ port: DESKTOP_PORT, targetPort: DESKTOP_PORT, nodePort, protocol: "TCP" }],
			},
		},
	]);
	return { name, nodePort };
}

export async function deleteDesktop(cluster: w8s.Cluster, name: string): Promise<void> {
	await cluster.api.corev1.deleteNamespacedService({ name, namespace: NAMESPACE }).catch(() => {});
	await cluster.api.corev1.deleteNamespacedPod({ name, namespace: NAMESPACE }).catch(() => {});
}

/** Talks to one desktop pod the way an outside client would: through a node's NodePort. */
export class DesktopClient {
	constructor(private readonly cluster: w8s.Cluster, readonly ref: DesktopRef) {}

	private url(path: string): string {
		return `http://node-1:${this.ref.nodePort}${path}`;
	}

	async status(): Promise<DesktopStatus | undefined> {
		const r = await this.cluster.fetch(this.url("/status")).catch(() => undefined);
		return r && r.status === 200 ? (JSON.parse(r.body) as DesktopStatus) : undefined;
	}

	async frame(after: number): Promise<DesktopFrame | undefined> {
		const r = await this.cluster.fetch(this.url(`/frame?after=${after}`)).catch(() => undefined);
		return r && r.status === 200 ? (JSON.parse(r.body) as DesktopFrame) : undefined;
	}

	async input(events: DesktopInput[]): Promise<void> {
		await this.cluster.fetch(this.url("/input"), { method: "POST", body: JSON.stringify(events) }).catch(() => {});
	}
}
