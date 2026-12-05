import { createKernel, isZeroBlock, resetDataDisk, type NetSpec } from "unkernel";
import { APK_MIRROR_PATH, WISP_PATH } from "./protocol.ts";

/** Plain HTTP to Alpine's CDN goes to the same-origin proxy; everything else to the internet through the Wisp server. */
export function netSpec(): NetSpec {
	return {
		kind: "net",
		backend: {
			kind: "wisp",
			servers: `${globalThis.location.origin.replace(/^http/, "ws")}${WISP_PATH}`,
			routes: { "dl-cdn.alpinelinux.org": `${globalThis.location.origin}${APK_MIRROR_PATH}` },
		},
	};
}

export const distroUrl = () => `${globalThis.location.origin}/distros/alpine.erofs`;

/** Alpine's repositories over plain HTTP (which netSpec routes), community included. */
export const APK_REPOSITORIES = `sed -i 's#https://#http://#' /etc/apk/repositories
grep -q '/community$' /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories`;

const BLOCK = 4096;

/*
 * unkernel's OPFS disk layout (js/web/opfs-disk.ts), which this file reads
 * and writes directly so that no disk ever has to fit in memory:
 * kwdisk/<name>-v1/ holds raw extent files `e<n>` (extent n holds the bytes
 * from n * EXTENT; a short or missing file reads as zeros) and `meta`, two
 * 4 KiB header slots of "KWOPFSH1", the JSON's length and CRC-32, then the
 * JSON. The newer slot (higher seq) wins.
 */
const EXTENT = 8 * 1024 * 1024;
const SLOT = 4096;
const SLOT_MAGIC = "KWOPFSH1";
/** kwsparse: "KWSPARS1", size (u64), block size (u32), block count (u32), the block indices (u64 each), the blocks. */
const SPARSE_MAGIC = "KWSPARS1";
const SPARSE_HEADER = 24;

interface OpfsHeader {
	size: number;
	extent: number;
	seq: number;
	complete: boolean;
}

/**
 * A data disk with packages installed by `setup`, built once per browser by
 * a VM of its own and kept in OPFS as a gzipped image named after the setup
 * script, so changing the script builds a new image.
 */
export class DiskImage {
	private image: Promise<File> | undefined;
	private readonly listeners = new Set<(text: string) => void>();
	private readonly file: string;
	private readonly pattern: RegExp;
	private readonly buildDisk: string;

	constructor(
		readonly id: string,
		readonly label: string,
		readonly setup: string,
	) {
		this.file = `w8s-${id}-${fnv1a(setup)}.kwsparse.gz`;
		this.pattern = new RegExp(`^w8s-${id}-[0-9a-f]+\\.kwsparse(\\.gz)?$`);
		this.buildDisk = `w8s-${id}-build`;
	}

	/**
	 * Makes the OPFS data disk `name` a copy of this image, streamed from the
	 * gzipped image a block at a time. `onOutput` gets the build's output
	 * while this caller waits on it.
	 */
	async seed(name: string, onOutput: (text: string) => void): Promise<void> {
		this.listeners.add(onOutput);
		try {
			this.image ??= this.loadOrBuild().catch((err: unknown) => {
				this.image = undefined;
				throw err;
			});
			await unpackDisk(await this.image, `${name}-v1`);
		} finally {
			this.listeners.delete(onOutput);
		}
	}

	private emit(text: string): void {
		this.listeners.forEach((l) => l(text));
	}

