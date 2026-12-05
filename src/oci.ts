import { REGISTRY_PATH } from "./protocol.ts";

/**
 * Pulling OCI and Docker images from real registries, through the dev
 * server's same-origin proxy. Blobs are kept in Cache Storage by digest, so
 * an image is downloaded once per browser; manifests are fetched again on
 * each pull, as for a tag with imagePullPolicy Always.
 */

export interface ImageRef {
	registry: string;
	repository: string;
	/** A tag, or a digest ("sha256:…"). */
	reference: string;
}

/** The parts of the image config a container runs with. */
export interface ImageConfig {
	entrypoint: string[];
	cmd: string[];
	env: string[];
	workingDir: string;
	user: string;
	exposedPorts: number[];
}

export interface Layer {
	digest: string;
	mediaType: string;
	size: number;
}

export interface PulledImage {
	/** The config's digest: the same image under any name. */
	id: string;
	config: ImageConfig;
	layers: Layer[];
}

const DEFAULT_REGISTRY = "registry-1.docker.io";
const PLATFORM = { os: "linux", architecture: "arm64" };

/** `nginx`, `bitnami/redis:7`, `ghcr.io/org/app@sha256:…`, as Docker reads them. */
export function parseRef(ref: string): ImageRef {
	let rest = ref;
	let reference = "latest";
	const at = rest.indexOf("@");
	if (at >= 0) {
		reference = rest.slice(at + 1);
		rest = rest.slice(0, at);
	}
	const slash = rest.indexOf("/");
	const first = slash >= 0 ? rest.slice(0, slash) : "";
	const hasRegistry = slash >= 0 && (first.includes(".") || first.includes(":") || first === "localhost");
	let registry = hasRegistry ? first : DEFAULT_REGISTRY;
	let repository = hasRegistry ? rest.slice(slash + 1) : rest;
	const colon = repository.lastIndexOf(":");
	if (colon >= 0) {
		if (at < 0) reference = repository.slice(colon + 1);
		repository = repository.slice(0, colon);
	}
	if (registry === "docker.io" || registry === "index.docker.io") registry = DEFAULT_REGISTRY;
	if (registry === DEFAULT_REGISTRY && !repository.includes("/")) repository = `library/${repository}`;
	return { registry, repository, reference };
}

const MANIFEST_TYPES = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

interface Descriptor {
	mediaType: string;
	digest: string;
	size: number;
	platform?: { os?: string; architecture?: string; variant?: string };
}
interface Manifest {
	mediaType?: string;
	manifests?: Descriptor[];
	config?: Descriptor;
	layers?: Descriptor[];
}
interface ConfigBlob {
	architecture?: string;
	config?: {
		Entrypoint?: string[] | null;
		Cmd?: string[] | null;
		Env?: string[] | null;
		WorkingDir?: string;
		User?: string;
		ExposedPorts?: Record<string, unknown> | null;
	};
}

const tokens = new Map<string, string>();

/** A registry API GET, with the Bearer token flow registries ask for in a 401. */
async function registryGet(ref: ImageRef, path: string, accept?: string): Promise<Response> {
	const url = `${REGISTRY_PATH}/${ref.registry}/v2/${ref.repository}/${path}`;
	const key = `${ref.registry}/${ref.repository}`;
	const send = () => {
		const headers: Record<string, string> = {};
		if (accept) headers.accept = accept;
		const token = tokens.get(key);
		if (token) headers.authorization = `Bearer ${token}`;
		return fetch(url, { headers });
	};
	let response = await send();
	if (response.status === 401) {
		const challenge = response.headers.get("www-authenticate") ?? "";
		tokens.set(key, await fetchToken(ref, challenge));
		response = await send();
	}
	if (response.status === 401 || response.status === 403 || response.status === 404) {
		throw new Error(
			`pull access denied, repository does not exist or may require authorization: ${response.status} ${await response.text().catch(() => "")}`.trim(),
		);
	}
	if (!response.ok) throw new Error(`${ref.registry} answered ${response.status} for ${path}`);
	return response;
}

