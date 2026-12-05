import type * as w8s from "@ngrok/webernetes";
import { pull, type PulledImage } from "./oci.ts";
import { PodVm, type Running } from "./pod-vm.ts";

/** Images webernetes and this app implement themselves, which never come from a registry. */
const SIMULATED = /^(webernetes\/|unkernel\/|registry\.k8s\.io\/pause(:|$))/;

/** Every other image is pulled from its registry and run in the pod's VM. */
export class OciSource implements w8s.ImageSource {
	private readonly pulled = new Map<string, PulledImage>();
	private readonly pulling = new Map<string, Promise<void>>();

	handles(imageRef: string): boolean {
		return !SIMULATED.test(imageRef);
	}

	present(imageRef: string): boolean {
		return this.pulled.has(imageRef);
	}

	pull(_ctx: unknown, imageRef: string): Promise<void> {
		let pulling = this.pulling.get(imageRef);
		if (!pulling) {
			pulling = pull(imageRef)
				.then((image) => void this.pulled.set(imageRef, image))
				.finally(() => this.pulling.delete(imageRef));
			this.pulling.set(imageRef, pulling);
		}
		return pulling;
	}

	create(imageRef: string): w8s.ImageDefinition {
		const image = this.pulled.get(imageRef);
		if (!image) throw new Error(`image ${imageRef} has not been pulled`);
		return new OciImage(image);
	}
}

/**
 * One container of a real image. webernetes makes an instance per container
 * and calls exec first for the main process, then for each kubectl exec and
 * exec probe.
 */
class OciImage implements w8s.ImageDefinition {
	private started = false;
	private pod: PodVm | undefined;
	private running: Running | undefined;
	/** Settles once the main process has started, or failed to: a kubectl exec may arrive while the image is still laid out. */
	private readonly launched = Promise.withResolvers<void>();

	constructor(private readonly image: PulledImage) {}

	async exec(ctx: w8s.ProcessContext, argv: readonly string[]): Promise<number> {
		if (this.started) return await this.execIn(ctx, argv);
		this.started = true;
		try {
			return await this.runMain(ctx);
		} finally {
			this.launched.resolve();
		}
	}

	/** Kubernetes' rule: command replaces ENTRYPOINT, and args replace CMD. */
	private argv(ctx: w8s.ProcessContext): string[] {
		const { command, args } = ctx.container;
		if (command.length) return [...command, ...args];
		return [...this.image.config.entrypoint, ...(args.length ? args : this.image.config.cmd)];
	}

	private async runMain(ctx: w8s.ProcessContext): Promise<number> {
		const write = (stream: "stdout" | "stderr", text: string) => {
			try {
				if (stream === "stdout") ctx.writeStdout(text);
				else ctx.writeStderr(text);
			} catch {
				// The process was killed; its output is closed.
			}
		};
		const argv = this.argv(ctx);
		if (!argv.length) {
			write("stderr", "no command specified\n");
			return 128;
		}
		const pod = PodVm.acquire(ctx);
		this.pod = pod;
		try {
			const ports = new Set([...ctx.container.ports.filter((p) => (p.protocol ?? "TCP") === "TCP").map((p) => p.containerPort), ...this.image.config.exposedPorts]);
			for (const port of ports) pod.expose(ctx, port);
			const running = await pod.start(ctx, { image: this.image, argv }, write);
			this.running = running;
			this.launched.resolve();
			const killed = ctx.waitUntilKilled().then(() => undefined);
			const code = await Promise.race([running.exited, killed]);
			if (code !== undefined) return code;
			await pod.signal(running, "SIGKILL");
			return await running.exited;
		} catch (err) {
			write("stderr", `failed to start container: ${err instanceof Error ? err.message : String(err)}\n`);
			return 128;
		} finally {
			pod.release(ctx);
		}
	}

	private async execIn(ctx: w8s.ProcessContext, argv: readonly string[]): Promise<number> {
		await this.launched.promise;
		if (!this.pod || !this.running) {
			ctx.writeStderr("container is not running\n");
			return 126;
		}
		const r = await this.pod.exec(this.running, argv);
		ctx.writeStdout(r.stdout);
		ctx.writeStderr(r.stderr);
		return r.code;
	}

	async signalHandler(_ctx: w8s.ProcessContext, signal: w8s.ImageSignal): Promise<void> {
		if (this.pod && this.running) await this.pod.signal(this.running, signal);
	}
}
