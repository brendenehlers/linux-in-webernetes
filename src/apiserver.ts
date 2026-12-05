import * as w8s from "@ngrok/webernetes";
import type { HttpReply, HttpRequest, WebSocketPeer } from "./http-server.ts";
import { containerOutput } from "./container-logs.ts";
import { PATCH_TYPES, PatchError, type PatchType } from "./patch.ts";
import { decodeProtobuf, isProtobuf } from "./protobuf.ts";

type Obj = { metadata?: w8s.V1ObjectMeta; kind?: string; apiVersion?: string };
type Column = [name: string, cell: (o: any) => string, priority?: 1];

interface Resource {
	name: string;
	singular: string;
	kind: string;
	group: "" | "apps" | "discovery.k8s.io";
	namespaced: boolean;
	shortNames: string[];
	client: (api: w8s.KubeClient) => object;
	subresources: string[];
	columns: Column[];
}

const age = (o: Obj): string => humanAge(o.metadata?.creationTimestamp);

const RESOURCES: Resource[] = [
	{
		name: "pods", singular: "pod", kind: "Pod", group: "", namespaced: true, shortNames: ["po"],
		client: (api) => api.corev1, subresources: ["exec", "log", "status"],
		columns: [
			["Ready", (p: w8s.V1Pod) => `${(p.status?.containerStatuses ?? []).filter((c) => c.ready).length}/${p.spec?.containers.length ?? 0}`],
			["Status", podStatus],
			["Restarts", (p: w8s.V1Pod) => String((p.status?.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0))],
			["Age", age],
			["IP", (p: w8s.V1Pod) => p.status?.podIP ?? "<none>", 1],
			["Node", (p: w8s.V1Pod) => p.spec?.nodeName ?? "<none>", 1],
		],
	},
	{
		name: "services", singular: "service", kind: "Service", group: "", namespaced: true, shortNames: ["svc"],
		client: (api) => api.corev1, subresources: [],
		columns: [
			["Type", (s: w8s.V1Service) => s.spec?.type ?? "ClusterIP"],
			["Cluster-IP", (s: w8s.V1Service) => s.spec?.clusterIP ?? "<none>"],
			["External-IP", () => "<none>"],
			["Port(s)", (s: w8s.V1Service) =>
				(s.spec?.ports ?? []).map((p) => `${p.port}${p.nodePort ? `:${p.nodePort}` : ""}/${p.protocol ?? "TCP"}`).join(",") || "<none>"],
			["Age", age],
			["Selector", (s: w8s.V1Service) => Object.entries(s.spec?.selector ?? {}).map(([k, v]) => `${k}=${v}`).join(",") || "<none>", 1],
		],
	},
	{
		name: "nodes", singular: "node", kind: "Node", group: "", namespaced: false, shortNames: ["no"],
		client: (api) => api.corev1, subresources: [],
		columns: [
			["Status", (n: w8s.V1Node) => n.status?.conditions?.find((c) => c.type === "Ready")?.status === "True" ? "Ready" : "NotReady"],
			["Roles", () => "<none>"],
			["Age", age],
			["Version", (n: w8s.V1Node) => n.status?.nodeInfo?.kubeletVersion || "webernetes"],
			["Internal-IP", (n: w8s.V1Node) => n.status?.addresses?.find((a) => a.type === "InternalIP")?.address ?? "<none>", 1],
		],
	},
	{
		name: "namespaces", singular: "namespace", kind: "Namespace", group: "", namespaced: false, shortNames: ["ns"],
		client: (api) => api.corev1, subresources: [],
		columns: [
			["Status", (n: w8s.V1Namespace) => n.status?.phase ?? "Active"],
			["Age", age],
		],
	},
	{
		name: "events", singular: "event", kind: "Event", group: "", namespaced: true, shortNames: ["ev"],
		client: (api) => api.corev1, subresources: [],
		columns: [
			["Last Seen", (e: w8s.CoreV1Event) => humanAge(e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp)],
			["Type", (e: w8s.CoreV1Event) => e.type ?? ""],
			["Reason", (e: w8s.CoreV1Event) => e.reason ?? ""],
			["Object", (e: w8s.CoreV1Event) => `${(e.involvedObject.kind ?? "").toLowerCase()}/${e.involvedObject.name ?? ""}`],
			["Message", (e: w8s.CoreV1Event) => e.message ?? ""],
		],
	},
	{
		name: "deployments", singular: "deployment", kind: "Deployment", group: "apps", namespaced: true, shortNames: ["deploy"],
		client: (api) => api.appsv1, subresources: ["scale", "status"],
		columns: [
			["Ready", (d: w8s.V1Deployment) => `${d.status?.readyReplicas ?? 0}/${d.spec?.replicas ?? 1}`],
			["Up-to-date", (d: w8s.V1Deployment) => String(d.status?.updatedReplicas ?? 0)],
			["Available", (d: w8s.V1Deployment) => String(d.status?.availableReplicas ?? 0)],
			["Age", age],
			["Containers", (d: w8s.V1Deployment) => d.spec?.template.spec?.containers.map((c) => c.name).join(",") ?? "", 1],
			["Images", (d: w8s.V1Deployment) => d.spec?.template.spec?.containers.map((c) => c.image).join(",") ?? "", 1],
		],
	},
	{
		name: "replicasets", singular: "replicaset", kind: "ReplicaSet", group: "apps", namespaced: true, shortNames: ["rs"],
		client: (api) => api.appsv1, subresources: ["scale", "status"],
		columns: [
			["Desired", (r: w8s.V1ReplicaSet) => String(r.spec?.replicas ?? 0)],
			["Current", (r: w8s.V1ReplicaSet) => String(r.status?.replicas ?? 0)],
			["Ready", (r: w8s.V1ReplicaSet) => String(r.status?.readyReplicas ?? 0)],
			["Age", age],
		],
	},
	{
		name: "endpointslices", singular: "endpointslice", kind: "EndpointSlice", group: "discovery.k8s.io", namespaced: true, shortNames: [],
		client: (api) => api.discoveryv1, subresources: [],
		columns: [
			["AddressType", (e: w8s.V1EndpointSlice) => e.addressType],
			["Ports", (e: w8s.V1EndpointSlice) => (e.ports ?? []).map((p) => p.port).join(",") || "<unset>"],
			["Endpoints", (e: w8s.V1EndpointSlice) => e.endpoints.flatMap((x) => x.addresses).join(",") || "<unset>"],
			["Age", age],
		],
	},
];

