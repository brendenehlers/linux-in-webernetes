import { existsSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { PNG } from "pngjs";
import { BTN_LEFT, createKernel, directBackend, domCodeToLinux, fetchDistro, openDisk } from "unkernel";

const W = 1280, H = 800;
const MEM = Number(process.env.MEM ?? 1024);
const SETTLE_S = Number(process.env.SETTLE ?? 90);
const t0 = performance.now();
const el = () => ((performance.now() - t0) / 1000).toFixed(1) + "s";
const log = (m) => { const line = `[${el()}] ${m}`; console.log(line); appendFileSync("spike.log", line + "\n"); };
mkdirSync("frames", { recursive: true });

if (!existsSync("data.img")) {
	log("creating data.img through the CLI");
	execFileSync("npx", ["unkernel", "--data", "data.img", "--distro", "none", "--no-net", "--timeout", "30", "--input", "{3}poweroff\\n"], { stdio: "inherit", shell: true });
}

const vm = await createKernel({
	distro: await fetchDistro("alpine"),
	net: directBackend(),
	disks: [await openDisk("data.img")],
	display: { width: W, height: H },
	onDisplay: (mode) => log(`display: ${JSON.stringify(mode)}`),
	memoryMiB: MEM,
});
vm.onOutput((b) => appendFileSync("console.log", b));
log(`booted (memoryMiB=${MEM})`);

const root = async (cmd) => {
	const s = performance.now();
	const r = await vm.exec("sh", ["-c", cmd], { user: "root", timeout: 900_000 });
	log(`$ ${cmd.slice(0, 100)} -> exit ${r.exitCode} in ${((performance.now() - s) / 1000).toFixed(1)}s`);
	log(`stdout: ${r.stdout.slice(-1500).trim()}${r.exitCode ? `\nstderr: ${r.stderr.slice(-1500)}` : ""}`);
	return r;
};

await root("cat /etc/alpine-release; free -m; df -h / /data");
await root("grep -q '^[^#].*/community' /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories; cat /etc/apk/repositories");
const pkgs = "xorg-server xf86-video-fbdev xf86-input-evdev xfce4 xfce4-terminal font-dejavu dbus dbus-x11 adwaita-icon-theme";
const installed = await root(`apk info -e xfce4-session xorg-server >/dev/null 2>&1 && echo already`);
if (!installed.stdout.includes("already")) await root(`apk add --no-progress ${pkgs}`);
await root("du -sh /data 2>/dev/null; free -m");

const x = await vm.spawn("sh", ["-c", "Xorg :0 -nolisten tcp -noreset > /tmp/x.log 2>&1"], { user: "root", pty: false });
x.stdout.cancel(); x.stderr.cancel();
for (let i = 0; i < 60; i++) {
	if ((await vm.exec("sh", ["-c", "test -e /tmp/.X11-unix/X0"], { user: "root" })).exitCode === 0) break;
	await new Promise((r) => setTimeout(r, 1000));
}
await root("tail -5 /tmp/x.log");

const session = await vm.spawn("sh", ["-c", "DISPLAY=:0 dbus-run-session startxfce4 > /tmp/xfce.log 2>&1"], { pty: false });
session.stdout.cancel(); session.stderr.cancel();
log("xfce session started");

const save = (name) => {
	const f = vm.frame();
	if (!f) return log(`${name}: no frame`);
	const png = new PNG({ width: f.width, height: f.height });
	png.data = Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength);
	writeFileSync(`frames/${name}.png`, PNG.sync.write(png));
	log(`saved frames/${name}.png (${f.width}x${f.height})`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 300; i++) {
	if ((await vm.exec("sh", ["-c", "pgrep xfdesktop && pgrep xfce4-panel && pgrep xfwm4"], { user: "root" })).exitCode === 0) break;
	await sleep(1000);
}
log("xfdesktop, panel and xfwm4 all running");
await sleep(15_000);
save("desktop");
log(`tablet open: ${vm.evdev.tabletOpen}, keyboard open: ${vm.evdev.keyboardOpen}`);
const click = async (px, py) => {
	vm.evdev.moveTo((px + 0.5) / W, (py + 0.5) / H);
	await sleep(300);
	vm.evdev.tabletButton(BTN_LEFT, true);
	await sleep(120);
	vm.evdev.tabletButton(BTN_LEFT, false);
};
const tap = (code) => { vm.evdev.key(code, true); vm.evdev.key(code, false); };
await click(55, 12);
await sleep(6000);
save("menu");
tap(domCodeToLinux("Escape"));
await sleep(2000);
await click(567, 775);
await sleep(25_000);
const codeFor = (ch) => ch === " " ? "Space" : ch === "-" ? "Minus" : ch === ";" ? "Semicolon" : `Key${ch.toUpperCase()}`;
for (const ch of "uname -a; free -m") { tap(domCodeToLinux(codeFor(ch))); await sleep(40); }
tap(domCodeToLinux("Enter"));
await sleep(5000);
save("terminal");
log(`host rss: ${(process.memoryUsage().rss / 1048576).toFixed(0)} MiB, arrayBuffers: ${(process.memoryUsage().arrayBuffers / 1048576).toFixed(0)} MiB`);
await root("ps -o pid,user,rss,args | sort -k3 -n -r | head -12; free -m");
log(`stats: ${JSON.stringify(vm.stats()).slice(0, 1500)}`);
await vm.exec("sync", [], { user: "root" });
await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
await Promise.race([vm.exited, new Promise((r) => setTimeout(r, 15000))]);
log("done");
process.exit(0);
