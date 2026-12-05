import type * as w8s from "@ngrok/webernetes";
import { createDesktop } from "./cluster.ts";

interface Obj {
	metadata?: w8s.V1ObjectMeta;
}

export interface Output {
	out(text: string): void;
	err(text: string): void;
}

interface Flags {
	namespace: string;
	allNamespaces: boolean;
	output: string | undefined;
	selector: string | undefined;
	container: string | undefined;
	image: string | undefined;
	replicas: number | undefined;
}

interface Resource {
	names: string[];
	kind: string;
	namespaced: boolean;
	list(api: w8s.KubeClient, ns: string | undefined, selector?: string): Promise<Obj[]>;
	remove?(api: w8s.KubeClient, ns: string, name: string): Promise<unknown>;
	columns: Array<[header: string, cell: (o: any) => string, wide?: boolean]>;
}

const age = (o: Obj): string => humanAge(o.metadata?.creationTimestamp);

const RESOURCES: Resource[] = [
	{
		names: ["pods", "pod", "po"],
		kind: "Pod",
		namespaced: true,
		list: async (api, ns, labelSelector) =>
			(ns ? await api.corev1.listNamespacedPod({ namespace: ns, labelSelector }) : await api.corev1.listPodForAllNamespaces({ labelSelector })).items,
		remove: (api, ns, name) => api.corev1.deleteNamespacedPod({ name, namespace: ns }),
		columns: [
			["READY", (p: w8s.V1Pod) => `${(p.status?.containerStatuses ?? []).filter((c) => c.ready).length}/${p.spec?.containers.length ?? 0}`],
			["STATUS", podStatus],
			["RESTARTS", (p: w8s.V1Pod) => String((p.status?.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0))],
			["AGE", age],
			["IP", (p: w8s.V1Pod) => p.status?.podIP ?? "<none>", true],
			["NODE", (p: w8s.V1Pod) => p.spec?.nodeName ?? "<none>", true],
		],
	},
	{
		names: ["services", "service", "svc"],
		kind: "Service",
		namespaced: true,
		list: async (api, ns, labelSelector) =>
			(ns ? await api.corev1.listNamespacedService({ namespace: ns, labelSelector }) : await api.corev1.listServiceForAllNamespaces({ labelSelector })).items,
		remove: (api, ns, name) => api.corev1.deleteNamespacedService({ name, namespace: ns }),
		columns: [
			["TYPE", (s: w8s.V1Service) => s.spec?.type ?? "ClusterIP"],
			["CLUSTER-IP", (s: w8s.V1Service) => s.spec?.clusterIP ?? "<none>"],
			["EXTERNAL-IP", () => "<none>"],
			["PORT(S)", (s: w8s.V1Service) =>
				(s.spec?.ports ?? []).map((p) => `${p.port}${p.nodePort ? `:${p.nodePort}` : ""}/${p.protocol ?? "TCP"}`).join(",") || "<none>"],
			["AGE", age],
			["SELECTOR", (s: w8s.V1Service) => Object.entries(s.spec?.selector ?? {}).map(([k, v]) => `${k}=${v}`).join(",") || "<none>", true],
		],
	},
	{
		names: ["nodes", "node", "no"],
		kind: "Node",
		namespaced: false,
		list: async (api, _ns, labelSelector) => (await api.corev1.listNode({ labelSelector })).items,
		columns: [
			["STATUS", (n: w8s.V1Node) => n.status?.conditions?.find((c) => c.type === "Ready")?.status === "True" ? "Ready" : "NotReady"],
			["ROLES", () => "<none>"],
			["AGE", age],
			["VERSION", (n: w8s.V1Node) => n.status?.nodeInfo?.kubeletVersion ?? ""],
			["INTERNAL-IP", (n: w8s.V1Node) => n.status?.addresses?.find((a) => a.type === "InternalIP")?.address ?? "<none>", true],
		],
	},
	{
		names: ["deployments", "deployment", "deploy"],
		kind: "Deployment",
		namespaced: true,
		list: async (api, ns, labelSelector) =>
			(ns ? await api.appsv1.listNamespacedDeployment({ namespace: ns, labelSelector }) : await api.appsv1.listDeploymentForAllNamespaces({ labelSelector })).items,
		remove: (api, ns, name) => api.appsv1.deleteNamespacedDeployment({ name, namespace: ns }),
		columns: [
			["READY", (d: w8s.V1Deployment) => `${d.status?.readyReplicas ?? 0}/${d.spec?.replicas ?? 1}`],
			["UP-TO-DATE", (d: w8s.V1Deployment) => String(d.status?.updatedReplicas ?? 0)],
			["AVAILABLE", (d: w8s.V1Deployment) => String(d.status?.availableReplicas ?? 0)],
			["AGE", age],
			["IMAGES", (d: w8s.V1Deployment) => d.spec?.template.spec?.containers.map((c) => c.image).join(",") ?? "", true],
		],
	},
	{
		names: ["replicasets", "replicaset", "rs"],
		kind: "ReplicaSet",
		namespaced: true,
		list: async (api, ns, labelSelector) =>
			(ns ? await api.appsv1.listNamespacedReplicaSet({ namespace: ns, labelSelector }) : await api.appsv1.listReplicaSetForAllNamespaces({ labelSelector })).items,
		remove: (api, ns, name) => api.appsv1.deleteNamespacedReplicaSet({ name, namespace: ns }),
		columns: [
			["DESIRED", (r: w8s.V1ReplicaSet) => String(r.spec?.replicas ?? 0)],
			["CURRENT", (r: w8s.V1ReplicaSet) => String(r.status?.replicas ?? 0)],
			["READY", (r: w8s.V1ReplicaSet) => String(r.status?.readyReplicas ?? 0)],
			["AGE", age],
		],
	},
	{
		names: ["endpointslices", "endpointslice"],
		kind: "EndpointSlice",
		namespaced: true,
		list: async (api, ns, labelSelector) =>
			(ns ? await api.discoveryv1.listNamespacedEndpointSlice({ namespace: ns, labelSelector }) : await api.discoveryv1.listEndpointSliceForAllNamespaces({ labelSelector })).items,
		columns: [
			["ADDRESSTYPE", (e: w8s.V1EndpointSlice) => e.addressType],
			["PORTS", (e: w8s.V1EndpointSlice) => (e.ports ?? []).map((p) => p.port).join(",") || "<unset>"],
			["ENDPOINTS", (e: w8s.V1EndpointSlice) => e.endpoints.flatMap((x) => x.addresses).join(",") || "<unset>"],
			["AGE", age],
		],
	},
	{
		names: ["events", "event", "ev"],
		kind: "Event",
		namespaced: true,
		list: async (api, ns) =>
			(ns ? await api.corev1.listNamespacedEvent({ namespace: ns }) : await api.corev1.listEventForAllNamespaces({})).items,
		columns: [
			["LAST SEEN", (e: w8s.CoreV1Event) => humanAge(e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp)],
			["TYPE", (e: w8s.CoreV1Event) => e.type ?? ""],
			["REASON", (e: w8s.CoreV1Event) => e.reason ?? ""],
			["OBJECT", (e: w8s.CoreV1Event) => `${(e.involvedObject.kind ?? "").toLowerCase()}/${e.involvedObject.name ?? ""}`],
			["MESSAGE", (e: w8s.CoreV1Event) => e.message ?? ""],
		],
	},
	{
		names: ["namespaces", "namespace", "ns"],
		kind: "Namespace",
		namespaced: false,
		list: async (api) => (await api.corev1.listNamespace({})).items,
		columns: [
			["STATUS", (n: w8s.V1Namespace) => n.status?.phase ?? "Active"],
			["AGE", age],
		],
	},
];

