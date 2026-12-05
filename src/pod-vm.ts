import type * as w8s from "@ngrok/webernetes";
import { createKernel, dataDiskInfo, resetDataDisk, type Subprocess, type VsockListener, type WorkerKernel } from "unkernel";
import { APK_REPOSITORIES, DiskImage, distroUrl, netSpec } from "./disk-image.ts";
import { openLayer, scanWhiteouts, type PulledImage } from "./oci.ts";
import { EGRESS_PATH } from "./protocol.ts";

/**
 * One unkernel VM per pod, shared by the pod's containers. The pod's network
 * namespace is a netns in the guest, joined to the VM's own namespace by a
 * veth pair, so the pod owns every port on its address:
 *
 *   inbound   cluster → listenTcp(port) → vsock → socat in the VM → podIP:port
 *   outbound  container → clusterIP:port → socat on the VM's loopback → vsock → connectTcp
 *   egress    container → 169.254.1.1:3128 → socat in the VM → vsock → WebSocket → the dev server's CONNECT proxy
 *
 * Each container runs from an overlay of its image's extracted layers, in
 * its own mount, UTS, IPC and PID namespaces (unshare --root).
 */

export const CONTAINER_DISK_PREFIX = "w8s-ctr-";
const POD_VM = { memoryMiB: 384, cpus: 1 } as const;
const IDLE_POLL_MS = 5000;
const SERVICE_SYNC_MS = 5000;
/** vsock ports on the host side: inbound forwarders are this plus the container port; Service proxies count up from OUTBOUND_VPORT. */
const INBOUND_VPORT = 0x10000;
const OUTBOUND_VPORT = 0x20000;
const EGRESS_VPORT = 0x30000;
/** The VM's end of the veth, the pod's gateway, where an HTTP CONNECT proxy leads out of the cluster. */
const GATEWAY = "169.254.1.1";
const EGRESS_PROXY_PORT = 3128;

const BASE_DISK = new DiskImage("ctr", "container runtime", `set -e
${APK_REPOSITORIES}
apk add --no-progress socat util-linux-misc tar
sync`);

const DIR = "/data/w8s";
const NETNS = "/run/netns/pod";
const POD_FILES = ["hosts", "resolv.conf", "hostname"] as const;

/** Shell single-quoting. */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const imageDir = (image: PulledImage) => `${DIR}/img/${image.id.replace(/^sha256:/, "")}`;

/** A container's main process in the guest. */
export interface Running {
	/** The host pid of the container's PID 1. */
	initPid: number;
	uid: number;
	gid: number;
	env: Record<string, string>;
	exited: Promise<number>;
}

export interface ContainerSpec {
	image: PulledImage;
	argv: string[];
}

const pods = new Map<string, PodVm>();

export class PodVm {
	/** The pod's VM, booting it for the first container. */
	static acquire(ctx: w8s.ProcessContext): PodVm {
		let pod = pods.get(ctx.pod.uid);
		if (!pod || pod.stopped) {
			pod = new PodVm(ctx);
			pods.set(ctx.pod.uid, pod);
		}
		pod.users.add(ctx);
		return pod;
	}

	private readonly users = new Set<w8s.ProcessContext>();
	private readonly ready: Promise<WorkerKernel>;
	private readonly images = new Map<string, Promise<void>>();
	private readonly inbound = new Map<number, Promise<Subprocess>>();
	private readonly outbound = new Map<string, { proxy: Subprocess; listener: VsockListener }>();
	private nextVport = OUTBOUND_VPORT;
	private egress: VsockListener | undefined;
	private hosts = "";
	private stopped = false;
	private vm: WorkerKernel | undefined;
	private readonly uid: string;
	private readonly name: string;
	private readonly namespace: string;
	private readonly ip: string;
	private readonly api: w8s.ProcessContext["api"]["corev1"];

	private constructor(ctx: w8s.ProcessContext) {
		this.uid = ctx.pod.uid;
		this.name = ctx.pod.name;
		this.namespace = ctx.pod.namespace;
		this.ip = ctx.pod.ip;
		this.api = ctx.api.corev1;
		this.ready = this.boot();
		this.ready.catch(() => void this.stop());
	}

