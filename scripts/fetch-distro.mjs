import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { fetchDistro } from "unkernel";

const out = "public/distros/alpine.erofs";
const src = await fetchDistro("alpine");
mkdirSync("public/distros", { recursive: true });
if (!existsSync(out) || statSync(out).size !== statSync(src).size) copyFileSync(src, out);
console.log(`alpine image: ${out} (${(statSync(out).size / 1048576).toFixed(1)} MiB)`);
