import type * as w8s from "@ngrok/webernetes";

/**
 * webernetes keeps what a container's main process writes, but only behind
 * fields its types mark private: the runtime's `containers` map and a
 * container's `mainProcess`. These are the shapes read here, so a webernetes
 * upgrade that renames them fails in this one file.
 */
interface RuntimeInternals {
	containers: Map<string, w8s.ContainerInstance>;
}
interface ContainerInternals {
	mainProcess?: { stdout: string; stderr: string; state: string };
}

export interface ContainerOutput {
	stdout: string;
	stderr: string;
	running: boolean;
}

/** The newest container of that name in the pod, or with `previous` the one before it. */
export function containerOutput(cluster: w8s.Cluster, podUid: string, name: string, previous: boolean): ContainerOutput | undefined {
	const containers = cluster.servers
		.flatMap((s) => [...(s.runtime as unknown as RuntimeInternals).containers.values()])
		.filter((c) => c.sandbox.uid === podUid && c.name === name)
		.sort((a, b) => b.createdAt - a.createdAt);
	const process = (containers[previous ? 1 : 0] as unknown as ContainerInternals | undefined)?.mainProcess;
	if (!process) return undefined;
	return { stdout: process.stdout, stderr: process.stderr, running: process.state === "Running" };
}