export const RESOURCE_NAMES = RESOURCES.map((r) => r.names[0]!);
export const VERBS = ["get", "describe", "delete", "exec", "run", "create", "scale", "version", "cluster-info", "api-resources"];

function findResource(name: string): Resource | undefined {
	return RESOURCES.find((r) => r.names.includes(name.toLowerCase()));
}

export async function kubectl(cluster: w8s.Cluster, argv: string[], io: Output): Promise<number> {
	const dash = argv.indexOf("--");
	const command = dash < 0 ? [] : argv.slice(dash + 1);
	const [positional, flags] = parseFlags(dash < 0 ? argv : argv.slice(0, dash));
	const [verb, ...args] = positional;
	const api = cluster.api;
	try {
		switch (verb) {
			case undefined:
			case "help":
				io.out(HELP);
				return 0;
			case "version":
				io.out("Client Version: v1.33.0-webernetes\nServer Version: v1.33.0-webernetes (in this browser tab)\n");
				return 0;
			case "cluster-info":
				io.out("Kubernetes control plane is running in this browser tab\nCoreDNS is running at 10.96.0.10:53\n");
				return 0;
			case "api-resources":
				io.out(table(["NAME", "SHORTNAMES", "NAMESPACED", "KIND"], RESOURCES.map((r) => [
					r.names[0]!, r.names.slice(2).join(",") || r.names.slice(1).filter((n) => n.length <= 3).join(","), String(r.namespaced), r.kind,
				])));
				return 0;
			case "get":
				return await get(api, args, flags, io);
			case "describe":
				return await describe(cluster, args, flags, io);
			case "delete":
				return await remove(api, args, flags, io);
			case "exec":
				return await exec(cluster, args, command, flags, io);
			case "run":
				return await run(cluster, args, command, flags, io);
			case "create":
				return await create(api, args, flags, io);
			case "scale":
				return await scale(api, args, flags, io);
			default:
				io.err(`error: unknown command "${verb}" for "kubectl"\n`);
				return 1;
		}
	} catch (e) {
		io.err(`Error from server: ${errorMessage(e)}\n`);
		return 1;
	}
}