	private log(message: string): void {
		console.info(`[${this.namespace}/${this.name}] ${message}`);
	}

	private async boot(): Promise<WorkerKernel> {
		const disk = `${CONTAINER_DISK_PREFIX}${this.uid}`;
		if (!(await dataDiskInfo({ name: disk, backend: "opfs" })).complete) {
			await BASE_DISK.seed(disk, (text) => this.log(text.trimEnd()));
		}
		const started = performance.now();
		const vm = await createKernel({
			worker: true,
			distro: distroUrl(),
			disks: [{ kind: "data", template: "bundled", backend: "opfs", name: disk }],
			net: netSpec(),
			...POD_VM,
		});
		this.vm = vm;
		if (this.stopped) throw new Error("the pod stopped while its VM booted");
		await this.sh(`set -e
hostname ${q(this.name)}
rm -rf ${DIR}/c; mkdir -p ${DIR}/c ${DIR}/img ${DIR}/pod /run/netns
printf '%s\\n' ${q(this.name)} > ${DIR}/pod/hostname
printf 'nameserver 127.0.0.1\\nsearch %s.svc.cluster.local svc.cluster.local cluster.local\\noptions ndots:5\\n' ${q(this.namespace)} > ${DIR}/pod/resolv.conf
touch ${DIR}/pod/hosts ${NETNS}
unshare --net=${NETNS} true
ip link add h0 type veth
peer=$(for d in /sys/class/net/*; do n=\${d##*/}; [ "$n" != h0 ] && [ "$(cat $d/iflink)" = "$(cat /sys/class/net/h0/ifindex)" ] && echo $n; done)
nsenter --net=${NETNS} sh -c 'echo $$ > /run/netns/pid; exec sleep 1000' &
while [ ! -s /run/netns/pid ]; do sleep 0.05; done
ip link set "$peer" netns "$(cat /run/netns/pid)"
kill $!
ip addr add ${GATEWAY}/32 dev h0
ip link set h0 up
ip route add ${this.ip}/32 dev h0
nsenter --net=${NETNS} sh -c "ip link set lo up && ip link set $peer name eth0 && ip addr add ${this.ip}/32 dev eth0 && ip link set eth0 up && ip route add ${GATEWAY} dev eth0 && ip route add default via ${GATEWAY} dev eth0"`);
		this.log(`VM up in ${((performance.now() - started) / 1000).toFixed(1)}s at ${this.ip}`);
		this.egress = vsock(vm).listen(EGRESS_VPORT, (conn) => {
			void openWebSocket(EGRESS_PATH).then(
				(ws) => bridge(conn, ws),
				() => conn.reset(),
			);
		});
		await this.daemon(`exec socat TCP-LISTEN:${EGRESS_PROXY_PORT},bind=${GATEWAY},reuseaddr,fork VSOCK-CONNECT:2:${EGRESS_VPORT}`);
		await this.syncServices();
		void this.serviceLoop();
		return vm;
	}

	/** Runs a root shell script in the VM, rejecting with its output if it fails. */
	private async sh(script: string, input?: string): Promise<string> {
		const vm = this.vm;
		if (!vm) throw new Error("the pod's VM is not running");
		const r = await vm.exec("sh", ["-c", script], { user: "root", timeout: 120_000, ...(input !== undefined && { input }) });
		if (r.exitCode !== 0) throw new Error(`${String(r.stderr || r.stdout).trim()} (exit ${r.exitCode ?? `signal ${r.signal}`})`);
		return String(r.stdout);
	}

	/** Lays the image's layers out once per pod: whiteouts first, then the layer's files. */
	private extract(image: PulledImage): Promise<void> {
		let done = this.images.get(image.id);
		if (!done) {
			done = this.extractLayers(image);
			this.images.set(image.id, done);
			done.catch(() => this.images.delete(image.id));
		}
		return done;
	}

