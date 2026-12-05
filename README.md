# linux-in-webernetes

Kubernetes in your browser ([webernetes](https://github.com/ngrok/webernetes)),
scheduling real Linux kernels in your browser
([unkernel](https://github.com/pithings/unkernel)), each running an Xfce
desktop in your browser.

Yes, it is a bad idea.

## What happens

Each desktop is a webernetes Pod whose image, `unkernel/xfce:4.20`, is
`src/xfce-image.ts`. Every pod is self-contained:

- its own Linux kernel, in its own Web Worker;
- its own ext4 disk in OPFS, named after the pod's UID and removed when the
  pod is deleted;
- no prebuilt image: on first start it boots stock Alpine and runs
  `apk add xorg-server xfce4 ...` onto its own disk, then starts Xorg on
  `/dev/fb0` and `xfce4-session`;
- it serves its own screen and input over the cluster network on port 6080
  (`GET /frame`, `GET /status`, `POST /input`).

The page never touches a pod's kernel. It reaches each desktop the way an
outside client would, through a NodePort Service and `cluster.fetch()`.
The readiness probe is `exec: pgrep xfdesktop`, which runs in the guest, and
the "kubectl exec" box on each card runs commands there too.

## Run it

```sh
npm install
npm run dev
```

Open http://localhost:5173. `?desktops=N` sets how many pods start (default
2). The first start of each pod downloads and installs Xfce, about a minute,
then the desktop takes another 30 to 60 seconds to paint.

It needs a browser with JSPI (Chrome or Edge 137+, Firefox 153+, Safari 27+)
and memory to spare: each guest gets 512 MiB, of which a running Xfce used
about 200 MiB in the spike.

## Why the dev server proxies Alpine

Browsers cannot open raw sockets, and Alpine's mirrors send no CORS headers.
Each pod rewrites its apk repositories to plain HTTP, unkernel's `routes`
option answers HTTP to `dl-cdn.alpinelinux.org` with `fetch()` against
`/apk-mirror`, and `vite.config.ts` proxies that path to the real mirror.
Hosting the page elsewhere needs the same rewrite, plus the
`Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers that
make the page cross-origin isolated.

## Layout

| Path | What it is |
| --- | --- |
| `src/xfce-image.ts` | The webernetes image: kernel, disk, install, screen server, probes |
| `src/protocol.ts` | The HTTP contract between a desktop pod and its viewer |
| `src/cluster.ts` | Cluster start, pod and Service manifests, the NodePort client |
| `src/main.ts` | The page: node columns, pod cards, the desktop viewer |
| `spike/` | The Node spike that first booted Xfce on unkernel's framebuffer |
