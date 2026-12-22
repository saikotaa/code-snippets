# 10. Run EKS clusters on Kubernetes 1.37 for ATE

- Status: Accepted
- Date: 2026-11-10

## Context

The clusters exist to run Agent Substrate (ATE). ATE's components
authenticate to each other, and to its bundled Postgres, with Kubernetes pod
certificates. That needs three Kubernetes features:
`PodCertificateRequest`, `ClusterTrustBundle`, and
`ClusterTrustBundleProjection`. They are off by default through Kubernetes
1.36 and GA / on by default from 1.37. EKS does not let customers turn
control-plane feature gates on, so ATE cannot run on EKS 1.36 or earlier.
(Details: `docs/design/ate-on-eks.md`.)

The cluster deployment was on 1.36 because Rancher 2.15's chart requires
Kubernetes below 1.37 for the cluster Rancher itself runs on, and its support
for *importing* a 1.37 cluster is not confirmed.

## Decision

- Downstream EKS clusters run **Kubernetes 1.37**
  (`kubernetes_version = "1.37"` in the cluster deployment).
- The Rancher server's own k3s stays on 1.36 with Rancher 2.15.3
  ([ADR 2](0002-rancher-control-plane-with-terragrunt.md)).
- Running ATE takes priority over Rancher's support matrix.

## Consequences

- ATE's pod-certificate features are available without feature-gate changes.
- Rancher 2.15 may show the 1.37 cluster as unsupported, or the import may
  fail. Check at the first `mise run register-cluster`. Because registration
  is separate from cluster creation ([ADR 5](0005-register-clusters-via-rancher-api.md)),
  a failed import does not block the cluster or ATE. Delivery uses Argo CD
  ([ADR 11](0011-argocd-eks-capability.md)), which does not depend on Rancher.
- When a Rancher release supports 1.37, upgrade the control plane
  (`rancher_version`, `k3s_version`) and re-run registration.
- EKS minor versions cannot be downgraded. Going back to 1.36 means
  recreating the cluster.