	private async extractLayers(image: PulledImage): Promise<void> {
		const vm = await this.ready;
		const dir = imageDir(image);
		if ((await this.sh(`test -e ${dir}/complete && echo yes || true`)).trim() === "yes") return;
		const started = performance.now();
		await this.sh(`rm -rf ${dir} && mkdir -p ${dir}/rootfs`);
		for (const layer of image.layers) {
			const { removed, opaque } = await scanWhiteouts(await openLayer(layer));
			const script = [
				"set -e",
				`cd ${dir}/rootfs`,
				...removed.map((p) => `rm -rf -- ${q(p)}`),
				...opaque.map((d) => `[ -d ${q(d)} ] && find ${q(d)} -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + || true`),
				"exec tar -x -p --numeric-owner --warning=no-unknown-keyword --exclude='.wh.*' -f -",
			].join("\n");
			const tar = await vm.spawn("sh", ["-c", script], { user: "root", pty: false });
			tar.stdout.cancel();
			const errors = new Response(tar.stderr).text();
			await (await openLayer(layer)).pipeTo(tar.stdin as WritableStream<Uint8Array>);
			const end = await tar.ended;
			if (end.type !== "exit" || end.code !== 0) throw new Error(`extracting layer ${layer.digest}: ${(await errors).trim()}`);
		}
		await this.sh(`touch ${dir}/complete`);
		const mib = image.layers.reduce((n, l) => n + l.size, 0) / 1048576;
		this.log(`image ${image.id.slice(7, 19)} extracted (${mib.toFixed(1)} MiB compressed) in ${((performance.now() - started) / 1000).toFixed(1)}s`);
	}

	/**
	 * Starts a container's main process: an overlay of the image as its root,
	 * the pod's hosts, resolv.conf and hostname bound in, run in the pod's
	 * network namespace and its own mount, UTS, IPC and PID namespaces.
	 */
	async start(ctx: w8s.ProcessContext, spec: ContainerSpec, onOutput: (stream: "stdout" | "stderr", text: string) => void): Promise<Running> {
		const vm = await this.ready;
		await this.extract(spec.image);
		const lower = `${imageDir(spec.image)}/rootfs`;
		const { uid, gid, home } = await this.resolveUser(lower, spec.image.config.user, ctx.container.apiContainer.securityContext);
		const env = containerEnv(spec.image.config.env, ctx, this.name, home);
		const workingDir = ctx.container.apiContainer.workingDir || spec.image.config.workingDir;
		const c = `${DIR}/c/${ctx.container.id.replace(/[^\w.-]/g, "_")}`;
		const inner = [
			`mount --rbind /dev ${c}/root/dev`,
			`mount -t proc proc ${c}/root/proc`,
			`mount -t sysfs -o ro sysfs ${c}/root/sys`,
			`hostname ${q(this.name)}`,
			`exec env -i ${Object.entries(env).map(([k, v]) => q(`${k}=${v}`)).join(" ")} unshare --root=${c}/root --wd=${q(workingDir)} -S ${uid} -G ${gid} -- ${spec.argv.map(q).join(" ")}`,
		].join(" && ");
		const script = `set -e
rm -rf ${c}; mkdir -p ${c}/upper ${c}/work ${c}/root
mount -t overlay overlay -o lowerdir=${lower},upperdir=${c}/upper,workdir=${c}/work ${c}/root
cd ${c}/root
mkdir -p dev proc sys etc tmp ./${q(workingDir)}
for f in ${POD_FILES.join(" ")}; do [ -L etc/$f ] && rm -f etc/$f; touch etc/$f; mount --bind ${DIR}/pod/$f etc/$f; done
exec nsenter --net=${NETNS} unshare --mount --uts --ipc --pid --fork --kill-child --propagation private sh -c ${q(inner)}`;
		const proc = await vm.spawn("sh", ["-c", script], { user: "root", pty: false });
		const decode = (stream: "stdout" | "stderr") => {
			const decoder = new TextDecoder();
			return new WritableStream<Uint8Array>({ write: (b) => onOutput(stream, decoder.decode(b, { stream: true })) });
		};
		void proc.stdout.pipeTo(decode("stdout")).catch(() => {});
		void proc.stderr.pipeTo(decode("stderr")).catch(() => {});
		const exited = proc.ended.then(async (end) => {
			await this.sh(`for f in ${POD_FILES.join(" ")}; do umount -l ${c}/root/etc/$f; done; umount -l ${c}/root; rm -rf ${c}`).catch(() => {});
			return end.type === "exit" ? end.code : end.type === "signal" ? 128 + end.signal : 137;
		});
		const initPid = await this.childOf(proc.pid, exited);
		return { initPid, uid, gid, env, exited };
	}