async function get(api: w8s.KubeClient, args: string[], flags: Flags, io: Output): Promise<number> {
	const [kinds, ...names] = splitTypeName(args);
	if (!kinds) {
		io.err("error: you must specify the type of resource to get\n");
		return 1;
	}
	const resources = kinds.split(",").map((k) => [k, findResource(k)] as const);
	const unknown = resources.find(([, r]) => !r);
	if (unknown) {
		io.err(`error: the server doesn't have a resource type "${unknown[0]}"\n`);
		return 1;
	}
	let first = true;
	for (const [, r] of resources) {
		const ns = r!.namespaced && !flags.allNamespaces ? flags.namespace : undefined;
		let items = await r!.list(api, ns, flags.selector);
		if (names.length) {
			items = items.filter((o) => names.includes(o.metadata?.name ?? ""));
			const missing = names.filter((n) => !items.some((o) => o.metadata?.name === n));
			for (const n of missing) io.err(`Error from server (NotFound): ${r!.names[0]} "${n}" not found\n`);
			if (missing.length && !items.length) return 1;
		}
		items.sort((a, b) => `${a.metadata?.namespace}/${a.metadata?.name}`.localeCompare(`${b.metadata?.namespace}/${b.metadata?.name}`));
		if (flags.output === "json" || flags.output === "yaml") {
			const withKind = items.map((o) => ({ apiVersion: apiVersion(r!.kind), kind: r!.kind, ...clean(o) }));
			const doc = names.length === 1 && withKind.length === 1 ? withKind[0] : { apiVersion: "v1", kind: "List", items: withKind };
			io.out(flags.output === "json" ? `${JSON.stringify(doc, null, 2)}\n` : toYaml(doc));
			continue;
		}
		if (flags.output === "name") {
			for (const o of items) io.out(`${r!.kind.toLowerCase()}/${o.metadata?.name}\n`);
			continue;
		}
		if (!items.length) {
			io.err(ns ? `No resources found in ${ns} namespace.\n` : "No resources found\n");
			continue;
		}
		const wide = flags.output === "wide";
		const cols = r!.columns.filter(([, , w]) => wide || !w);
		const showNs = r!.namespaced && flags.allNamespaces;
		const header = [...(showNs ? ["NAMESPACE"] : []), "NAME", ...cols.map(([h]) => h)];
		const rows = items.map((o) => [
			...(showNs ? [o.metadata?.namespace ?? ""] : []),
			resources.length > 1 ? `${r!.kind.toLowerCase()}/${o.metadata?.name}` : o.metadata?.name ?? "",
			...cols.map(([, cell]) => cell(o)),
		]);
		if (!first) io.out("\n");
		io.out(table(header, rows));
		first = false;
	}
	return 0;
}