	private async loadOrBuild(): Promise<File> {
		const root = await navigator.storage.getDirectory();
		for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) {
			if (this.pattern.test(name) && name !== this.file) await root.removeEntry(name);
		}
		const saved = await root.getFileHandle(this.file).then((h) => h.getFile(), () => undefined);
		if (saved?.size) return saved;
		return await this.build(await root.getFileHandle(this.file, { create: true }));
	}

	/** A VM of its own runs the setup on an empty disk, so no running pod's disk is read while in use. */
	private async build(out: FileSystemFileHandle): Promise<File> {
		await resetDataDisk({ name: this.buildDisk, backend: "opfs" }).catch(() => {});
		this.emit(`building the ${this.label} disk image, once for this browser\n`);
		const started = performance.now();
		const vm = await createKernel({
			worker: true,
			distro: distroUrl(),
			disks: [{ kind: "data", template: "bundled", backend: "opfs", name: this.buildDisk }],
			net: netSpec(),
			memoryMiB: 512,
			cpus: 1,
		});
		try {
			const setup = await vm.spawn("sh", ["-c", `${this.setup} 2>&1`], { user: "root", pty: false });
			setup.stderr.cancel();
			const decoder = new TextDecoder();
			await setup.stdout.pipeTo(new WritableStream<Uint8Array>({ write: (b) => this.emit(decoder.decode(b, { stream: true })) }));
			const end = await setup.ended;
			if (end.type !== "exit" || end.code !== 0) throw new Error(`${this.label} image build failed: ${JSON.stringify(end)}`);
		} finally {
			vm.stop();
			await Promise.race([vm.exited.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
		}
		await packDisk(`${this.buildDisk}-v1`, await out.createWritable());
		await resetDataDisk({ name: this.buildDisk, backend: "opfs" });
		const file = await out.getFile();
		const seconds = ((performance.now() - started) / 1000).toFixed(0);
		this.emit(`${this.label} disk image built in ${seconds}s: ${(file.size / 1048576).toFixed(0)} MiB gzipped\n`);
		return file;
	}
}

/** Writes a stopped OPFS disk's non-zero blocks to `out` as a gzipped kwsparse image, an extent at a time. */
async function packDisk(dirName: string, out: WritableStream<Uint8Array>): Promise<void> {
	const dir = await (await kwdisk()).getDirectoryHandle(dirName);
	const header = await readHeader(dir);
	const extents: Array<[number, FileSystemFileHandle]> = [];
	for await (const [name, handle] of entries(dir)) {
		const m = /^e(\d+)$/.exec(name);
		if (m && handle.kind === "file") extents.push([Number(m[1]), handle as FileSystemFileHandle]);
	}
	extents.sort((a, b) => a[0] - b[0]);
	const nonZero = async ([x, handle]: [number, FileSystemFileHandle]) => {
		const raw = new Uint8Array(await (await handle.getFile()).arrayBuffer());
		const bytes = raw.length % BLOCK ? padTo(raw, Math.ceil(raw.length / BLOCK) * BLOCK) : raw;
		const offsets: number[] = [];
		for (let off = 0; off < bytes.length; off += BLOCK) if (!isZeroBlock(bytes.subarray(off, off + BLOCK))) offsets.push(off);
		return { first: (x * header.extent) / BLOCK, bytes, offsets };
	};

	const indices: number[] = [];
	for (const extent of extents) {
		const { first, offsets } = await nonZero(extent);
		for (const off of offsets) indices.push(first + off / BLOCK);
	}
	const head = new Uint8Array(SPARSE_HEADER + 8 * indices.length);
	const dv = new DataView(head.buffer);
	ascii(head, SPARSE_MAGIC);
	dv.setBigUint64(8, BigInt(header.size), true);
	dv.setUint32(16, BLOCK, true);
	dv.setUint32(20, indices.length, true);
	indices.forEach((b, i) => dv.setBigUint64(SPARSE_HEADER + 8 * i, BigInt(b), true));

	const gzip = new CompressionStream("gzip");
	const written = gzip.readable.pipeTo(out);
	const w = gzip.writable.getWriter();
	await w.write(head);
	for (const extent of extents) {
		const { bytes, offsets } = await nonZero(extent);
		if (!offsets.length) continue;
		const blocks = new Uint8Array(offsets.length * BLOCK);
		offsets.forEach((off, i) => blocks.set(bytes.subarray(off, off + BLOCK), i * BLOCK));
		await w.write(blocks);
	}
	await w.close();
	await written;
}

/** Lays a gzipped kwsparse image out as a complete OPFS disk, holding one extent in memory at a time. */
async function unpackDisk(file: File, dirName: string): Promise<void> {
	const disks = await kwdisk();
	await disks.removeEntry(dirName, { recursive: true }).catch(() => {});
	const dir = await disks.getDirectoryHandle(dirName, { create: true });
	const input = new ByteReader(file.stream().pipeThrough(new DecompressionStream("gzip")).getReader());
	const head = await input.fill(new Uint8Array(SPARSE_HEADER));
	if (new TextDecoder().decode(head.subarray(0, 8)) !== SPARSE_MAGIC) throw new Error(`${file.name}: not a kwsparse image`);
	const hv = new DataView(head.buffer);
	const size = Number(hv.getBigUint64(8, true));
	const count = hv.getUint32(20, true);
	const iv = new DataView((await input.fill(new Uint8Array(8 * count))).buffer);

	const extent = new Uint8Array(EXTENT);
	let current = -1;
	let end = 0;
	const flush = async () => {
		if (current < 0) return;
		const out = await (await dir.getFileHandle(`e${current}`, { create: true })).createWritable();
		await out.write(extent.subarray(0, end));
		await out.close();
		extent.fill(0, 0, end);
	};
	for (let i = 0; i < count; i++) {
		const at = Number(iv.getBigUint64(8 * i, true)) * BLOCK;
		const x = Math.floor(at / EXTENT);
		if (x !== current) {
			await flush();
			current = x;
		}
		await input.fill(extent.subarray(at - x * EXTENT, at - x * EXTENT + BLOCK));
		end = at - x * EXTENT + BLOCK;
	}
	await flush();
	// The header goes last: a copy cut off before it is an unformatted disk, made again next start.
	await writeHeader(dir, dirName, size);
}

async function writeHeader(dir: FileSystemDirectoryHandle, dirName: string, size: number): Promise<void> {
	const now = Date.now();
	const json = new TextEncoder().encode(JSON.stringify({
		v: 1,
		seq: 1,
		identity: `${dirName} size=${size} bs=${BLOCK}`,
		size,
		extent: EXTENT,
		uid: [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join(""),
		gen: 0,
		complete: true,
		origin: "template",
		created: now,
		updated: now,
	}));
	const meta = new Uint8Array(2 * SLOT);
	const slot = meta.subarray(SLOT); // seq 1 lives in slot 1
	ascii(slot, SLOT_MAGIC);
	const dv = new DataView(meta.buffer, SLOT);
	dv.setUint32(8, json.length, true);
	dv.setUint32(12, crc32(json), true);
	slot.set(json, 16);
	const out = await (await dir.getFileHandle("meta", { create: true })).createWritable();
	await out.write(meta);
	await out.close();
}

async function readHeader(dir: FileSystemDirectoryHandle): Promise<OpfsHeader> {
	const meta = new Uint8Array(await (await (await dir.getFileHandle("meta")).getFile()).arrayBuffer());
	const slots = [0, SLOT].flatMap((at) => {
		const dv = new DataView(meta.buffer, at);
		if (meta.length < at + 16 || new TextDecoder().decode(meta.subarray(at, at + 8)) !== SLOT_MAGIC) return [];
		return [JSON.parse(new TextDecoder().decode(meta.subarray(at + 16, at + 16 + dv.getUint32(8, true)))) as OpfsHeader];
	});
	const header = slots.sort((a, b) => b.seq - a.seq)[0];
	if (!header?.complete) throw new Error(`${dir.name}: not a complete disk`);
	return header;
}

class ByteReader {
	private chunk: Uint8Array = new Uint8Array(0);
	private off = 0;
	constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

	async fill<T extends Uint8Array>(dst: T): Promise<T> {
		for (let n = 0; n < dst.length;) {
			if (this.off === this.chunk.length) {
				const r = await this.reader.read();
				if (r.done) throw new Error("the disk image ended early");
				this.chunk = r.value;
				this.off = 0;
			}
			const k = Math.min(dst.length - n, this.chunk.length - this.off);
			dst.set(this.chunk.subarray(this.off, this.off + k), n);
			n += k;
			this.off += k;
		}
		return dst;
	}
}

const kwdisk = async () => await (await navigator.storage.getDirectory()).getDirectoryHandle("kwdisk", { create: true });

const entries = (dir: FileSystemDirectoryHandle) =>
	(dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();

function padTo(bytes: Uint8Array, length: number): Uint8Array {
	const out = new Uint8Array(length);
	out.set(bytes);
	return out;
}

function ascii(into: Uint8Array, s: string): void {
	for (let i = 0; i < s.length; i++) into[i] = s.charCodeAt(i);
}

let crcTable: Uint32Array | undefined;
function crc32(bytes: Uint8Array): number {
	crcTable ??= Uint32Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	let c = 0xffffffff;
	for (const b of bytes) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function fnv1a(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
	return (h >>> 0).toString(16);
}
