# linux-in-webernetes

Kubernetes in the browser ([webernetes](https://github.com/ngrok/webernetes))
running real container images. `nginx`, `alpine/curl` or any other image with
a `linux/arm64` build is pulled from its registry and run as Linux containers
in a VM per pod ([unkernel](https://github.com/pithings/unkernel)), all in one
browser tab, with kubectl in a terminal underneath.

## Run it

```sh
git submodule update --init
npm install
npm run dev
```

webernetes is vendored as a git submodule in `vendor/webernetes`, on the
branch `linux-in-webernetes` of the fork
[brendenehlers/webernetes](https://github.com/brendenehlers/webernetes), and built from source with the app: Vite and
TypeScript resolve `@ngrok/webernetes` to its `src/index.ts`.

Open http://localhost:5173. The page is a wall of nodes, with a chip on each
for every pod scheduled there; pods waiting for a node sit in an
"unscheduled" panel. The pulse icon in the header opens the recent cluster
events, with repeats counted; a dot on it marks events you haven't opened.
Needs JSPI: Chrome or Edge 137+, Firefox 153+, Safari 27+.

The terminal at the bottom (its bar or ctrl + ` folds it away) is bash in a separate
Linux VM with Alpine's kubectl (`k` works too, with completion), pointed at the
cluster:

```sh
kubectl create deployment web --image=nginx:alpine --port=80 --replicas=2
kubectl expose deployment web --port=80
kubectl rollout status deployment web
kubectl run curl --image=alpine/curl --restart=Never -- curl -s http://web
kubectl logs curl
kubectl exec deploy/web -- ps
kubectl get pods -o wide -w
```

The repo's `examples/` are in the VM at `/examples`.
`examples/ngrok-homepage.yaml` serves a homepage from nginx and puts it on a
public URL with an ngrok agent in another pod. With your authtoken in
`NGROK_ACCESS_TOKEN`:

```sh
envsubst '$NGROK_ACCESS_TOKEN' < /examples/ngrok-homepage.yaml | kubectl apply -f -
kubectl logs deploy/ngrok | grep -o 'url=.*'
```

webernetes has no Secrets, so the token sits in the ngrok pod's spec, where
`kubectl get pod -o yaml` shows it. The agent's Traffic Policy answers
`/ipmeta` at ngrok's edge with what ngrok knows about the visitor's IP (its
network, blocklist categories and location) as a page, and `/ipmeta.json`
as JSON; every other path reaches nginx.

## Xfce desktops

`?desktops` (http://localhost:5173/?desktops) turns on a second kind of pod:
a full Xfce desktop on its own Linux kernel, from the image `unkernel/xfce:4.20`,
which is not there without the flag. The page creates the Deployment `xfce`
with one replica (`?desktops=N` starts N), and a `−` and `+` stepper in the
header scales it. Each node panel shows a live thumbnail of every desktop
scheduled on it. Until a desktop paints, its tile shows which step it is on
(hover for detail). Click a tile to view that desktop full size and control
it: click its screen to give it the keyboard, and `←` or Esc goes back. A
tile's `×`, shown on hover, asks for a second click, then deletes the pod, and
the Deployment replaces it with a fresh desktop.

The first desktop in a browser builds a disk image with Xfce installed, about
65 seconds; every later pod starts its session in about 6 to 14 seconds (more
when several start at once). The desktop takes another minute or two to paint:
all of Xfce's startup runs on the guest's one emulated CPU.

```sh
kubectl scale deployment xfce --replicas=3
kubectl exec deploy/xfce -- sh -c 'uname -a; free -m'
kubectl logs deploy/xfce
kubectl run lone-desktop --image=unkernel/xfce:4.20
```

## How kubectl reaches the cluster

webernetes has no HTTP API server, so `src/apiserver.ts` serves one: the
Kubernetes REST paths for pods, services, nodes, namespaces, events,
deployments, replicasets and endpointslices, mapped onto the webernetes
client. It serves discovery, tables for `kubectl get`, watches, a minimal
OpenAPI for apply's field validation, protobuf request bodies
(`src/protobuf.ts`, with the upstream schemas in `src/proto/`),
`kubectl exec` over WebSocket, and `kubectl logs` (with `-f` and `--tail`)
from the output webernetes keeps on each container (`src/container-logs.ts`).
Logs show stdout then stderr, since webernetes keeps them apart, and
`--previous` finds nothing after a restart because webernetes keeps one dead
container per pod. Not there: `port-forward`, interactive `exec -it`,
server-side apply and other resource types.

The kubectl VM runs on the page's thread, not in a worker, because its
network is a JavaScript object: `src/http-server.ts` answers its TCP
connections to `kubernetes` with HTTP/1.1 and WebSocket. Its disk is in
IndexedDB, so kubectl is installed once.

## How a container pod works

webernetes asks an image source before its own images (`src/oci-image.ts`),
and every image but webernetes' system images, `unkernel/*` and the pause
image is a real one. Pulling resolves the reference as Docker does (`nginx`
is `docker.io/library/nginx:latest`), takes the `linux/arm64` manifest (the
guest is aarch64, so an image without one fails to pull), and downloads the
config and layers into Cache Storage by digest (`src/oci.ts`), so each blob
is fetched once per browser. Registries send no CORS headers, so the
page reaches them through `/registry/<host>/...`, which `vite.config.ts`
forwards to an allowlist of registries, following blob redirects.

Each such pod gets one VM, shared by its containers (`src/pod-vm.ts`). Its
disk starts as a copy of a small image, Alpine with socat, util-linux and
GNU tar, built once per browser (`src/disk-image.ts`). The page decompresses
each layer and pipes it into `tar` in the guest, applying the layer's
whiteouts first, so an image is laid out once per pod (about 2 seconds for
`nginx:alpine`, 5 for the Debian-based `nginx`). A container's root is an
overlay of that tree, so a restart starts from a clean copy. It runs through
`unshare --root` in its own mount, UTS, IPC and PID namespaces, so it is
PID 1, as the image's `USER` (or `runAsUser`), with the image's environment
under the container's. `command` and `args` replace `ENTRYPOINT` and `CMD`
as in Kubernetes. Stop sends the signal to the container's PID 1, so a
process that handles SIGTERM shuts down cleanly. `kubectl exec` and exec
probes enter the container's namespaces with `nsenter`.

The pod's network is a network namespace in the guest with two links, so the
pod owns every port on its address and its containers share `localhost`:

- `eth0` has the pod's IP, on a veth pair to the VM's own namespace.
  - Inbound, the pod listens on the cluster network on each declared
    `containerPort` and each port the image exposes. A connection crosses
    to the guest over vsock, and socat in the VM's namespace connects it to
    the pod's IP.
  - To Services, the Service range (`10.96.0.0/12`) routes over the veth.
    Each Service's ClusterIP sits on the VM's loopback with a socat listener
    per port, which crosses back over vsock to the cluster network. The
    pod's `/etc/hosts` names every Service (`web`,
    `web.default.svc.cluster.local`), refreshed every 5 seconds.
- `eth1` is the VM's own NIC, moved into the pod, with the default route.
  Its other end is unkernel's network stack in the page, which hands each
  TCP connection and UDP flow to a Wisp server (`wisp-server.ts`, on the dev
  server at `/wisp/`), which dials the real host. So containers reach the
  internet as they would anywhere, with no proxy settings: `curl
  https://example.com`, `apk add`, an ngrok agent.

So pods reach each other through Services and their names, not pod IPs. The
VM stops, and its disk is removed, once the pod is deleted or has finished.

The pod's nameserver is unkernel's resolver (`10.0.2.3`). It answers every
name with a placeholder address (in `198.18.0.0/15`), and the Wisp server
resolves the real name when the container connects, so a name that does not
exist fails at connect, as a reset, not at lookup. For the same reason the
pod's `resolv.conf` has no search domains, which would always match first:
cluster names come from `/etc/hosts` instead. The Wisp server dials only
public addresses, so a pod cannot reach this machine or its network, and
only the page's own origin can connect to it.

unkernel's network is `10.0.2.0/24`, so the cluster's pods take their
addresses from `10.244.0.0/16` (one `/24` per node, through webernetes'
`podSubnet` option), clear of it.

## How a desktop pod works

With `?desktops`, the image `unkernel/xfce:4.20` is `src/xfce-image.ts`. Each pod gets its own
kernel in its own Web Worker and its own ext4 disk in OPFS, which is removed
when the pod is deleted. A new pod's disk is a copy of the Xfce disk image
(`src/disk-image.ts`); a restarted container keeps its disk. The guest starts
Xorg on `/dev/fb0` and `xfce4-session`.

The image is built once per browser: a VM of its own boots stock Alpine, runs
`apk add xorg-server xfce4 ...` onto an empty OPFS disk, and stops. Its
non-zero blocks are streamed into a gzipped kwsparse file (about 250 MiB, 630
uncompressed) in the OPFS root, named after a hash of the setup script, so
changing the packages builds a new image and deletes the old one. Pods that
start during the build wait for it and show its output in their logs.

A new pod's disk is not handed to unkernel as a template, which it would
inflate whole in memory. The page streams the image through
`DecompressionStream` straight into the disk's extent files, one 8 MiB extent
at a time, and writes a finished header last; unkernel then opens a complete
disk. Three desktops starting at once grew the page's memory by about 80 MiB
before their VMs booted, where passing the image as a template grew it by
about 3 GiB. This writes unkernel's OPFS disk layout directly (the comment in
`src/disk-image.ts` describes it), so an unkernel upgrade that changes the
layout fails there.

A pod serves its screen and input over the pod network on port 6080
(`GET /frame` as a JPEG, `GET /status`, `POST /input`), so anything in the
cluster can view it. The page asks for status that way, but once Xfce is up
it skips the network for pixels and input: the pod registers its VM's display
and input devices by pod UID (`src/screens.ts`), and the viewer copies raw
pixels onto a canvas whenever they change and calls the input devices
directly. That bypasses webernetes, whose pod network carries only whole text
bodies, and drops JPEG encoding, base64 and polling. The open viewer redraws on
every animation frame (68 a second with the pointer moving, about 50 ms from
input to new pixels); the wall's tiles redraw four times a second. The readiness probe
and `kubectl exec` run in the guest.

## Hosting

Alpine's mirrors send no CORS headers, so the VMs fetch packages through
`/apk-mirror`, which `vite.config.ts` proxies to `dl-cdn.alpinelinux.org`.
Hosting elsewhere needs that rewrite, the `/registry/` one and the Wisp
server at `/wisp/`, plus the
`Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers.

## Layout

| Path | What it is |
| --- | --- |
| `src/xfce-image.ts` | The image: kernel, disk, screen server, exec |
| `src/disk-image.ts` | Building and keeping a VM disk image from a setup script, and copying it to a pod's disk |
| `src/oci.ts` | Pulling images from registries: references, tokens, manifests, cached blobs, layer whiteouts |
| `src/oci-image.ts` | The image source for real images, and the container they run as |
| `wisp-server.ts` | The Wisp server the VMs reach the internet through |
| `examples/` | Manifests, copied into the kubectl VM at `/examples` |
| `src/pod-vm.ts` | A pod's VM: its network namespace, Service proxies, image layout, containers and exec |
| `src/protocol.ts` | The HTTP contract between a desktop pod and the cluster |
| `src/screens.ts` | The page's direct line to each running desktop's pixels and input |
| `src/cluster.ts` | Cluster start, and with `?desktops` the desktop Deployment, its scaling and the desktop client |
| `src/apiserver.ts` | The Kubernetes REST API over the webernetes client |
| `src/container-logs.ts` | Reading a container's output out of webernetes |
| `src/protobuf.ts`, `src/proto/` | Decoding kubectl's protobuf request bodies |
| `src/http-server.ts` | HTTP/1.1 and WebSocket on the kubectl VM's TCP connections |
| `src/kubectl-vm.ts` | The Linux VM with kubectl, its install and kubeconfig |
| `src/terminal.ts` | xterm.js on a bash pty in that VM |
| `src/main.ts` | The node wall, the events panel, the terminal drawer, and with `?desktops` the desktop tiles and focus view |
| `src/style.css` | The page's palette and layout |
| `vendor/webernetes/` | webernetes, vendored as a git submodule |
| `spike/` | The Node spike that first booted Xfce on unkernel's framebuffer |