/** What `kubectl get all` lists. */
const IN_ALL = new Set(["pods", "services", "deployments", "replicasets"]);
const GROUPS = [...new Set(RESOURCES.map((r) => r.group))];
const groupVersion = (group: string) => (group ? `${group}/v1` : "v1");
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** One API call the path and method resolve to. */
interface Target {
	resource: Resource;
	namespace: string | undefined;
	name: string | undefined;
	subresource: string | undefined;
}

/**
 * The Kubernetes REST API, served from the in-page webernetes client so a
 * real kubectl can drive the cluster. Paths resolve to the client's method
 * names (listNamespacedPod, patchNamespacedDeploymentScale, ...), so a verb
 * the client lacks is a 405.
 */
export function apiServer(cluster: w8s.Cluster): (req: HttpRequest) => Promise<HttpReply> {
	return async (req) => {
		try {
			return await route(cluster, req);
		} catch (e) {
			return statusReply(errorStatus(e));
		}
	};
}

async function route(cluster: w8s.Cluster, req: HttpRequest): Promise<HttpReply> {
	const path = req.url.pathname.replace(/\/+$/, "");
	if (path === "/version") return json(200, { major: "1", minor: "37", gitVersion: "v1.37.0-webernetes", platform: "browser/wasm" });
	if (path === "/healthz" || path === "/readyz" || path === "/livez") return { kind: "body", status: 200, contentType: "text/plain", body: "ok" };
	const review = REVIEWS[path];
	if (review && req.method === "POST") return json(201, review);
	if (path === "/api") return json(200, { kind: "APIVersions", versions: ["v1"], serverAddressByClientCIDRs: [] });
	if (path === "/apis") {
		return json(200, {
			kind: "APIGroupList", apiVersion: "v1",
			groups: GROUPS.filter(Boolean).map((g) => ({
				name: g, versions: [{ groupVersion: `${g}/v1`, version: "v1" }], preferredVersion: { groupVersion: `${g}/v1`, version: "v1" },
			})),
		});
	}
	if (path === "/openapi/v3") {
		return json(200, { paths: Object.fromEntries(GROUPS.map((g) => [apiPrefix(g).slice(1), { serverRelativeURL: `/openapi/v3${apiPrefix(g)}` }])) });
	}
	const spec = /^\/openapi\/v3(\/.*)$/.exec(path);
	if (spec) {
		const group = GROUPS.find((g) => apiPrefix(g) === spec[1]);
		return group === undefined ? notFound() : json(200, openApiV3(group));
	}
	const gv = /^\/(?:api\/v1|apis\/([^/]+)\/v1)(?:\/(.*))?$/.exec(path);
	if (!gv) return notFound();
	const group = gv[1] ?? "";
	if (!GROUPS.includes(group as Resource["group"])) return notFound();
	if (!gv[2]) return json(200, resourceList(cluster, group));

	const target = parseTarget(group, gv[2].split("/").map(decodeURIComponent));
	if (!target) return notFound();
	if (target.subresource === "exec") return exec(cluster, req, target);
	if (target.subresource === "log") return await logs(cluster, req, target);
	if (req.method === "GET" && truthy(req.url.searchParams.get("watch"))) return watch(cluster, req, target);
	return await call(cluster, req, target);
}

