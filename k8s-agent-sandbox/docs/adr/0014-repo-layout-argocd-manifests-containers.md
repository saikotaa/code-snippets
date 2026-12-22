# 14. Top-level folders: argocd, manifests, containers

- Status: Accepted
- Date: 2026-11-11

## Context

[ADR 7](0007-repo-layout-and-landing-zone.md) put all Kubernetes and Argo CD
YAML under `configs/argocd/{bootstrap,apps,manifests}`. Since then the repo
gained things that fit that shape badly:

- `configs/ate/demo` held manifests outside the Argo CD tree.
- `images/` held a Dockerfile and `refs.env`. The name read as pictures, and
  `refs.env` is not shared: its ECR URLs contain one cluster's name.
- "configs" said nothing about what the folder holds.

Moving every deployment to the repo root, to allow deployment-specific
scripts, was considered and rejected for now. Scripts stay generic and take
a deployment as their argument; what differs per deployment is data.

## Decision

| Folder | Holds |
|---|---|
| `argocd/bootstrap`, `argocd/apps` | Argo CD's own objects: the root app and one `Application` per service |
| `manifests/<name>` | Kubernetes manifests, one folder per service. Applications point here. |
| `containers/<name>` | Build input for images we host |
| `clients/`, `infra/`, `scripts/`, `docs/` | Unchanged |

Per-deployment data lives in the deployment folder. The first case:
`infra/cluster/deployments/<cluster>/images.env`, written by
`mise run images:build <cluster>` and read by the install scripts.

The rest of ADR 7 (stacks, units, the landing zone owning the VPC) stands.

## Consequences

- The root `Application` on a cluster names a Git path. After this change it
  must be re-applied once: `mise run argocd:bootstrap <cluster>`.
- `manifests/ate` and `manifests/ax` are still generated from one cluster
  and hold its values (bucket, OIDC issuer, image digests). A second cluster
  needs per-cluster manifest folders or overlays, and probably per-cluster
  `argocd/apps`. Decide then; the deployment folder is the natural home.
- `mise run ax:render` now takes the cluster, because it reads that
  cluster's `images.env`.
