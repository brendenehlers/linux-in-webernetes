import * as w8s from "@ngrok/webernetes";
import { createKernel, domButtonToLinux, domCodeToLinux, resetDataDisk, type WorkerKernel } from "unkernel";
import {
	APK_MIRROR_PATH,
	DESKTOP_PORT,
	SCREEN,
	type DesktopFrame,
	type DesktopInput,
	type DesktopPhase,
	type DesktopStatus,
} from "./protocol.ts";
import { DESKTOP_PACKAGES } from "./packages.ts";


const SETUP = `set -e
sed -i 's#https://#http://#' /etc/apk/repositories
grep -q '/community$' /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories
if apk info -e xfce4-session xorg-server >/dev/null 2>&1; then
	echo "xfce already on this pod's disk"
else
	echo "installing xorg and xfce onto this pod's disk"
	apk add --no-progress ${DESKTOP_PACKAGES.join(" ")}
fi`;

const FRAME_INTERVAL_MS = 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const POD_DISK_PREFIX = "w8s-pod-";
const diskName = (podUid: string) => `${POD_DISK_PREFIX}${podUid}`;

/**
 * One Xfce desktop per container: its own unkernel in its own Web Worker,
 * its own OPFS disk, and its screen and input served on DESKTOP_PORT through
 * the cluster network. webernetes makes one image instance per container, so
 * exec probes and `kubectl exec` land on the same instance and run in the
 * same guest.
 */
export class XfceImage extends w8s.BaseImage {
	static readonly imageName = "unkernel/xfce";
	static readonly imageVersion = "4.20";
	readonly defaultCommand = ["xfce-desktop"];

	private vm: WorkerKernel | undefined;
	private status: DesktopStatus = { phase: "booting", detail: "", frameSeq: 0 };
	private latest: DesktopFrame | undefined;

	override async exec(ctx: w8s.ProcessContext, argv: readonly string[]): Promise<number> {
		if (argv[0] === "xfce-desktop") return await this.runDesktop(ctx);
		const vm = this.vm;
		if (!vm || this.status.phase === "booting") {
			ctx.writeStderr("guest is still booting\n");
			return 1;
		}
		const [file, ...args] = argv;
		const r = await vm.exec(file ?? "true", args, { user: "root", timeout: 10_000 }).catch((e: unknown) => ({
			stdout: "", stderr: `${String(e)}\n`, exitCode: 126,
		}));
		ctx.writeStdout(String(r.stdout));
		ctx.writeStderr(String(r.stderr));
		return r.exitCode ?? 1;
	}

	private set(phase: DesktopPhase, detail: string, ctx?: w8s.ProcessContext): void {
		this.status = { ...this.status, phase, detail };
		ctx?.writeStdout(`[${phase}] ${detail}\n`);
	}

	private async runDesktop(ctx: w8s.ProcessContext): Promise<number> {
		ctx.listenHttp(DESKTOP_PORT, async (_c, req) => this.serve(req));
		const exited = this.start(ctx).then(
			(vm) => vm.exited.then((e) => (e.kind === "halt" ? 0 : (e.code || 1))),
			(err: unknown) => {
				this.set("failed", err instanceof Error ? err.message : String(err), ctx);
				return 1;
			},
		);
		const code = await Promise.race([ctx.waitUntilKilled(), exited]);
		console.info(`[${ctx.pod.name}] container ending (code ${code})`);
		await this.shutdown(ctx);
		return code;
	}

	private async start(ctx: w8s.ProcessContext): Promise<WorkerKernel> {
		const origin = globalThis.location.origin;
		this.set("booting", `kernel in a worker, disk ${diskName(ctx.pod.uid)}`, ctx);
		const vm = await createKernel({
			worker: true,
			distro: `${origin}/distros/alpine.erofs`,
			disks: [{ kind: "data", template: "bundled", backend: "opfs", name: diskName(ctx.pod.uid) }],
			net: {
				kind: "net",
				backend: {
					// The guest reaches nothing but the page's own server: apk's plain HTTP
					// to Alpine's CDN is answered from the mirror under public/, and any
					// other connection goes to a Wisp path this server does not serve.
					kind: "wisp",
					servers: `${origin.replace(/^http/, "ws")}/no-wisp/`,
					routes: { "dl-cdn.alpinelinux.org": `${origin}${APK_MIRROR_PATH}` },
				},
			},
			display: { ...SCREEN },
			memoryMiB: 512,
			cpus: 1,
		});
		this.vm = vm;

		this.set("installing", "apk add xorg + xfce", ctx);
		const setup = await vm.spawn("sh", ["-c", `${SETUP} 2>&1`], { user: "root", pty: false });
		setup.stderr.cancel();
		const decoder = new TextDecoder();
		await setup.stdout.pipeTo(new WritableStream<Uint8Array>({
			write: (bytes) => {
				const chunk = decoder.decode(bytes, { stream: true });
				ctx.writeStdout(chunk);
				const line = chunk.trim().split("\n").at(-1);
				if (line) this.status = { ...this.status, detail: line };
			},
		}));
		const end = await setup.ended;
		if (end.type !== "exit" || end.code !== 0) throw new Error(`setup failed: ${JSON.stringify(end)}`);

		this.set("starting", "Xorg on /dev/fb0, then xfce4-session", ctx);
		const x = await vm.spawn("sh", ["-c", "exec Xorg :0 -nolisten tcp -noreset > /tmp/x.log 2>&1"], { user: "root", pty: false });
		x.stdout.cancel();
		x.stderr.cancel();
		for (let i = 0; i < 60; i++) {
			if ((await vm.exec("test", ["-e", "/tmp/.X11-unix/X0"], { user: "root" })).exitCode === 0) break;
			await sleep(1000);
		}
		const session = await vm.spawn("sh", ["-c", "DISPLAY=:0 exec dbus-run-session startxfce4 > /tmp/xfce.log 2>&1"], { pty: false });
		session.stdout.cancel();
		session.stderr.cancel();
		this.set("running", "xfce4-session started", ctx);
		void this.encodeFrames(vm);
		return vm;
	}

