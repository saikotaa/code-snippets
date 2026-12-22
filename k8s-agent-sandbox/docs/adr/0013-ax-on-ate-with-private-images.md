# 13. Run AX on ATE, with our own images in private ECR

- Status: Accepted
- Date: 2026-11-11

## Context

Agent Substrate (ATE) gives us sandboxed actors but only a low-level API: no
exec, no workspace setup, no task concept. [AX](https://github.com/google/ax)
is Google's task runtime built on ATE. It adds `Task`, `Workspace` and
`Model`, and a way to run a command inside a running task. AX at commit
`56bd0fc` pins Substrate v1.0.0, the version this cluster runs
([ADR 12](0012-ate-install-model.md)).

Three things stood in the way:

1. **No published images.** AX is installed from source. The runner image
   its examples name is private.
2. **atelet could pull only public images.** atelet pulls actor images
   itself, not through the kubelet. Upstream mounts the GKE node's kubelet
   credential plugin from host paths that do not exist on EKS Auto Mode
   nodes, so our stage 1 patch removed the plugin and pulls were anonymous.
3. **AX's API is gRPC only and unauthenticated.** Callers without a gRPC
   stack, such as Cloudflare Workers and Durable Objects, cannot use it.

Options for images: publish the runner to a public registry, or keep images
private and give atelet ECR credentials.

## Decision

**Images are private.** A Terraform unit (`infra/modules/ecr`) creates
repositories under `<cluster name>/`. `mise run images:build <cluster>`
builds and pushes three images and writes their digests to
`images.env` in the cluster deployment folder, which is committed and is the only place image
references come from:

| Image | Source |
|---|---|
| `ax-server`, `ax-task-runner` | google/ax at the pinned commit |
| `ecr-credential-provider` | kubernetes/cloud-provider-aws at a pinned tag; upstream publishes no image |

**atelet authenticates to ECR with the kubelet's ECR credential plugin.**
`scripts/ate-patch-manifests.py` keeps atelet's credential plugin flags and
replaces the two GKE host mounts: an init container copies the plugin from
our image into an `emptyDir`, and the plugin config comes from a ConfigMap.
atelet passes its own environment to the plugin, so the plugin uses atelet's
EKS Pod Identity role, which now has an ECR pull policy
(`infra/modules/ate`). No registry credentials are stored in the cluster.

**AX's control plane is delivered by Argo CD** (`argocd/apps/ax.yaml`).
`mise run ax:render <cluster>` writes the manifests from AX's own deploy files and
the deployment's `images.env`. `mise run ax:bootstrap <cluster>` does what cannot be in
Git: the Postgres password Secret, and the ATE access policy for
`ax-server`. ATE's router allowlist gains `ax-server`'s SPIFFE ID through
the ATE installer flag.

**A gRPC-Web proxy sits in front of ax-server** (`ax-grpc-web`, Envoy,
ClusterIP only). It routes only `/ax.v1alpha1.AX/`.

## Consequences

- `ax-server` holds `owner` on ATE's global scope. ATE offers only `owner`
  and `viewer` there, and AX must create atespaces. Anyone who can call
  ax-server can therefore do anything in ATE.
- ax-server does not authenticate callers. `ax-grpc-web` must never get a
  public address of its own; put an authenticating layer in front (for
  example Cloudflare Tunnel with Access). This is not built: for now agents
  run on a developer machine and reach the proxy with
  `mise run ax:forward <cluster>` (`clients/ax-ts`).
- Changing ATE now needs the Argo CD `ate` application paused while the
  installer runs, because self-heal would revert it. Annotate the
  application with `argocd.argoproj.io/skip-reconcile=true`, run
  `ate:install` and `ate:export`, push, then remove the annotation.
- AX is pre-1.0 and warns of breaking changes. An upgrade means a new
  `AX_REF`, a matching Substrate version, new images, render and check.
- The `ax` CLI's built-in tunnel gives ax-server 400 ms to answer a health
  check. From a distant Region it fails; use `kubectl port-forward` and
  `--server`, as `ax:check` does.
- atelet can now pull any repository in this account and Region.