/**
 * `kubectl auth can-i` and `auth whoami`, whatever they ask (kubectl sends
 * them as protobuf). There is no authorization here: the one user is a
 * cluster admin.
 */
const REVIEWS: Record<string, object> = {
	"/apis/authorization.k8s.io/v1/selfsubjectaccessreviews": {
		kind: "SelfSubjectAccessReview", apiVersion: "authorization.k8s.io/v1", metadata: {},
		spec: {}, status: { allowed: true, reason: "webernetes has one user, a cluster admin" },
	},
	"/apis/authorization.k8s.io/v1/selfsubjectrulesreviews": {
		kind: "SelfSubjectRulesReview", apiVersion: "authorization.k8s.io/v1", metadata: {}, spec: {},
		status: {
			resourceRules: [{ verbs: ["*"], apiGroups: ["*"], resources: ["*"] }],
			nonResourceRules: [{ verbs: ["*"], nonResourceURLs: ["*"] }],
			incomplete: false,
		},
	},
	"/apis/authentication.k8s.io/v1/selfsubjectreviews": {
		kind: "SelfSubjectReview", apiVersion: "authentication.k8s.io/v1", metadata: {},
		status: { userInfo: { username: "admin", groups: ["system:masters", "system:authenticated"] } },
	},
};

const apiPrefix = (group: string) => (group ? `/apis/${group}/v1` : "/api/v1");

/**
 * Just enough OpenAPI for kubectl's field-validation probe: each kind's PATCH
 * takes `fieldValidation`, so kubectl leaves validation to the server instead
 * of downloading schemas to validate against.
 */
function openApiV3(group: string) {
	const paths = Object.fromEntries(RESOURCES.filter((r) => r.group === group).map((r) => [
		`${apiPrefix(group)}${r.namespaced ? "/namespaces/{namespace}" : ""}/${r.name}/{name}`,
		{
			patch: {
				"x-kubernetes-group-version-kind": { group, version: "v1", kind: r.kind },
				parameters: [{ name: "fieldValidation", in: "query", schema: { type: "string" } }],
				responses: {},
			},
		},
	]));
	return { openapi: "3.0.0", info: { title: "webernetes", version: "v1.37.0" }, paths };
}