	private async encodeFrames(vm: WorkerKernel): Promise<void> {
		const canvas = new OffscreenCanvas(SCREEN.width, SCREEN.height);
		const g = canvas.getContext("2d")!;
		let seq = -1;
		while (this.vm === vm) {
			await sleep(FRAME_INTERVAL_MS);
			if (vm.frameSeq === seq) continue;
			const frame = vm.frame();
			if (!frame) continue;
			seq = vm.frameSeq;
			if (canvas.width !== frame.width || canvas.height !== frame.height) {
				canvas.width = frame.width;
				canvas.height = frame.height;
			}
			g.putImageData(new ImageData(new Uint8ClampedArray(frame.data), frame.width, frame.height), 0, 0);
			const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 });
			this.latest = { seq, width: frame.width, height: frame.height, jpeg: await base64(blob) };
			this.status = { ...this.status, frameSeq: seq };
		}
	}

	private async serve(req: w8s.HttpRequest): Promise<w8s.HttpResponse> {
		const path = req.url.pathname;
		if (req.method === "GET" && path === "/status") return json(200, this.status);
		if (req.method === "GET" && path === "/frame") {
			if (!this.latest) return json(503, { error: "no frame yet" });
			if (req.url.searchParams.get("after") === String(this.latest.seq)) return json(204, null);
			return json(200, this.latest);
		}
		if (req.method === "POST" && path === "/input") {
			const evdev = this.vm?.evdev;
			if (!evdev) return json(503, { error: "no display yet" });
			for (const ev of JSON.parse(req.body ?? "[]") as DesktopInput[]) applyInput(evdev, ev);
			return json(204, null);
		}
		return json(404, { error: "not found" });
	}

	private async shutdown(ctx: w8s.ProcessContext): Promise<void> {
		const vm = this.vm;
		this.vm = undefined;
		this.latest = undefined;
		// The process is already killed here, and a killed ProcessContext throws on output.
		this.set("stopping", "powering off");
		const log = (m: string) => console.info(`[${ctx.pod.name}] ${m}`);
		if (vm) {
			await vm.exec("sync", [], { user: "root", timeout: 3000 }).catch(() => {});
			vm.stop();
			await Promise.race([vm.exited.catch(() => {}), sleep(5000)]);
			log("kernel stopped");
		}
		const pod = await ctx.api.corev1
			.readNamespacedPod({ name: ctx.pod.name, namespace: ctx.pod.namespace })
			.catch(() => undefined);
		if (!pod || pod.metadata?.deletionTimestamp || pod.metadata?.uid !== ctx.pod.uid) {
			await resetDataDisk({ name: diskName(ctx.pod.uid), backend: "opfs" }).then(
				() => log("pod deleted, disk removed"),
				(err: unknown) => console.warn(`[${ctx.pod.name}] disk not removed`, err),
			);
		} else {
			log("container stopped, pod still exists: disk kept for the restart");
		}
	}
}

type Evdev = NonNullable<WorkerKernel["evdev"]>;

function applyInput(evdev: Evdev, ev: DesktopInput): void {
	switch (ev.t) {
		case "move":
			evdev.moveTo(ev.x, ev.y);
			return;
		case "button": {
			const code = domButtonToLinux(ev.button);
			if (code !== undefined) evdev.tabletButton(code, ev.down);
			return;
		}
		case "wheel":
			evdev.tabletWheel(ev.clicks);
			return;
		case "key": {
			const code = domCodeToLinux(ev.code);
			if (code !== undefined) evdev.key(code, ev.down);
			return;
		}
		case "release":
			evdev.releaseAll();
			return;
	}
}

function json(status: number, body: unknown): w8s.HttpResponse {
	return { status, header: { "Content-Type": ["application/json"] }, body: body === null ? "" : JSON.stringify(body) };
}

async function base64(blob: Blob): Promise<string> {
	const bytes = new Uint8Array(await blob.arrayBuffer());
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}
