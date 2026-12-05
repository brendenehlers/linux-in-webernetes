import { createKernel, encodeKwsparse, isZeroBlock, resetDataDisk, type NetSpec } from "unkernel";
import { APK_MIRROR_PATH } from "./protocol.ts";

const PACKAGES = [
	"xorg-server", "xf86-video-fbdev", "xf86-input-evdev",
	"xfce4", "xfce4-terminal", "font-dejavu", "dbus", "dbus-x11", "adwaita-icon-theme",
];

/** Installs Xfce unless the disk already has it: a pod made from the image skips straight past it. */
export const SETUP = `set -e
sed -i 's#https://#http://#' /etc/apk/repositories
grep -q '/community$' /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories
if apk info -e xfce4-session xorg-server >/dev/null 2>&1; then
	echo "xfce already on this disk"
else
	echo "installing xorg and xfce"
	apk add --no-progress ${PACKAGES.join(" ")}
fi
sync`;

/** Plain HTTP to Alpine's CDN goes to the same-origin proxy; nothing else leaves the guest. */
export function netSpec(): NetSpec {
	return {
		kind: "net",
		backend: {
			kind: "wisp",
			servers: "wss://no-wisp.invalid/",
			routes: { "dl-cdn.alpinelinux.org": `${globalThis.location.origin}${APK_MIRROR_PATH}` },
		},
	};
}

export const distroUrl = () => `${globalThis.location.origin}/distros/alpine.erofs`;

const BLOCK = 4096;
const BUILD_DISK = "w8s-xfce-build";
/** Named after the setup script, so changing the packages builds a new image. */
const IMAGE_FILE = `w8s-xfce-${fnv1a(SETUP)}.kwsparse`;
const IMAGE_PATTERN = /^w8s-xfce-[0-9a-f]+\.kwsparse$/;

let image: Promise<File> | undefined;
const listeners = new Set<(text: string) => void>();
const emit = (text: string) => listeners.forEach((l) => l(text));

/**
 * A data disk with Xfce installed, as a kwsparse template for new pod disks.
 * It is built once per browser by a VM of its own (so no running pod's disk
 * is read while in use) and kept in OPFS. `onOutput` gets the build's output
 * while this caller waits on it.
 */
export async function xfceDiskImage(onOutput: (text: string) => void): Promise<File> {
	listeners.add(onOutput);
	try {
		image ??= loadOrBuild().catch((err: unknown) => {
			image = undefined;
			throw err;
		});
		return await image;
	} finally {
		listeners.delete(onOutput);
	}
}

async function loadOrBuild(): Promise<File> {
	const root = await navigator.storage.getDirectory();
	const saved = await root.getFileHandle(IMAGE_FILE).then((h) => h.getFile(), () => undefined);
	if (saved) return saved;
	for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) {
		if (IMAGE_PATTERN.test(name)) await root.removeEntry(name);
	}
	const bytes = await build();
	const handle = await root.getFileHandle(IMAGE_FILE, { create: true });
	const out = await handle.createWritable();
	await out.write(bytes);
	await out.close();
	return await handle.getFile();
}

async function build(): Promise<Uint8Array<ArrayBuffer>> {
	await resetDataDisk({ name: BUILD_DISK, backend: "opfs" }).catch(() => {});
	emit("building the Xfce disk image, once for this browser\n");
	const started = performance.now();
	const vm = await createKernel({
		worker: true,
		distro: distroUrl(),
		disks: [{ kind: "data", template: "bundled", backend: "opfs", name: BUILD_DISK }],
		net: netSpec(),
		memoryMiB: 512,
		cpus: 1,
	});
	try {
		const setup = await vm.spawn("sh", ["-c", `${SETUP} 2>&1`], { user: "root", pty: false });
		setup.stderr.cancel();
		const decoder = new TextDecoder();
		await setup.stdout.pipeTo(new WritableStream<Uint8Array>({ write: (b) => emit(decoder.decode(b, { stream: true })) }));
		const end = await setup.ended;
		if (end.type !== "exit" || end.code !== 0) throw new Error(`Xfce image build failed: ${JSON.stringify(end)}`);
	} finally {
		vm.stop();
		await Promise.race([vm.exited.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
	}
	const bytes = await packDisk(`${BUILD_DISK}-v1`);
	await resetDataDisk({ name: BUILD_DISK, backend: "opfs" });
	const seconds = ((performance.now() - started) / 1000).toFixed(0);
	emit(`Xfce disk image built in ${seconds}s: ${(bytes.length / 1048576).toFixed(0)} MiB\n`);
	return bytes;
}

/**
 * The non-zero blocks of a stopped OPFS data disk as a kwsparse image. An
 * OpfsDisk keeps the disk in raw extent files `e<n>` (extent n holds bytes
 * from n * extent; a short file ends in zeros) and its size and extent
 * length in the JSON of its `meta` header.
 */
async function packDisk(dirName: string): Promise<Uint8Array<ArrayBuffer>> {
	const kwdisk = await (await navigator.storage.getDirectory()).getDirectoryHandle("kwdisk");
	const dir = await kwdisk.getDirectoryHandle(dirName);
	const meta = new TextDecoder().decode(await (await (await dir.getFileHandle("meta")).getFile()).arrayBuffer());
	const header = [...meta.matchAll(/\{"v":1[^\0]*?\}(?=\0|$)/g)]
		.map((m) => JSON.parse(m[0]) as { size: number; extent: number; seq: number })
		.sort((a, b) => b.seq - a.seq)[0];
	if (!header) throw new Error(`${dirName}: no disk header`);
	const blocks: Array<[number, Uint8Array]> = [];
	for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
		const extent = /^e(\d+)$/.exec(name);
		if (!extent || handle.kind !== "file") continue;
		const bytes = new Uint8Array(await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer());
		const first = (Number(extent[1]) * header.extent) / BLOCK;
		for (let off = 0; off < bytes.length; off += BLOCK) {
			const block = bytes.length - off >= BLOCK ? bytes.subarray(off, off + BLOCK) : padded(bytes.subarray(off));
			if (!isZeroBlock(block)) blocks.push([first + off / BLOCK, block]);
		}
	}
	blocks.sort((a, b) => a[0] - b[0]);
	return encodeKwsparse({ size: header.size, blockSize: BLOCK, blocks }) as Uint8Array<ArrayBuffer>;
}

function padded(tail: Uint8Array): Uint8Array {
	const block = new Uint8Array(BLOCK);
	block.set(tail);
	return block;
}

function fnv1a(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
	return (h >>> 0).toString(16);
}