function parseTarget(group: string, segments: string[]): Target | undefined {
	let namespace: string | undefined;
	if (segments[0] === "namespaces" && segments.length >= 3) {
		namespace = segments[1];
		segments = segments.slice(2);
	}
	const [kind, name, subresource, ...extra] = segments;
	const resource = RESOURCES.find((r) => r.group === group && r.name === kind);
	if (!resource || extra.length || (subresource && !resource.subresources.includes(subresource))) return undefined;
	if (namespace && !resource.namespaced) return undefined;
	return { resource, namespace, name, subresource };
}

function resourceList(cluster: w8s.Cluster, group: string) {
	const resources = RESOURCES.filter((r) => r.group === group).flatMap((r) => {
		const client = r.client(cluster.api);
		const verbs = (["get", "list", "create", "update", "patch", "delete", "deletecollection", "watch"] as const)
			.filter((v) => typeof (client as Record<string, unknown>)[methodName(r, VERB_METHOD[v], "x", "x")] === "function");
		return [
			{
				name: r.name, singularName: r.singular, namespaced: r.namespaced, kind: r.kind, verbs, shortNames: r.shortNames,
				...(IN_ALL.has(r.name) && { categories: ["all"] }),
			},
			...r.subresources.map((s) => ({
				name: `${r.name}/${s}`, singularName: "", namespaced: r.namespaced,
				kind: s === "scale" ? "Scale" : s === "exec" ? "PodExecOptions" : s === "log" ? "Pod" : r.kind,
				...(s === "scale" && { group: "autoscaling", version: "v1" }),
				verbs: s === "exec" ? ["create", "get"] : s === "log" ? ["get"] : ["get", "patch", "update"],
			})),
		];
	});
	return { kind: "APIResourceList", apiVersion: "v1", groupVersion: groupVersion(group), resources };
}

const VERB_METHOD = {
	get: "read", list: "list", create: "create", update: "replace", patch: "replace", delete: "delete", deletecollection: "deleteCollection", watch: "list",
} as const;

function methodName(r: Resource, verb: string, name: string | undefined, namespace?: string | undefined, subresource?: string): string {
	if (verb === "list" && r.namespaced && !namespace && !name) return `list${r.kind}ForAllNamespaces`;
	return `${verb}${r.namespaced ? "Namespaced" : ""}${r.kind}${subresource ? capitalize(subresource) : ""}`;
}

type ClientCall = (param: object) => Promise<Obj & { items?: Obj[] }>;

/** The client method for `verb` on the target, or a 405. webernetes has no pods/status read, so that reads the pod. */
function clientCall(cluster: w8s.Cluster, t: Target, verb: string): ClientCall {
	const client = t.resource.client(cluster.api) as Record<string, ClientCall>;
	let method = methodName(t.resource, verb, t.name, t.namespace, t.subresource);
	if (!client[method] && verb === "read" && t.subresource === "status") method = methodName(t.resource, verb, t.name, t.namespace);
	const fn = client[method];
	if (typeof fn !== "function") {
		throw apiError(405, "MethodNotAllowed", `${verb} ${t.resource.name}${t.subresource ? `/${t.subresource}` : ""} is not supported by webernetes`);
	}
	return (param) => fn.call(client, param);
}

const CONFLICT_RETRIES = 5;