async function describe(cluster: w8s.Cluster, args: string[], flags: Flags, io: Output): Promise<number> {
	const [kind, name] = splitTypeName(args);
	const r = kind ? findResource(kind) : undefined;
	if (!r || !name) {
		io.err("error: usage: kubectl describe (pod|service|node|deployment) NAME\n");
		return 1;
	}
	const obj = (await r.list(cluster.api, r.namespaced ? flags.namespace : undefined)).find((o) => o.metadata?.name === name);
	if (!obj) {
		io.err(`Error from server (NotFound): ${r.names[0]} "${name}" not found\n`);
		return 1;
	}
	const m = obj.metadata!;
	const lines: Array<[string, string]> = [["Name", m.name ?? ""]];
	if (r.namespaced) lines.push(["Namespace", m.namespace ?? ""]);
	lines.push(["Labels", kv(m.labels)], ["Annotations", kv(m.annotations)], ["Created", humanAge(m.creationTimestamp) + " ago"]);
	if (r.kind === "Pod") {
		const p = obj as w8s.V1Pod;
		lines.push(["Node", p.spec?.nodeName ?? "<none>"], ["Status", podStatus(p)], ["IP", p.status?.podIP ?? "<none>"]);
		for (const c of p.spec?.containers ?? []) {
			const s = p.status?.containerStatuses?.find((x) => x.name === c.name);
			const state = s?.state?.running ? "Running" : s?.state?.waiting ? `Waiting (${s.state.waiting.reason})` : s?.state?.terminated ? `Terminated (${s.state.terminated.reason})` : "Unknown";
			lines.push(
				[`Container ${c.name}`, ""],
				["  Image", c.image ?? ""],
				["  Ports", (c.ports ?? []).map((x) => `${x.containerPort}/${x.protocol ?? "TCP"}`).join(", ") || "<none>"],
				["  State", state],
				["  Ready", String(s?.ready ?? false)],
				["  Restart Count", String(s?.restartCount ?? 0)],
			);
			if (c.readinessProbe?.exec) lines.push(["  Readiness", `exec [${c.readinessProbe.exec.command?.join(" ")}] period=${c.readinessProbe.periodSeconds ?? 10}s`]);
		}
		lines.push(["Conditions", ""]);
		for (const c of p.status?.conditions ?? []) lines.push([`  ${c.type}`.padEnd(28), c.status]);
	}
	if (r.kind === "Service") {
		const s = obj as w8s.V1Service;
		lines.push(["Type", s.spec?.type ?? "ClusterIP"], ["IP", s.spec?.clusterIP ?? ""], ["Selector", kv(s.spec?.selector)]);
		for (const p of s.spec?.ports ?? []) lines.push(["Port", `${p.port}/${p.protocol ?? "TCP"} -> ${p.targetPort}${p.nodePort ? ` (NodePort ${p.nodePort})` : ""}`]);
	}
	if (r.kind === "Node") {
		const pods = (await cluster.api.corev1.listPodForAllNamespaces({})).items.filter((p) => p.spec?.nodeName === name);
		lines.push(["Pods", pods.map((p) => `${p.metadata?.namespace}/${p.metadata?.name}`).join("\n" + " ".repeat(14)) || "<none>"]);
	}
	io.out(lines.map(([k, v]) => (!v ? `${k}:` : k.startsWith("  ") && k.length > 13 ? `${k}${v}` : `${`${k}:`.padEnd(13)} ${v}`)).join("\n") + "\n");
	const events = (await cluster.api.corev1.listEventForAllNamespaces({})).items.filter(
		(e) => e.involvedObject.name === name && e.involvedObject.kind === r.kind,
	);
	io.out("Events:\n");
	io.out(events.length
		? table(["  TYPE", "REASON", "AGE", "MESSAGE"], events.map((e) => [`  ${e.type ?? ""}`, e.reason ?? "", humanAge(e.lastTimestamp ?? e.metadata?.creationTimestamp), e.message ?? ""]))
		: "  <none>\n");
	return 0;
}

