/**
 * The three PATCH bodies kubectl sends, applied to a plain JSON object. The
 * API server applies them itself and writes the result back with a replace,
 * because webernetes takes only merge patches (and strategic merge on a few
 * kinds, without list merge keys), and so that a dry run can stop before the
 * write.
 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonMap = { [key: string]: Json };

export const PATCH_TYPES = {
	"application/json-patch+json": jsonPatch,
	"application/merge-patch+json": mergePatch,
	"application/strategic-merge-patch+json": (doc: Json, patch: Json) => strategicMerge(doc, patch, []),
} as const;

export type PatchType = keyof typeof PATCH_TYPES;

export class PatchError extends Error {}

const isMap = (v: unknown): v is JsonMap => typeof v === "object" && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => structuredClone(v);

/** RFC 6902. */
function jsonPatch(doc: Json, ops: Json): Json {
	if (!Array.isArray(ops)) throw new PatchError("a JSON patch must be an array of operations");
	let out = clone(doc);
	for (const op of ops) {
		if (!isMap(op) || typeof op.op !== "string" || typeof op.path !== "string") throw new PatchError(`invalid JSON patch operation: ${JSON.stringify(op)}`);
		const from = typeof op.from === "string" ? op.from : "";
		switch (op.op) {
			case "add": out = add(out, op.path, clone(op.value ?? null)); break;
			case "remove": out = remove(out, op.path)[0]; break;
			case "replace": out = add(remove(out, op.path)[0], op.path, clone(op.value ?? null)); break;
			case "move": { const [rest, value] = remove(out, from); out = add(rest, op.path, value); break; }
			case "copy": out = add(out, op.path, clone(get(out, from))); break;
			case "test":
				if (JSON.stringify(get(out, op.path)) !== JSON.stringify(op.value)) throw new PatchError(`test operation failed at ${op.path}`);
				break;
			default: throw new PatchError(`unknown JSON patch operation "${op.op}"`);
		}
	}
	return out;
}

const pointer = (path: string): string[] =>
	path === "" ? [] : path.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));

function parentOf(doc: Json, path: string): [parent: JsonMap | Json[], key: string] {
	const keys = pointer(path);
	const key = keys.pop();
	if (key === undefined) throw new PatchError("cannot patch the document root");
	const parent = keys.reduce<Json>((node, k) => child(node, k, path), doc);
	if (!isMap(parent) && !Array.isArray(parent)) throw new PatchError(`no object at ${path}`);
	return [parent, key];
}

function child(node: Json, key: string, path: string): Json {
	const value = Array.isArray(node) ? node[Number(key)] : isMap(node) ? node[key] : undefined;
	if (value === undefined) throw new PatchError(`path ${path} does not exist`);
	return value;
}

const get = (doc: Json, path: string): Json => pointer(path).reduce<Json>((node, k) => child(node, k, path), doc);

function add(doc: Json, path: string, value: Json): Json {
	const [parent, key] = parentOf(doc, path);
	if (!Array.isArray(parent)) parent[key] = value;
	else if (key === "-") parent.push(value);
	else {
		const i = Number(key);
		if (!Number.isInteger(i) || i < 0 || i > parent.length) throw new PatchError(`index ${key} is out of range at ${path}`);
		parent.splice(i, 0, value);
	}
	return doc;
}

function remove(doc: Json, path: string): [doc: Json, removed: Json] {
	const [parent, key] = parentOf(doc, path);
	const removed = child(parent, key, path);
	if (Array.isArray(parent)) parent.splice(Number(key), 1);
	else delete parent[key];
	return [doc, removed];
}

/** RFC 7386. */
function mergePatch(doc: Json, patch: Json): Json {
	if (!isMap(patch)) return clone(patch);
	const out: JsonMap = isMap(doc) ? clone(doc) : {};
	for (const [k, v] of Object.entries(patch)) {
		if (v === null) delete out[k];
		else out[k] = mergePatch(out[k] ?? null, v);
	}
	return out;
}

/**
 * The patchMergeKey of each list kubectl patches by element, from the
 * Kubernetes API types this server serves. Any other list is replaced whole.
 */
function mergeKey(path: string[]): string | undefined {
	const field = path.at(-1);
	if (field === "ports") return path.some((p) => p.endsWith("ontainers")) ? "containerPort" : "port";
	return field === undefined ? undefined : MERGE_KEYS[field];
}

const MERGE_KEYS: Record<string, string> = {
	containers: "name", initContainers: "name", ephemeralContainers: "name", env: "name", volumes: "name",
	volumeMounts: "mountPath", volumeDevices: "devicePath", imagePullSecrets: "name", resourceClaims: "name",
	conditions: "type", addresses: "type", ownerReferences: "uid", hostAliases: "ip", topologySpreadConstraints: "topologyKey",
};

/** Lists of strings merged as sets. */
const SET_LISTS = new Set(["finalizers"]);

const DELETE_FROM = "$deleteFromPrimitiveList/";

/** Strategic merge patch, with the directives kubectl's two-way merge emits. */
function strategicMerge(doc: Json, patch: Json, path: string[]): Json {
	if (!isMap(patch)) return clone(patch);
	if (patch.$patch === "replace") return withoutDirectives(patch);
	if (patch.$patch === "delete") throw new PatchError("$patch: delete is only valid on a list element");
	const out: JsonMap = isMap(doc) ? clone(doc) : {};
	if (Array.isArray(patch.$retainKeys)) {
		for (const k of Object.keys(out)) if (!patch.$retainKeys.includes(k)) delete out[k];
	}
	for (const [k, v] of Object.entries(patch)) {
		if (k.startsWith(DELETE_FROM)) {
			const field = k.slice(DELETE_FROM.length);
			const list = out[field];
			if (Array.isArray(list) && Array.isArray(v)) out[field] = list.filter((x) => !v.includes(x));
			continue;
		}
		if (k.startsWith("$")) continue;
		if (v === null) delete out[k];
		else if (Array.isArray(v)) out[k] = mergeList(out[k], v, [...path, k]);
		else out[k] = strategicMerge(out[k] ?? null, v, [...path, k]);
	}
	return out;
}

function mergeList(doc: Json | undefined, patch: Json[], path: string[]): Json[] {
	const original = Array.isArray(doc) ? clone(doc) : [];
	if (patch.some((x) => isMap(x) && x.$patch === "replace")) {
		return patch.filter((x) => !(isMap(x) && x.$patch === "replace")).map(withoutDirectives);
	}
	if (SET_LISTS.has(path.at(-1) ?? "")) return [...original, ...patch.filter((x) => !original.includes(x))];
	const key = mergeKey(path);
	if (!key || !patch.every(isMap)) return patch.map(withoutDirectives);
	const out = original;
	for (const item of patch as JsonMap[]) {
		const i = out.findIndex((x) => isMap(x) && x[key] === item[key]);
		if (item.$patch === "delete") {
			if (i >= 0) out.splice(i, 1);
		} else if (i >= 0) {
			out[i] = strategicMerge(out[i]!, item, path);
		} else {
			out.push(withoutDirectives(item));
		}
	}
	return out;
}

function withoutDirectives(v: Json): Json {
	if (Array.isArray(v)) return v.map(withoutDirectives);
	if (!isMap(v)) return v;
	return Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith("$")).map(([k, x]) => [k, withoutDirectives(x)]));
}