async function call(cluster: w8s.Cluster, req: HttpRequest, t: Target): Promise<HttpReply> {
	const verb = t.name
		? ({ GET: "read", PUT: "replace", PATCH: "patch", DELETE: "delete" } as const)[req.method]
		: ({ GET: "list", POST: "create", DELETE: "deleteCollection" } as const)[req.method];
	if (!verb) return statusReply(status(405, "MethodNotAllowed", `${req.method} is not supported on this resource`));
	const q = req.url.searchParams;
	const dryRun = q.get("dryRun") === "All";
	const body = !req.body.length ? undefined
		: isProtobuf(req.body) ? await decodeProtobuf(req.body)
		: JSON.parse(new TextDecoder().decode(req.body));
	const ref = { ...(t.name && { name: t.name }), ...(t.namespace && { namespace: t.namespace }) };
	const param = {
		...ref,
		...(body !== undefined && { body }),
		...(q.get("labelSelector") && { labelSelector: q.get("labelSelector") }),
		...(q.get("fieldSelector") && { fieldSelector: q.get("fieldSelector") }),
	};
	if (verb === "create" && t.namespace && body) body.metadata = { ...body.metadata, namespace: t.namespace };

	let result: Obj & { items?: Obj[] };
	if (verb === "patch") {
		result = await patch(cluster, t, req.headers.get("content-type") ?? "", body, dryRun);
	} else if (!dryRun || verb === "read" || verb === "list") {
		result = await clientCall(cluster, t, verb)(param);
	} else if (verb === "create") {
		result = await dryRunCreate(cluster, t, body ?? {});
	} else if (verb === "replace") {
		clientCall(cluster, t, "replace");
		await clientCall(cluster, t, "read")(ref);
		result = body;
	} else if (verb === "delete") {
		clientCall(cluster, t, "delete");
		result = await clientCall(cluster, t, "read")(ref);
	} else {
		clientCall(cluster, t, verb);
		result = {};
	}

	const apiVersion = t.subresource === "scale" ? "autoscaling/v1" : groupVersion(t.resource.group);
	const kind = t.subresource === "scale" ? "Scale" : t.resource.kind;
	if (verb === "list") {
		result.items = (result.items ?? []).map((o) => served(t.resource, { ...o, kind, apiVersion }));
		if (wantsTable(req)) return json(200, table(t.resource, result.items, result.metadata?.resourceVersion));
		return json(200, { ...result, kind: `${kind}List`, apiVersion });
	}
	if (verb === "deleteCollection") return json(200, { kind: "Status", apiVersion: "v1", status: "Success", metadata: {} });
	const obj = result?.kind === "Status" ? result : served(t.resource, { ...result, kind, apiVersion });
	if (verb === "read" && !t.subresource && wantsTable(req)) return json(200, table(t.resource, [obj], obj.metadata?.resourceVersion));
	return json(verb === "create" ? 201 : 200, obj);
}

/**
 * Reads the object, applies the patch here and writes it back with a replace.
 * The read's resourceVersion guards the write, and a lost race is retried,
 * unless the patch named a resourceVersion of its own.
 */
async function patch(cluster: w8s.Cluster, t: Target, contentType: string, body: unknown, dryRun: boolean): Promise<Obj> {
	const type = contentType.split(";")[0]!.trim();
	if (!(type in PATCH_TYPES)) throw apiError(415, "UnsupportedMediaType", `Unsupported Media Type: ${type}`);
	const apply = PATCH_TYPES[type as PatchType] as (doc: unknown, patch: unknown) => Obj;
	const read = clientCall(cluster, t, "read");
	const replace = clientCall(cluster, t, "replace");
	const ref = { name: t.name, ...(t.namespace && { namespace: t.namespace }) };
	for (let attempt = 0; ; attempt++) {
		const current = await read(ref);
		let next: Obj;
		try {
			next = apply(current, body);
		} catch (e) {
			if (e instanceof PatchError) throw apiError(422, "Invalid", e.message);
			throw e;
		}
		const pinned = next.metadata?.resourceVersion !== current.metadata?.resourceVersion;
		next.metadata = { ...next.metadata, name: current.metadata?.name, namespace: current.metadata?.namespace };
		if (dryRun) return next;
		try {
			return await replace({ ...ref, body: next });
		} catch (e) {
			if (pinned || attempt >= CONFLICT_RETRIES || errorStatus(e).reason !== "Conflict") throw e;
		}
	}
}

