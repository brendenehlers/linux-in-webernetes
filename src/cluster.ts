import * as w8s from "@ngrok/webernetes";
import { DESKTOP_PORT, type DesktopFrame, type DesktopInput, type DesktopStatus } from "./protocol.ts";
import { POD_DISK_PREFIX, XfceImage } from "./xfce-image.ts";

export const DESKTOP_IMAGE = `${XfceImage.imageName}:${XfceImage.imageVersion}`;

export const isDesktopImage = (image: string | undefined) =>
	image === DESKTOP_IMAGE || image === XfceImage.imageName || image === `${XfceImage.imageName}:latest`;

/**
 * The cluster lives as long as the page, so every pod disk left in OPFS by an
 * earlier page belongs to a pod that no longer exists (unkernel keeps data
 * disks under kwdisk/<name>-<version>).
 */
async function collectOrphanDisks(): Promise<void> {
	const root = await navigator.storage.getDirectory();
	const dir = await root.getDirectoryHandle("kwdisk").catch(() => undefined);
	if (!dir) return;
	const names: string[] = [];
	for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) {
		if (name.startsWith(POD_DISK_PREFIX)) names.push(name);
	}
	for (const name of names) await dir.removeEntry(name, { recursive: true }).catch(() => {});
}

export async function startCluster(): Promise<w8s.Cluster> {
	await collectOrphanDisks();
	const cluster = new w8s.Cluster();
	cluster.registerImage(XfceImage);
	await cluster.init();
	return cluster;
}

/** A bare Pod; desktop images get their port and an in-guest readiness probe. */
export async function createDesktop(
	cluster: w8s.Cluster,
	name: string,
	namespace = "default",
	image = DESKTOP_IMAGE,
	command: string[] = [],
): Promise<void> {
	const desktop = isDesktopImage(image);
	await cluster.apply([
		{
			apiVersion: "v1",
			kind: "Pod",
			metadata: { name, namespace, labels: { run: name } },
			spec: {
				containers: [
					{
						name: desktop ? "desktop" : name,
						image,
						...(command.length && { command }),
						...(desktop && {
							ports: [{ name: "desktop", containerPort: DESKTOP_PORT }],
							readinessProbe: {
								exec: { command: ["pgrep", "xfdesktop"] },
								initialDelaySeconds: 5,
								periodSeconds: 5,
								timeoutSeconds: 5,
							},
						}),
					},
				],
			},
		},
	]);
}

/** Talks to one desktop pod over the pod network, from node-1. */
export class DesktopClient {
	constructor(private readonly cluster: w8s.Cluster, readonly podIP: string) {}

	private url(path: string): string {
		return `http://${this.podIP}:${DESKTOP_PORT}${path}`;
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