	/** The pid unshare forked as the container's PID 1, once the setup shell at `pid` has become unshare. */
	private async childOf(pid: number, exited: Promise<number>): Promise<number> {
		let gone = false;
		void exited.then(() => (gone = true));
		const script = `[ "$(cat /proc/${pid}/comm 2>/dev/null)" = unshare ] && cat /proc/${pid}/task/${pid}/children 2>/dev/null || true`;
		for (let i = 0; i < 200 && !gone; i++) {
			const child = (await this.sh(script)).trim().split(/\s+/)[0];
			if (child) return Number(child);
			await sleep(50);
		}
		return 0;
	}

	async signal(running: Running, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
		this.log(`${signal} to the container's PID 1 (pid ${running.initPid} in the VM)`);
		if (running.initPid) await this.sh(`kill -${signal.slice(3)} ${running.initPid} 2>/dev/null || true`).catch(() => {});
	}

	/** Runs `argv` inside a running container, as kubectl exec and exec probes do. */
	async exec(running: Running, argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
		const vm = await this.ready;
		const ns = ["-t", String(running.initPid), "-m", "-u", "-i", "-n", "-p", "-r", "-w", "-S", String(running.uid), "-G", String(running.gid)];
		const r = await vm.exec("nsenter", [...ns, "--", ...argv], { user: "root", env: running.env, timeout: 600_000 });
		const stderr = String(r.stderr);
		if (r.exitCode === 127 && /failed to execute/.test(stderr)) return { code: 127, stdout: "", stderr: `${argv[0]}: not found\n` };
		return { code: r.exitCode ?? 128 + (r.signal ?? 9), stdout: String(r.stdout), stderr };
	}

	/** Takes cluster connections to `port` on the pod's address into the pod's network namespace. */
	expose(ctx: w8s.ProcessContext, port: number): void {
		try {
			ctx.listenTcp(port, (_c, socket) => {
				void this.connectInbound(port).then(
					(conn) => bridge(socket, conn),
					() => socket.close(),
				);
			});
		} catch {
			// Another container of the pod already takes this port.
		}
	}

	private async connectInbound(port: number): Promise<Duplex> {
		const vm = await this.ready;
		let forwarder = this.inbound.get(port);
		if (!forwarder) {
			forwarder = this.daemon(`exec socat VSOCK-LISTEN:${INBOUND_VPORT + port},reuseaddr,fork TCP:${this.ip}:${port}`);
			this.inbound.set(port, forwarder);
		}
		await forwarder;
		for (let i = 0; ; i++) {
			try {
				return await vsock(vm).connect(INBOUND_VPORT + port);
			} catch (err) {
				if (i >= 20) throw err;
				await sleep(50);
			}
		}
	}

	private async daemon(script: string): Promise<Subprocess> {
		const vm = this.vm;
		if (!vm) throw new Error("the pod's VM is not running");
		const proc = await vm.spawn("sh", ["-c", script], { user: "root", pty: false });
		proc.stdout.cancel();
		void new Response(proc.stderr).text().then((text) => text.trim() && this.log(text.trim()));
		return proc;
	}

	private async serviceLoop(): Promise<void> {
		while (!this.stopped) {
			await sleep(SERVICE_SYNC_MS);
			if (!this.stopped) await this.syncServices().catch((err: unknown) => this.log(`service sync failed: ${String(err)}`));
		}
	}