/** What a create would return, without creating: the server-set metadata filled in. */
async function dryRunCreate(cluster: w8s.Cluster, t: Target, body: Obj): Promise<Obj> {
	clientCall(cluster, t, "create");
	const meta = body.metadata ?? {};
	if (meta.name) {
		const exists = await clientCall(cluster, t, "read")({ name: meta.name, ...(t.namespace && { namespace: t.namespace }) }).then(() => true, () => false);
		if (exists) throw apiError(409, "AlreadyExists", `${t.resource.singular} "${meta.name}" already exists`);
	}
	const suffix = Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => "bcdfghjklmnpqrstvwxz2456789"[b % 27]).join("");
	return {
		...body,
		metadata: { ...meta, name: meta.name ?? `${meta.generateName ?? ""}${suffix}`, uid: crypto.randomUUID(), creationTimestamp: new Date() },
	};
}

/**
 * Fields a real API server always sets and kubectl dereferences without a nil
 * check: describe reads each EndpointSlice port's name, and debug reads the
 * pod's securityContext.
 */
function served<T extends Obj>(r: Resource, o: T): T {
	if (r.name === "pods") {
		const pod = o as w8s.V1Pod;
		if (pod.spec) pod.spec.securityContext ??= {};
	}
	if (r.name === "endpointslices") {
		const slice = o as unknown as w8s.V1EndpointSlice;
		for (const p of slice.ports ?? []) {
			p.name ??= "";
			p.protocol ??= "TCP";
		}
		for (const e of slice.endpoints ?? []) e.conditions ??= {};
	}
	return o;
}

async function watch(cluster: w8s.Cluster, req: HttpRequest, t: Target): Promise<HttpReply> {
	if (t.name) return statusReply(status(400, "BadRequest", "watch a collection with a fieldSelector instead"));
	const prefix = t.resource.group ? `/apis/${t.resource.group}/v1` : "/api/v1";
	const path = `${prefix}${t.namespace ? `/namespaces/${encodeURIComponent(t.namespace)}` : ""}/${t.resource.name}`;
	const q = req.url.searchParams;
	const params = {
		labelSelector: q.get("labelSelector") ?? undefined,
		fieldSelector: q.get("fieldSelector") ?? undefined,
		resourceVersion: q.get("resourceVersion") ?? undefined,
	};
	const asTable = wantsTable(req);
	const apiVersion = groupVersion(t.resource.group);
	const lines = new AsyncQueue<string>();
	const send = (type: string, obj: unknown) => {
		const object = served(t.resource, { ...(obj as Obj), kind: t.resource.kind, apiVersion });
		lines.push(`${encode({ type, object: asTable ? table(t.resource, [object], object.metadata?.resourceVersion) : object })}\n`);
	};
	// A streaming list (kubectl wait, delete and rollout status): the current objects, then the bookmark
	// that marks their end, then changes since. client-go waits for that bookmark before it acts.
	if (truthy(q.get("sendInitialEvents"))) {
		const client = t.resource.client(cluster.api) as Record<string, (param: object) => Promise<Obj & { items?: Obj[] }>>;
		const list = await client[methodName(t.resource, "list", undefined, t.namespace)]!.call(client, {
			...(t.namespace && { namespace: t.namespace }),
			...(params.labelSelector && { labelSelector: params.labelSelector }),
			...(params.fieldSelector && { fieldSelector: params.fieldSelector }),
		});
		for (const item of list.items ?? []) send("ADDED", item);
		const resourceVersion = list.metadata?.resourceVersion;
		lines.push(`${encode({
			type: "BOOKMARK",
			object: { kind: t.resource.kind, apiVersion, metadata: { resourceVersion, annotations: { "k8s.io/initial-events-end": "true" } } },
		})}\n`);
		params.resourceVersion = resourceVersion;
	}
	const timeout = Number(q.get("timeoutSeconds") ?? 0);
	const stop = new w8s.Watch(cluster.kubeConfig).watch(
		path, params,
		send,
		(err) => {
			if (err) lines.push(`${encode({ type: "ERROR", object: errorStatus(err) })}\n`);
			lines.end();
		},
	);
	const end = () => {
		lines.end();
		void stop.then((c) => c.abort(), () => {});
	};
	req.signal.addEventListener("abort", end);
	if (timeout > 0) setTimeout(end, timeout * 1000);
	return { kind: "stream", status: 200, contentType: "application/json", chunks: lines };
}

