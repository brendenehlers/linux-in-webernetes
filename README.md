# linux-in-webernetes

Kubernetes in the browser ([webernetes](https://github.com/ngrok/webernetes))
scheduling real Linux kernels in the browser
([unkernel](https://github.com/pithings/unkernel)), each running an Xfce
desktop.

## Run it

```sh
npm install
npm run dev
```

The first `npm run dev` runs `npm run setup`, which downloads what the app
needs into `public/`: the Alpine image (4 MiB) and a mirror of the Alpine
package indexes plus the 323 packages Xfce needs (about 234 MiB). Later runs
find them there and reach no other server. After that the dev server is the
only server the page or any pod talks to.

Open http://localhost:5173. `?desktops=N` sets how many desktop pods start
(default 1). A pod's first start installs Xfce from the local mirror, about
30 seconds, and the desktop takes another 30 to 60 seconds to paint. Needs JSPI: Chrome or Edge
137+, Firefox 153+, Safari 27+.

The terminal at the bottom runs kubectl (`k` works too) against the cluster:

```sh
kubectl get pods -A -o wide
kubectl run xfce-2 --image=unkernel/xfce:4.20
kubectl exec xfce-1 -- sh -c 'uname -a; free -m'
kubectl describe pod xfce-1
kubectl delete pod xfce-2
```

`kubectl help` lists the rest. Tab completes commands, types and pod names.

## How a desktop pod works

The image `unkernel/xfce:4.20` is `src/xfce-image.ts`. Each pod gets its own
kernel in its own Web Worker and its own ext4 disk in OPFS, which is removed
when the pod is deleted. On first start it boots stock Alpine, runs
`apk add xorg-server xfce4 ...` onto that disk, and starts Xorg on `/dev/fb0`
and `xfce4-session`. It serves its screen and input over the pod network on
port 6080 (`GET /frame`, `GET /status`, `POST /input`), and the page talks to
it only through `cluster.fetch()`. The readiness probe and `kubectl exec` run
in the guest.

A pod's apk asks `http://dl-cdn.alpinelinux.org`, and unkernel's `routes`
answers those requests from `/apk-mirror` on the page's own server. Any other
connection a guest opens goes to a Wisp path the server does not serve, so it
fails instead of leaving. The kernel itself is `unkernel.wasm` from the npm
package, served from `node_modules`. Hosting elsewhere means serving `public/`
and the build with the `Cross-Origin-Opener-Policy` and
`Cross-Origin-Embedder-Policy` headers.

## Layout

| Path | What it is |
| --- | --- |
| `src/xfce-image.ts` | The image: kernel, disk, install, screen server, exec |
| `src/protocol.ts` | The HTTP contract between a desktop pod and its viewer |
| `src/cluster.ts` | Cluster start, pod manifests, the desktop client |
| `src/kubectl.ts` | The kubectl subset the terminal runs |
| `src/terminal.ts` | The xterm.js shell: line editing, history, completion |
| `src/main.ts` | Node columns, pod cards, the desktop viewer |
| `src/packages.ts` | The packages a desktop pod installs, shared with setup |
| `scripts/setup.mjs` | Fills `public/` with the Alpine image and package mirror |
| `spike/` | The Node spike that first booted Xfce on unkernel's framebuffer |
