import type * as w8s from "@ngrok/webernetes";
import { createKernel, fetchRoutes, type Pty } from "unkernel";
import { apiServer } from "./apiserver.ts";
import { httpHostBackend } from "./http-server.ts";
import { APK_MIRROR_PATH } from "./protocol.ts";

/** Where kubectl finds the API server: answered in the page by apiserver.ts. */
const API_HOST = "kubernetes";
const API_ADDRESS = "10.96.0.1";
/** Written by root at boot; each shell copies it to its user's ~/.kube/config, which kubectl config can then change. */
const KUBECONFIG = "/etc/kubernetes/admin.conf";
const RCFILE = "/etc/kubectl.bashrc";
/** The repo's examples (manifests, and scripts that run them), copied to /examples in the VM at boot. */
const EXAMPLES = import.meta.glob<string>(["../examples/*.yaml", "../examples/*.sh"], { query: "?raw", import: "default", eager: true });

const SETUP = `set -e
sed -i 's#https://#http://#' /etc/apk/repositories
grep -q '/community$' /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories
if ! command -v kubectl >/dev/null || ! command -v envsubst >/dev/null; then
	echo "installing kubectl onto this machine's disk"
	apk add --no-progress kubectl bash bash-completion gettext-envsubst
	sync
fi
rm -rf /root/.kube/cache /home/*/.kube/cache
mkdir -p /etc/kubernetes
cat > ${KUBECONFIG} <<'EOF'
apiVersion: v1
kind: Config
clusters:
- name: webernetes
  cluster:
    server: http://${API_HOST}
contexts:
- name: webernetes
  context:
    cluster: webernetes
    user: admin
    namespace: default
current-context: webernetes
users:
- name: admin
  user: {}
EOF
chmod 644 ${KUBECONFIG}
cat > ${RCFILE} <<'EOF'
mkdir -p ~/.kube && cp ${KUBECONFIG} ~/.kube/config
. /usr/share/bash-completion/bash_completion 2>/dev/null
. <(kubectl completion bash)
alias k=kubectl
complete -o default -F __start_kubectl k
PS1='\\[\\e[36m\\]\\$\\[\\e[0m\\] '
EOF
`;

export type KubectlVm = Awaited<ReturnType<typeof createKernel>>;

/**
 * A Linux machine beside the cluster, not in it, with Alpine's kubectl on
 * an IndexedDB disk that outlives the page. It runs on the page's thread rather
 * than in a worker because its network backend is a JavaScript object (the
 * API server) and a worker kernel takes only serializable network specs.
 */
export async function startKubectlVm(cluster: w8s.Cluster, log: (text: string) => void): Promise<KubectlVm> {
	const origin = globalThis.location.origin;
	log("booting a Linux VM for kubectl\r\n");
	const vm = await createKernel({
		distro: `${origin}/distros/alpine.erofs`,
		disks: [{ kind: "data", template: "bundled", backend: "idb", name: "w8s-kubectl" }],
		net: fetchRoutes(httpHostBackend([API_HOST], API_ADDRESS, apiServer(cluster)), {
			"dl-cdn.alpinelinux.org": `${origin}${APK_MIRROR_PATH}`,
		}),
		memoryMiB: 384,
		cpus: 1,
	});
	const setup = await vm.spawn("sh", ["-c", `${SETUP} 2>&1`], { user: "root", pty: false });
	setup.stderr.cancel();
	const decoder = new TextDecoder();
	await setup.stdout.pipeTo(new WritableStream<Uint8Array>({
		write: (bytes) => log(decoder.decode(bytes, { stream: true }).replace(/\r?\n/g, "\r\n")),
	}));
	const end = await setup.ended;
	if (end.type !== "exit" || end.code !== 0) throw new Error(`kubectl setup failed: ${JSON.stringify(end)}`);
	await vm.exec("sh", ["-c", "rm -rf /examples && mkdir -p /examples"], { user: "root" });
	for (const [path, text] of Object.entries(EXAMPLES)) {
		const file = `/examples/${path.split("/").pop()}`;
		// A Windows checkout may have CRLF line endings, which bash cannot run.
		const input = text.replace(/\r\n/g, "\n");
		await vm.exec("sh", ["-c", `cat > ${file}${file.endsWith(".sh") ? ` && chmod +x ${file}` : ""}`], { user: "root", input });
	}
	return vm;
}

export function spawnShell(vm: KubectlVm, cols: number, rows: number): Promise<Pty> {
	return vm.spawn("bash", ["--rcfile", RCFILE, "-i"], { cols, rows });
}