const LOG_POLL_MS = 500;

/**
 * A container's stdout, then its stderr: webernetes keeps the two apart, so
 * how they interleaved is lost. `follow` polls for what was added until the
 * container stops or kubectl hangs up.
 */
async function logs(cluster: w8s.Cluster, req: HttpRequest, t: Target): Promise<HttpReply> {
	const pod = await cluster.api.corev1.readNamespacedPod({ name: t.name ?? "", namespace: t.namespace ?? "default" });
	const q = req.url.searchParams;
	const names = pod.spec?.containers.map((c) => c.name) ?? [];
	const name = q.get("container") ?? (names.length === 1 ? names[0] : undefined);
	if (!name || !names.includes(name)) {
		return statusReply(status(400, "BadRequest", `a container name must be specified for pod ${pod.metadata?.name}, choose one of: [${names.join(" ")}]`));
	}
	const previous = truthy(q.get("previous"));
	const read = () => containerOutput(cluster, pod.metadata?.uid ?? "", name, previous);
	const first = read();
	if (!first) {
		return statusReply(status(400, "BadRequest", previous
			? `previous terminated container "${name}" in pod "${pod.metadata?.name}" not found`
			: `container "${name}" in pod "${pod.metadata?.name}" is waiting to start`));
	}
	const tail = Number(q.get("tailLines") ?? -1);
	const text = first.stdout + first.stderr;
	const shown = tail < 0 ? text : tail === 0 ? "" : text.split(/(?<=\n)/).slice(-tail).join("");
	if (!truthy(q.get("follow")) || !first.running) return { kind: "body", status: 200, contentType: "text/plain", body: shown };

	async function* follow(): AsyncGenerator<string> {
		if (shown) yield shown;
		let [out, err] = [first!.stdout.length, first!.stderr.length];
		for (;;) {
			await new Promise((r) => setTimeout(r, LOG_POLL_MS));
			const now = read();
			if (!now || req.signal.aborted) return;
			const added = now.stdout.slice(out) + now.stderr.slice(err);
			[out, err] = [now.stdout.length, now.stderr.length];
			if (added) yield added;
			if (!now.running) return;
		}
	}
	return { kind: "stream", status: 200, contentType: "text/plain", chunks: follow() };
}

function exec(cluster: w8s.Cluster, req: HttpRequest, t: Target): HttpReply {
	if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
		return statusReply(status(400, "BadRequest", "exec needs a WebSocket upgrade"));
	}
	const offered = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim());
	const protocol = ["v5.channel.k8s.io", "v4.channel.k8s.io"].find((p) => offered.includes(p));
	if (!protocol) return statusReply(status(400, "BadRequest", `no supported exec protocol in ${offered.join(", ")}`));
	const q = req.url.searchParams;
	const argv = q.getAll("command");
	return {
		kind: "websocket", protocol,
		async run(ws: WebSocketPeer) {
			const enc = new TextEncoder();
			const send = (channel: number, data: string) => ws.send(new Uint8Array([channel, ...enc.encode(data)]));
			try {
				const r = await cluster.exec(t.namespace ?? "default", t.name ?? "", q.get("container") ?? undefined, argv);
				if (r.stdout) send(1, r.stdout);
				if (r.stderr) send(2, r.stderr);
				send(3, JSON.stringify(r.exitCode === 0
					? { metadata: {}, status: "Success" }
					: {
						metadata: {}, status: "Failure", reason: "NonZeroExitCode",
						message: `command terminated with non-zero exit code: ${r.exitCode}`,
						details: { causes: [{ reason: "ExitCode", message: String(r.exitCode) }] },
					}));
			} catch (e) {
				send(3, JSON.stringify({ metadata: {}, status: "Failure", message: e instanceof Error ? e.message : String(e) }));
			}
			ws.close();
		},
	};
}

