import * as w8s from "@ngrok/webernetes";
import { OciSource } from "./oci-image.ts";
import { CONTAINER_DISK_PREFIX } from "./pod-vm.ts";
import { DESKTOP_PORT, POD_SUBNET, SERVICE_CIDR, type DesktopStatus } from "./protocol.ts";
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
		if (name.startsWith(POD_DISK_PREFIX) || name.startsWith(CONTAINER_DISK_PREFIX)) names.push(name);
	}
	for (const name of names) await dir.removeEntry(name, { recursive: true }).catch(() => {});
}

export async function startCluster(options: { desktops: boolean }): Promise<w8s.Cluster> {
	await collectOrphanDisks();
	const cluster = new w8s.Cluster({ serviceCIDR: SERVICE_CIDR, podSubnet: POD_SUBNET });
	if (options.desktops) cluster.registerImage(XfceImage);
	cluster.addImageSource(new OciSource());
	await cluster.init();
	return cluster;
}

export const DESKTOPS = { name: "xfce", namespace: "default" } as const;

/** The Deployment that runs the desktops: each replica a desktop pod with its port and an in-guest readiness probe. */
export async function createDesktops(cluster: w8s.Cluster, replicas: number): Promise<void> {
	const labels = { app: DESKTOPS.name };
	await cluster.apply([
		{
			apiVersion: "apps/v1",
			kind: "Deployment",
			metadata: { name: DESKTOPS.name, namespace: DESKTOPS.namespace, labels },
			spec: {
				replicas,
				selector: { matchLabels: labels },
				template: {
					metadata: { labels },
					spec: {
						containers: [
							{
								name: "desktop",
								image: DESKTOP_IMAGE,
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
			},
		},
	]);
}

/** Changes the desktop Deployment's replicas by `delta`, never below zero. */
export async function scaleDesktops(cluster: w8s.Cluster, delta: number): Promise<void> {
	const scale = await cluster.api.appsv1.readNamespacedDeploymentScale(DESKTOPS);
	const replicas = Math.max(0, (scale.spec?.replicas ?? 0) + delta);
	await cluster.api.appsv1.replaceNamespacedDeploymentScale({ ...DESKTOPS, body: { ...scale, spec: { replicas } } });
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
}