async function remove(api: w8s.KubeClient, args: string[], flags: Flags, io: Output): Promise<number> {
	const [kind, ...names] = splitTypeName(args);
	const r = kind ? findResource(kind) : undefined;
	if (!r?.remove || !names.length) {
		io.err("error: usage: kubectl delete (pod|service|deployment|replicaset) NAME...\n");
		return 1;
	}
	let code = 0;
	for (const name of names) {
		try {
			await r.remove(api, flags.namespace, name);
			io.out(`${r.kind.toLowerCase()} "${name}" deleted\n`);
		} catch (e) {
			io.err(`Error from server (NotFound): ${r.names[0]} "${name}" not found (${errorMessage(e)})\n`);
			code = 1;
		}
	}
	return code;
}

async function exec(cluster: w8s.Cluster, args: string[], command: string[], flags: Flags, io: Output): Promise<number> {
	const pod = args[0];
	if (!pod || !command.length) {
		io.err("error: usage: kubectl exec POD [-c CONTAINER] -- COMMAND [args...]\n");
		return 1;
	}
	const r = await cluster.exec(flags.namespace, pod, flags.container, command);
	io.out(r.stdout);
	io.err(r.stderr);
	if (r.exitCode) io.err(`command terminated with exit code ${r.exitCode}\n`);
	return r.exitCode;
}

async function run(cluster: w8s.Cluster, args: string[], command: string[], flags: Flags, io: Output): Promise<number> {
	const name = args[0];
	if (!name || !flags.image) {
		io.err("error: usage: kubectl run NAME --image=IMAGE [-- COMMAND...]\n");
		return 1;
	}
	await createDesktop(cluster, name, flags.namespace, flags.image, command);
	io.out(`pod/${name} created\n`);
	return 0;
}

async function create(api: w8s.KubeClient, args: string[], flags: Flags, io: Output): Promise<number> {
	const [kind, name] = args;
	if (!["deployment", "deploy"].includes(kind ?? "") || !name || !flags.image) {
		io.err("error: usage: kubectl create deployment NAME --image=IMAGE [--replicas=N]\n");
		return 1;
	}
	const labels = { app: name };
	await api.appsv1.createNamespacedDeployment({
		namespace: flags.namespace,
		body: {
			apiVersion: "apps/v1",
			kind: "Deployment",
			metadata: { name, namespace: flags.namespace, labels },
			spec: {
				replicas: flags.replicas ?? 1,
				selector: { matchLabels: labels },
				template: {
					metadata: { labels },
					spec: { containers: [{ name: name.replace(/[^a-z0-9-]/g, "-"), image: flags.image }] },
				},
			},
		},
	});
	io.out(`deployment.apps/${name} created\n`);
	return 0;
}

async function scale(api: w8s.KubeClient, args: string[], flags: Flags, io: Output): Promise<number> {
	const [kind, name] = splitTypeName(args);
	if (!["deployment", "deploy", "deployments"].includes(kind ?? "") || !name || flags.replicas === undefined) {
		io.err("error: usage: kubectl scale deployment NAME --replicas=N\n");
		return 1;
	}
	const d = await api.appsv1.readNamespacedDeployment({ name, namespace: flags.namespace });
	d.spec = { ...d.spec!, replicas: flags.replicas };
	await api.appsv1.replaceNamespacedDeployment({ name, namespace: flags.namespace, body: d });
	io.out(`deployment.apps/${name} scaled\n`);
	return 0;
}

function parseFlags(argv: string[]): [string[], Flags] {
	const flags: Flags = { namespace: "default", allNamespaces: false, output: undefined, selector: undefined, container: undefined, image: undefined, replicas: undefined };
	const positional: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		const [key, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
		const value = () => inline ?? argv[++i] ?? "";
		switch (key) {
			case "-n": case "--namespace": flags.namespace = value(); break;
			case "-A": case "--all-namespaces": flags.allNamespaces = true; break;
			case "-o": case "--output": flags.output = value(); break;
			case "-l": case "--selector": flags.selector = value(); break;
			case "-c": case "--container": flags.container = value(); break;
			case "--image": flags.image = value(); break;
			case "--replicas": flags.replicas = Number(value()); break;
			case "-it": case "-ti": case "-i": case "-t": case "--stdin": case "--tty": break;
			default:
				if (a.startsWith("-o") && a.length > 2) flags.output = a.slice(2);
				else positional.push(a);
		}
	}
	return [positional, flags];
}