async function fetchToken(ref: ImageRef, challenge: string): Promise<string> {
	const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
	if (!/^Bearer /i.test(challenge) || !params.realm) throw new Error(`${ref.registry} asks for unsupported authentication: ${challenge}`);
	const realm = new URL(params.realm);
	const query = new URLSearchParams(realm.search);
	if (params.service) query.set("service", params.service);
	query.set("scope", params.scope ?? `repository:${ref.repository}:pull`);
	const response = await fetch(`${REGISTRY_PATH}/${realm.host}${realm.pathname}?${query}`);
	if (!response.ok) throw new Error(`token request to ${realm.host} failed: ${response.status}`);
	const body = (await response.json()) as { token?: string; access_token?: string };
	const token = body.token ?? body.access_token;
	if (!token) throw new Error(`no token from ${realm.host}`);
	return token;
}

const BLOB_CACHE = "w8s-oci-blobs";
const blobKey = (digest: string) => `${globalThis.location.origin}/oci-blob/${digest}`;

/** Downloads a blob into Cache Storage unless it is already there. */
async function ensureBlob(ref: ImageRef, digest: string): Promise<void> {
	const cache = await caches.open(BLOB_CACHE);
	if (await cache.match(blobKey(digest))) return;
	const response = await registryGet(ref, `blobs/${digest}`);
	await cache.put(blobKey(digest), new Response(response.body, { headers: { "content-type": "application/octet-stream" } }));
}

async function blob(digest: string): Promise<Response> {
	const response = await (await caches.open(BLOB_CACHE)).match(blobKey(digest));
	if (!response) throw new Error(`blob ${digest} is not in the cache`);
	return response;
}

/** Resolves the reference to its linux/arm64 image and downloads its config and layers. */
export async function pull(imageRef: string): Promise<PulledImage> {
	const ref = parseRef(imageRef);
	let manifest = (await (await registryGet(ref, `manifests/${ref.reference}`, MANIFEST_TYPES)).json()) as Manifest;
	if (manifest.manifests) {
		const match = manifest.manifests.find((m) => m.platform?.os === PLATFORM.os && m.platform.architecture === PLATFORM.architecture);
		if (!match) {
			const platforms = manifest.manifests.map((m) => `${m.platform?.os}/${m.platform?.architecture}`).join(", ");
			throw new Error(`no matching manifest for linux/arm64 in the manifest list entries (${platforms})`);
		}
		manifest = (await (await registryGet(ref, `manifests/${match.digest}`, MANIFEST_TYPES)).json()) as Manifest;
	}
	if (!manifest.config || !manifest.layers) throw new Error(`unsupported manifest type ${manifest.mediaType ?? "(none)"}`);
	await ensureBlob(ref, manifest.config.digest);
	const config = (await (await blob(manifest.config.digest)).json()) as ConfigBlob;
	if (config.architecture && config.architecture !== PLATFORM.architecture) {
		throw new Error(`image is for ${config.architecture}, and this cluster's nodes are linux/arm64`);
	}
	for (const layer of manifest.layers) await ensureBlob(ref, layer.digest);
	const c = config.config ?? {};
	return {
		id: manifest.config.digest,
		config: {
			entrypoint: c.Entrypoint ?? [],
			cmd: c.Cmd ?? [],
			env: c.Env ?? [],
			workingDir: c.WorkingDir || "/",
			user: c.User ?? "",
			exposedPorts: Object.keys(c.ExposedPorts ?? {})
				.filter((p) => !p.endsWith("/udp"))
				.map((p) => Number.parseInt(p, 10))
				.filter((p) => p > 0),
		},
		layers: manifest.layers.map(({ digest, mediaType, size }) => ({ digest, mediaType, size })),
	};
}

/** A layer as an uncompressed tar stream. */
export async function openLayer(layer: Layer): Promise<ReadableStream<Uint8Array>> {
	const body = (await blob(layer.digest)).body;
	if (!body) throw new Error(`layer ${layer.digest} is empty`);
	if (/gzip/.test(layer.mediaType)) return body.pipeThrough(new DecompressionStream("gzip"));
	if (/zstd/.test(layer.mediaType)) return body.pipeThrough(new DecompressionStream("zstd" as CompressionFormat));
	return body;
}

