import protobuf from "protobufjs";

/**
 * kubectl's generated clients always send built-in kinds as protobuf
 * (`kubectl create deployment` and friends), with no switch to JSON. This
 * turns such a body back into the JSON object the webernetes client takes,
 * using the upstream schemas in src/proto (comments stripped).
 */
const MAGIC = [0x6b, 0x38, 0x73, 0x00];

const PACKAGES: Record<string, string> = {
	v1: "k8s.io.api.core.v1",
	"apps/v1": "k8s.io.api.apps.v1",
	"discovery.k8s.io/v1": "k8s.io.api.discovery.v1",
	"meta.k8s.io/v1": "k8s.io.apimachinery.pkg.apis.meta.v1",
};
const META = "k8s.io.apimachinery.pkg.apis.meta.v1";

let root: Promise<protobuf.Root> | undefined;

function loadRoot(): Promise<protobuf.Root> {
	root ??= (async () => {
		const files = import.meta.glob<string>("./proto/*.proto", { query: "?raw", import: "default" });
		const r = new protobuf.Root();
		for (const load of Object.values(files)) protobuf.parse(await load(), r, { keepCase: true });
		r.resolveAll();
		return r;
	})();
	return root;
}

export function isProtobuf(body: Uint8Array): boolean {
	return MAGIC.every((b, i) => body[i] === b);
}

export async function decodeProtobuf(body: Uint8Array): Promise<Record<string, unknown>> {
	const r = await loadRoot();
	const unknown = r.lookupType("k8s.io.apimachinery.pkg.runtime.Unknown").decode(body.subarray(MAGIC.length)) as unknown as {
		typeMeta?: { apiVersion?: string; kind?: string };
		raw: Uint8Array;
	};
	const apiVersion = unknown.typeMeta?.apiVersion ?? "v1";
	const kind = unknown.typeMeta?.kind ?? "";
	const pkg = PACKAGES[apiVersion];
	const type = (pkg && r.lookup(`${pkg}.${kind}`)) || r.lookup(`${META}.${kind}`);
	if (!(type instanceof protobuf.Type)) throw new Error(`no protobuf schema for ${apiVersion} ${kind}`);
	return { apiVersion, kind, ...(toJson(type, type.decode(unknown.raw)) as object) };
}

type Message = Record<string, unknown>;

/**
 * Go's generated marshalers write every non-pointer scalar, zeros included,
 * where JSON would omit them (a ClusterIP Service would arrive with
 * nodePort: 0 and be rejected). Zeros are dropped except in these pointer
 * fields, where a zero is what the user asked for.
 */
const KEEP_ZERO = new Set(["replicas", "terminationGracePeriodSeconds", "automountServiceAccountToken"]);
const isZero = (v: unknown) => v === 0 || v === "" || v === false;

function toJson(type: protobuf.Type, msg: Message): unknown {
	switch (type.fullName.slice(1)) {
		case `${META}.Time`:
		case `${META}.MicroTime`: {
			const seconds = number(msg.seconds);
			const nanos = number(msg.nanos);
			if (!seconds && !nanos) return null;
			return new Date(seconds * 1000 + nanos / 1e6).toISOString();
		}
		case `${META}.Duration`:
			return `${number(msg.duration) / 1e9}s`;
		case "k8s.io.apimachinery.pkg.util.intstr.IntOrString":
			return number(msg.type) === 1 ? msg.strVal : number(msg.intVal);
		case "k8s.io.apimachinery.pkg.api.resource.Quantity":
			return msg.string;
		case "k8s.io.apimachinery.pkg.runtime.RawExtension":
			return msg.raw ? JSON.parse(new TextDecoder().decode(msg.raw as Uint8Array)) : null;
	}
	const out: Message = {};
	for (const field of type.fieldsArray) {
		if (!Object.hasOwn(msg, field.name)) continue;
		const value = msg[field.name];
		const one = (v: unknown) => fieldValue(field, v);
		if (field.map) {
			const entries = Object.entries(value as Message);
			if (entries.length) out[field.name] = Object.fromEntries(entries.map(([k, v]) => [k, one(v)]));
		} else if (field.repeated) {
			if ((value as unknown[]).length) out[field.name] = (value as unknown[]).map(one);
		} else if (!isZero(value) || KEEP_ZERO.has(field.name)) {
			out[field.name] = one(value);
		}
	}
	return out;
}

function fieldValue(field: protobuf.Field, v: unknown): unknown {
	if (field.resolvedType instanceof protobuf.Type) return toJson(field.resolvedType, v as Message);
	if (v instanceof Uint8Array) return btoa(String.fromCharCode(...v));
	if (field.type === "int64" || field.type === "uint64") return number(v);
	return v;
}

function number(v: unknown): number {
	return typeof v === "object" && v !== null ? Number(String(v)) : Number(v ?? 0);
}