	/** A proxy on each Service's ClusterIP and port, and a hosts file naming them. */
	private async syncServices(): Promise<void> {
		const vm = this.vm;
		if (!vm) return;
		const services = (await this.api.listServiceForAllNamespaces()).items;
		const want = new Map<string, { ip: string; port: number }>();
		const hosts = ["127.0.0.1\tlocalhost", "::1\tlocalhost", `${this.ip}\t${this.name}`];
		for (const svc of services) {
			const ip = svc.spec?.clusterIP;
			const name = svc.metadata?.name;
			const ns = svc.metadata?.namespace;
			if (!ip || ip === "None" || !name || !ns) continue;
			const fqdn = `${name}.${ns}.svc`;
			hosts.push(`${ip}\t${fqdn}.cluster.local ${fqdn} ${name}.${ns}${ns === this.namespace ? ` ${name}` : ""}`);
			for (const p of svc.spec?.ports ?? []) {
				if ((p.protocol ?? "TCP") === "TCP") want.set(`${ip}:${p.port}`, { ip, port: p.port });
			}
		}
		for (const [key, { proxy, listener }] of this.outbound) {
			if (want.has(key)) continue;
			proxy.kill("SIGKILL");
			listener.close();
			this.outbound.delete(key);
		}
		for (const [key, { ip, port }] of want) {
			if (this.outbound.has(key)) continue;
			const vport = this.nextVport++;
			const listener = vsock(vm).listen(vport, (conn) => {
				void this.connectOutbound(ip, port).then(
					(socket) => bridge(conn, socket),
					() => conn.reset(),
				);
			});
			const proxy = await this.daemon(
				`ip addr add ${ip}/32 dev lo 2>/dev/null; exec socat TCP-LISTEN:${port},bind=${ip},reuseaddr,fork VSOCK-CONNECT:2:${vport}`,
			);
			this.outbound.set(key, { proxy, listener });
		}
		const text = `${hosts.join("\n")}\n`;
		if (text !== this.hosts) {
			await this.sh(`cat > ${DIR}/pod/hosts`, text);
			this.hosts = text;
		}
	}

	/** A connection as this pod, through any of its running containers. */
	private async connectOutbound(ip: string, port: number): Promise<Duplex> {
		const ctx = [...this.users].find((c) => !c.err());
		if (!ctx) throw new Error("no running container in the pod");
		return await ctx.connectTcp(ip, port);
	}

	/** The container is done with the VM; the last one out stops it once the pod is gone or finished. */
	release(ctx: w8s.ProcessContext): void {
		this.users.delete(ctx);
		if (this.users.size === 0) void this.watchIdle();
	}

	private async watchIdle(): Promise<void> {
		while (this.users.size === 0 && !this.stopped) {
			const pod = await this.api.readNamespacedPod({ name: this.name, namespace: this.namespace }).catch(() => undefined);
			const finished = pod?.status?.phase === "Succeeded" || pod?.status?.phase === "Failed";
			if (!pod || pod.metadata?.uid !== this.uid || pod.metadata.deletionTimestamp || finished) {
				await this.stop();
				return;
			}
			await sleep(IDLE_POLL_MS);
		}
	}

