// Puts everything the app needs at runtime under public/, so the dev server
// is the only server a page or pod ever talks to: the Alpine image, and the
// Alpine package indexes plus every package `apk add` of the desktop needs.
// It reaches out to the internet only for what is missing.
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createKernel, directBackend, fetchDistro } from "unkernel";
import { DESKTOP_PACKAGES } from "../src/packages.ts";

const PUBLIC = "public";
const DISTRO = `${PUBLIC}/distros/alpine.erofs`;
const MIRROR = `${PUBLIC}/apk-mirror`;
const UPSTREAM = "https://dl-cdn.alpinelinux.org";
const MANIFEST = `${MIRROR}/manifest.json`;
const log = (m) => console.log(`[setup] ${m}`);

if (!existsSync(DISTRO)) {
	mkdirSync(`${PUBLIC}/distros`, { recursive: true });
	copyFileSync(await fetchDistro("alpine"), DISTRO);
}
log(`alpine image: ${DISTRO} (${(statSync(DISTRO).size / 1048576).toFixed(1)} MiB)`);

const want = DESKTOP_PACKAGES.join(" ");
const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, "utf8")) : undefined;
if (manifest?.packages === want && manifest.files.every((f) => existsSync(`${MIRROR}${f}`))) {
	log(`apk mirror: ${manifest.files.length} files already in ${MIRROR}`);
	process.exit(0);
}

log("booting Alpine to resolve the desktop's packages");
const vm = await createKernel({ distro: DISTRO, net: directBackend(), memoryMiB: 1024 });
const sh = async (cmd) => {
	const r = await vm.exec("sh", ["-c", cmd], { user: "root", timeout: 600_000 });
	if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr || r.stdout}`);
	return String(r.stdout);
};
await sh("grep -q '/community$' /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories");
const repos = (await sh("cat /etc/apk/repositories"))
	.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
	.map((url) => new URL(url).pathname.replace(/\/$/, ""));
await sh("apk update -q");
const plan = await sh(`apk add --simulate --no-progress ${want}`);
await vm.exec("poweroff", [], { user: "root" }).catch(() => {});
vm.stop();

const needed = [...plan.matchAll(/\((?:\s*\d+)\/\d+\) (?:Installing|Upgrading|Replacing) (\S+) \((?:[^)]* -> )?([^)\s]+)\)/g)]
	.map(([, name, version]) => `${name}-${version}.apk`);
if (!needed.length) throw new Error(`apk planned nothing:\n${plan}`);
log(`${needed.length} packages to mirror`);

const files = [];
const owner = new Map();
for (const repo of repos) {
	const index = `${repo}/aarch64/APKINDEX.tar.gz`;
	const bytes = new Uint8Array(await (await fetch(`${UPSTREAM}${index}`)).arrayBuffer());
	mkdirSync(`${MIRROR}${repo}/aarch64`, { recursive: true });
	writeFileSync(`${MIRROR}${index}`, bytes);
	files.push(index);
	for (const file of indexedFiles(bytes)) owner.set(file, repo);
}

let bytesTotal = 0;
for (const file of needed) {
	const repo = owner.get(file);
	if (!repo) throw new Error(`${file} is not in the fetched indexes (the mirror moved on; run setup again)`);
	const path = `${repo}/aarch64/${file}`;
	if (!existsSync(`${MIRROR}${path}`)) {
		const res = await fetch(`${UPSTREAM}${path}`);
		if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
		writeFileSync(`${MIRROR}${path}`, new Uint8Array(await res.arrayBuffer()));
	}
	bytesTotal += statSync(`${MIRROR}${path}`).size;
	files.push(path);
}
writeFileSync(MANIFEST, JSON.stringify({ packages: want, files }, null, "\t"));
log(`apk mirror: ${needed.length} packages, ${(bytesTotal / 1048576).toFixed(1)} MiB in ${MIRROR}`);
process.exit(0);

/** The `name-version.apk` files an APKINDEX lists (its tar is gzip members: signature, then index). */
function indexedFiles(gz) {
	const tar = gunzipSync(gz);
	const out = [];
	for (let off = 0; off + 512 <= tar.length;) {
		const name = new TextDecoder().decode(tar.subarray(off, off + 100)).replace(/\0.*$/s, "");
		const size = parseInt(new TextDecoder().decode(tar.subarray(off + 124, off + 136)).replace(/\0.*$/s, "").trim() || "0", 8);
		if (!name) { off += 512; continue; }
		if (name === "APKINDEX") {
			const text = new TextDecoder().decode(tar.subarray(off + 512, off + 512 + size));
			for (const block of text.split("\n\n")) {
				const p = block.match(/^P:(.+)$/m)?.[1];
				const v = block.match(/^V:(.+)$/m)?.[1];
				if (p && v) out.push(`${p}-${v}.apk`);
			}
		}
		off += 512 + Math.ceil(size / 512) * 512;
	}
	return out;
}