/** `pod/name` and `pod name` both become ["pod", "name"]. */
function splitTypeName(args: string[]): string[] {
	if (args[0]?.includes("/")) {
		const [kind, name] = args[0].split("/", 2);
		return [kind!, name!, ...args.slice(1)];
	}
	return args;
}

function podStatus(p: w8s.V1Pod): string {
	if (p.metadata?.deletionTimestamp) return "Terminating";
	for (const c of p.status?.containerStatuses ?? []) {
		if (c.state?.waiting?.reason) return c.state.waiting.reason;
		if (c.state?.terminated?.reason) return c.state.terminated.reason;
	}
	return p.status?.phase ?? "Pending";
}

function table(header: string[], rows: string[][]): string {
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
	const line = (cells: string[]) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]! + 3))).join("").trimEnd();
	return [line(header), ...rows.map(line)].join("\n") + "\n";
}

export function humanAge(t: Date | string | undefined): string {
	if (!t) return "<unknown>";
	const s = Math.max(0, Math.floor((Date.now() - new Date(t).getTime()) / 1000));
	if (s < 120) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 10) return `${m}m${s % 60 ? `${s % 60}s` : ""}`;
	if (m < 180) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h`;
	return `${Math.floor(h / 24)}d`;
}

function kv(o: Record<string, string> | undefined): string {
	const e = Object.entries(o ?? {});
	return e.length ? e.map(([k, v]) => `${k}=${v}`).join("\n" + " ".repeat(14)) : "<none>";
}

function apiVersion(kind: string): string {
	return ["Deployment", "ReplicaSet"].includes(kind) ? "apps/v1" : kind === "EndpointSlice" ? "discovery.k8s.io/v1" : "v1";
}

function clean(o: Obj): Record<string, unknown> {
	return JSON.parse(JSON.stringify(o));
}

function toYaml(v: unknown, indent = 0): string {
	const pad = " ".repeat(indent);
	const scalar = (x: unknown): string => {
		if (x === null || x === undefined) return "null";
		if (typeof x === "string") return x === "" || /[:#{}[\],&*!|>'"%@`\n]|^\s|\s$|^(true|false|null|[\d.]+)$/.test(x) ? JSON.stringify(x) : x;
		return String(x);
	};
	const isEmpty = (x: unknown) => (Array.isArray(x) && !x.length) || (x !== null && typeof x === "object" && !Array.isArray(x) && !Object.keys(x).length);
	if (Array.isArray(v)) {
		return v.map((item) => {
			if (item !== null && typeof item === "object" && !isEmpty(item)) {
				const body = toYaml(item, indent + 2);
				return `${pad}- ${body.slice(indent + 2)}`;
			}
			return `${pad}- ${isEmpty(item) ? (Array.isArray(item) ? "[]" : "{}") : scalar(item)}\n`;
		}).join("");
	}
	if (v !== null && typeof v === "object") {
		return Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => {
			if (isEmpty(x)) return `${pad}${k}: ${Array.isArray(x) ? "[]" : "{}"}\n`;
			if (x !== null && typeof x === "object") return `${pad}${k}:\n${toYaml(x, Array.isArray(x) ? indent : indent + 2)}`;
			return `${pad}${k}: ${scalar(x)}\n`;
		}).join("");
	}
	return `${pad}${scalar(v)}\n`;
}

function errorMessage(e: unknown): string {
	if (e && typeof e === "object" && "body" in e) {
		const body = (e as { body: unknown }).body;
		if (body && typeof body === "object" && "message" in body) return String((body as { message: unknown }).message);
	}
	return e instanceof Error ? e.message : String(e);
}

const HELP = `kubectl controls this browser tab's Kubernetes cluster.

  get TYPE[,TYPE] [NAME...] [-n NS|-A] [-o wide|yaml|json|name] [-l SELECTOR]
  describe TYPE NAME
  delete TYPE NAME...
  exec POD [-c CONTAINER] -- COMMAND [ARGS...]
  run NAME --image=IMAGE
  create deployment NAME --image=IMAGE [--replicas=N]
  scale deployment NAME --replicas=N
  api-resources | cluster-info | version

Types: ${RESOURCE_NAMES.join(", ")}
Images: unkernel/xfce:4.20 (an Xfce desktop), busybox, http-echo, agnhost
`;
