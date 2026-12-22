# 12. Install ATE with its installer once, then keep it in sync with Argo CD

- Status: Accepted; the export is replaced by a kustomize overlay in [ADR 15](0015-ate-manifests-from-upstream-kustomize.md)
- Date: 2026-11-11

## Context

Agent Substrate (ATE) has no Helm chart and no render-only mode. Its
installer, `ate-setup`, supports kind and GKE only, generates CA and key
Secrets at install time, and resolves image tags to digests. We need ATE on
EKS and want cluster state driven from Git by Argo CD
([ADR 11](0011-argocd-eks-capability.md)). Details and test results:
`docs/design/ate-on-eks.md`.

Options considered:

1. Run `ate-setup` by hand for every install and upgrade. No GitOps, no
   drift detection.
2. Re-implement the installer as kustomize overlays and Jobs in Git. Full
   GitOps, but we would maintain a copy of installer logic that changes with
   each ATE release.
3. Let the installer do what only it can, then export what it applied and
   give that to Argo CD.

## Decision

Option 3, in two parts.

**Once per cluster: `mise run ate:install <cluster>`.** Runs `ate-setup`
from a pinned ATE tag, with our EKS patches (S3 storage, no GKE host mounts,
no `PodMonitoring`), prebuilt images, gVisor only. This creates the
generated Secrets and sets up Postgres roles. AWS prerequisites (snapshot
bucket, Pod Identity) come from the `ate` Terraform unit.

**From then on: Argo CD application `ate`.** `mise run ate:export <cluster>`
writes `manifests/ate/` from the cluster. `ate-setup` uses
server-side apply with the field manager `ate-setup`, so Kubernetes records
exactly which fields it set; the export rebuilds each object from those
fields only. Secrets are never exported. Argo CD applies the result with
server-side apply.

Supporting pieces: ATE workers run on the dedicated `ate-workers` Auto Mode
node pool, which enables user namespaces
([ADR 9](0009-eks-auto-mode.md)); clusters run Kubernetes 1.37
([ADR 10](0010-eks-1-37-for-ate.md)).

## Consequences

- Argo CD shows drift on ATE's 69 objects and can restore them; image
  digests and settings are reviewable in Git.
- The manifests in Git are derived from an install, not written by hand.
  They must not be edited directly. An ATE upgrade is: bump `ATE_VERSION`,
  run `ate:install` on a dev cluster, run `ate:export`, review the Git diff,
  commit; Argo CD rolls it out.
- A new cluster still needs the one-time `ate:install`. Git alone cannot
  create it, because the Secrets are generated.
- The exported manifests contain cluster-specific values (snapshot bucket
  name, OIDC issuer). A second cluster needs its own export or an overlay.
- The Argo CD application started with manual sync. After the first sync
  changed nothing but Argo CD's tracking annotation, it moved to automated
  sync with self-heal. Pruning stays off, so a bad export cannot delete
  ATE's objects.
- If a future ATE release ships a Helm chart or a render mode, replace the
  export with it.