	private async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		if (pods.get(this.uid) === this) pods.delete(this.uid);
		for (const { listener } of this.outbound.values()) listener.close();
		this.egress?.close();
		const vm = this.vm;
		this.vm = undefined;
		if (vm) {
			vm.stop();
			await Promise.race([vm.exited.catch(() => {}), sleep(5000)]);
		}
		await resetDataDisk({ name: `${CONTAINER_DISK_PREFIX}${this.uid}`, backend: "opfs" }).catch(() => {});
		this.log("VM stopped, disk removed");
	}

	/** The image's USER, or the container's runAsUser and runAsGroup, as numeric ids, by the image's own passwd and group. */
	private async resolveUser(
		root: string,
		user: string,
		security: { runAsUser?: number; runAsGroup?: number } | undefined,
	): Promise<{ uid: number; gid: number; home: string }> {
		// Symlinks resolve inside the container's root: a Nix image links /etc/passwd into /nix/store.
		const read = async (file: string) =>
			(await this.sh(`f=/etc/${file}; n=0
while [ -L ${q(root)}"$f" ] && [ $n -lt 16 ]; do
	t=$(readlink ${q(root)}"$f"); case "$t" in /*) f="$t" ;; *) f="$(dirname "$f")/$t" ;; esac; n=$((n + 1))
done
cat ${q(root)}"$f" 2>/dev/null || true`)).split("\n").map((l) => l.split(":"));
		const passwd = await read("passwd");
		const [name = "", group = ""] = user.split(":");
		let entry = name === "" ? passwd.find((p) => p[2] === "0") : passwd.find((p) => p[0] === name || p[2] === name);
		if (name && !entry && !/^\d+$/.test(name)) throw new Error(`unable to find user ${name}: no matching entries in passwd file`);
		let uid = Number(entry?.[2] ?? (name || 0));
		if (security?.runAsUser !== undefined) {
			uid = security.runAsUser;
			entry = passwd.find((p) => p[2] === String(uid));
		}
		let gid = Number(entry?.[3] ?? 0);
		if (group) {
			const groups = await read("group");
			const g = groups.find((x) => x[0] === group || x[2] === group);
			if (!g && !/^\d+$/.test(group)) throw new Error(`unable to find group ${group}: no matching entries in group file`);
			gid = Number(g?.[2] ?? group);
		}
		if (security?.runAsGroup !== undefined) gid = security.runAsGroup;
		return { uid, gid, home: entry?.[5] || "/" };
	}
}

/** The image's environment, then HOSTNAME and HOME, then the container's own, which win. */
function containerEnv(imageEnv: readonly string[], ctx: w8s.ProcessContext, hostname: string, home: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const kv of imageEnv) {
		const eq = kv.indexOf("=");
		if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
	}
	env.PATH ??= "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
	env.HOSTNAME = hostname;
	env.HOME ??= home;
	for (const [k, v] of ctx.env) env[k] = v;
	return env;
}

interface Duplex {
	readonly readable: ReadableStream<Uint8Array>;
	readonly writable: WritableStream<Uint8Array> | WritableStream<Uint8Array | string>;
	close(): unknown;
}

/** Copies both ways until both directions end, then closes both. */
async function bridge(a: Duplex, b: Duplex): Promise<void> {
	await Promise.allSettled([
		a.readable.pipeTo(b.writable as WritableStream<Uint8Array>),
		b.readable.pipeTo(a.writable as WritableStream<Uint8Array>),
	]);
	a.close();
	b.close();
}

/** A WebSocket to the page's origin as a byte stream. It has no half-close: either side ending closes both. */
function openWebSocket(path: string): Promise<Duplex> {
	const ws = new WebSocket(new URL(path, location.href.replace(/^http/, "ws")));
	ws.binaryType = "arraybuffer";
	return new Promise((resolve, reject) => {
		ws.onerror = () => reject(new Error(`WebSocket to ${path} failed`));
		ws.onopen = () => {
			const readable = new ReadableStream<Uint8Array>({
				start(c) {
					ws.onmessage = (e: MessageEvent<ArrayBuffer>) => c.enqueue(new Uint8Array(e.data));
					ws.onclose = () => {
						try {
							c.close();
						} catch {
							// Already cancelled.
						}
					};
				},
				cancel: () => ws.close(),
			});
			// WebSocket.send refuses views of shared memory, which a VM's bytes may be.
			const writable = new WritableStream<Uint8Array>({
				write: (chunk) => ws.send(chunk.buffer instanceof ArrayBuffer ? (chunk as Uint8Array<ArrayBuffer>) : new Uint8Array(chunk)),
				close: () => ws.close(),
				abort: () => ws.close(),
			});
			resolve({ readable, writable, close: () => ws.close() });
		};
	});
}

function vsock(vm: WorkerKernel): NonNullable<WorkerKernel["vsock"]> {
	if (!vm.vsock) throw new Error("the pod's VM has no vsock device");
	return vm.vsock;
}