/** What a layer deletes from the layers below it. */
export interface Whiteouts {
	/** Paths to remove, relative to the root. */
	removed: string[];
	/** Directories whose lower contents are hidden. */
	opaque: string[];
}

const WHITEOUT = ".wh.";
const OPAQUE = ".wh..wh..opq";

/** Reads a layer's tar headers for its whiteout entries. */
export async function scanWhiteouts(tar: ReadableStream<Uint8Array>): Promise<Whiteouts> {
	const input = new BlockReader(tar.getReader());
	const out: Whiteouts = { removed: [], opaque: [] };
	let longName: string | undefined;
	try {
		for (;;) {
			const header = await input.read(512);
			if (!header || header.every((b) => b === 0)) break;
			const size = octal(header.subarray(124, 136));
			const type = String.fromCharCode(header[156]!);
			const padded = Math.ceil(size / 512) * 512;
			if (type === "L" || type === "x") {
				const data = (await input.read(padded)) ?? new Uint8Array(0);
				const text = new TextDecoder().decode(data.subarray(0, size));
				longName = type === "L" ? text.replace(/\0.*$/s, "") : (paxPath(text) ?? longName);
				continue;
			}
			const name = longName ?? ustarName(header);
			longName = undefined;
			await input.skip(padded);
			const path = name.replace(/^(\.\/|\/)+/, "").replace(/\/+$/, "");
			const slash = path.lastIndexOf("/");
			const dir = slash >= 0 ? path.slice(0, slash) : "";
			const base = path.slice(slash + 1);
			if (base === OPAQUE) out.opaque.push(dir);
			else if (base.startsWith(WHITEOUT)) out.removed.push(`${dir ? `${dir}/` : ""}${base.slice(WHITEOUT.length)}`);
		}
	} finally {
		await input.cancel();
	}
	const safe = (p: string) => !p.split("/").includes("..");
	return { removed: out.removed.filter(safe), opaque: out.opaque.filter(safe) };
}

function ustarName(header: Uint8Array): string {
	const field = (from: number, to: number) => new TextDecoder().decode(header.subarray(from, to)).replace(/\0.*$/s, "");
	const name = field(0, 100);
	const prefix = new TextDecoder().decode(header.subarray(257, 262)) === "ustar" ? field(345, 500) : "";
	return prefix ? `${prefix}/${name}` : name;
}

function paxPath(records: string): string | undefined {
	for (const line of records.split("\n")) {
		const m = /^\d+ path=(.*)$/s.exec(line);
		if (m) return m[1];
	}
	return undefined;
}

function octal(field: Uint8Array): number {
	if (field[0]! & 0x80) {
		let n = field[0]! & 0x7f;
		for (let i = 1; i < field.length; i++) n = n * 256 + field[i]!;
		return n;
	}
	const text = new TextDecoder().decode(field).replace(/[\0 ]+/g, "");
	return text ? Number.parseInt(text, 8) : 0;
}

class BlockReader {
	private chunk: Uint8Array = new Uint8Array(0);
	private off = 0;
	constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

	/** `n` bytes, or undefined at the end of the stream. */
	async read(n: number): Promise<Uint8Array | undefined> {
		const out = new Uint8Array(n);
		let got = 0;
		while (got < n) {
			if (this.off === this.chunk.length && !(await this.next())) return undefined;
			const k = Math.min(n - got, this.chunk.length - this.off);
			out.set(this.chunk.subarray(this.off, this.off + k), got);
			got += k;
			this.off += k;
		}
		return out;
	}

	async skip(n: number): Promise<void> {
		while (n > 0) {
			if (this.off === this.chunk.length && !(await this.next())) return;
			const k = Math.min(n, this.chunk.length - this.off);
			n -= k;
			this.off += k;
		}
	}

	async cancel(): Promise<void> {
		await this.reader.cancel().catch(() => {});
	}

	private async next(): Promise<boolean> {
		const r = await this.reader.read();
		if (r.done) return false;
		this.chunk = r.value;
		this.off = 0;
		return true;
	}
}