function table(r: Resource, items: Obj[], resourceVersion: string | undefined) {
	return {
		kind: "Table", apiVersion: "meta.k8s.io/v1",
		metadata: { resourceVersion: resourceVersion ?? "" },
		columnDefinitions: [
			{ name: "Name", type: "string", format: "name", description: "", priority: 0 },
			...r.columns.map(([name, , priority]) => ({ name, type: "string", format: "", description: "", priority: priority ?? 0 })),
		],
		rows: items.map((o) => ({
			cells: [o.metadata?.name ?? "", ...r.columns.map(([, cell]) => cell(o))],
			object: { kind: "PartialObjectMetadata", apiVersion: "meta.k8s.io/v1", metadata: o.metadata ?? {} },
		})),
	};
}

function wantsTable(req: HttpRequest): boolean {
	return (req.headers.get("accept") ?? "").includes("as=Table");
}

const truthy = (v: string | null) => v === "true" || v === "1";

const REASON: Record<number, string> = {
	400: "BadRequest", 404: "NotFound", 405: "MethodNotAllowed", 409: "AlreadyExists", 415: "UnsupportedMediaType", 422: "Invalid", 500: "InternalError",
};

interface Status {
	kind: "Status";
	apiVersion: "v1";
	metadata: object;
	status: "Failure";
	message: string;
	reason: string;
	code: number;
	details: object;
}

/** `details` is always there: kubectl debug reads details.name off a 404 without a nil check. */
function status(code: number, reason: string, message: string): Status {
	return { kind: "Status", apiVersion: "v1", metadata: {}, status: "Failure", message, reason, code, details: {} };
}

function apiError(code: number, reason: string, message: string): Error {
	return Object.assign(new Error(message), { code, body: { message, reason } });
}

function errorStatus(e: unknown): Status {
	const code = typeof (e as { code?: unknown })?.code === "number" ? (e as { code: number }).code : 500;
	const body = (e as { body?: Partial<Status> })?.body;
	const message = body?.message ?? (e instanceof Error ? e.message : String(e));
	const reason = body?.reason ?? (code === 409 && !/already exists/.test(message) ? "Conflict" : REASON[code] ?? "InternalError");
	return status(code, reason, message);
}

function statusReply(s: Status): HttpReply {
	return json(s.code, s);
}

function notFound(): HttpReply {
	return statusReply(status(404, "NotFound", "the server could not find the requested resource"));
}

function json(code: number, body: unknown): HttpReply {
	return { kind: "body", status: code, contentType: "application/json", body: encode(body) };
}

/** metav1.MicroTime fields: Go parses them only with six fractional digits. */
const MICRO_TIME_FIELDS = new Set(["eventTime", "lastObservedTime"]);

function encode(body: unknown): string {
	return JSON.stringify(body, (key, value) =>
		MICRO_TIME_FIELDS.has(key) && typeof value === "string"
			? value.replace(/(\.\d{1,6})?Z$/, (_, fraction: string | undefined) => `${(fraction ?? ".").padEnd(7, "0")}Z`)
			: value);
}

function podStatus(p: w8s.V1Pod): string {
	if (p.metadata?.deletionTimestamp) return "Terminating";
	for (const c of p.status?.containerStatuses ?? []) {
		if (c.state?.waiting?.reason) return c.state.waiting.reason;
		if (c.state?.terminated?.reason) return c.state.terminated.reason;
	}
	return p.status?.phase ?? "Pending";
}

function humanAge(t: Date | string | undefined): string {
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

class AsyncQueue<T> implements AsyncIterable<T> {
	private items: T[] = [];
	private done = false;
	private wake: (() => void) | undefined;

	push(item: T): void {
		if (this.done) return;
		this.items.push(item);
		this.wake?.();
	}

	end(): void {
		this.done = true;
		this.wake?.();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		for (;;) {
			while (this.items.length) yield this.items.shift()!;
			if (this.done) return;
			await new Promise<void>((r) => (this.wake = r));
			this.wake = undefined;
		}
	}
}
