# 5. Register clusters with Rancher through the Rancher API, not Terraform

- Status: Superseded by [ADR 17](0017-remove-rancher.md)
- Date: 2026-11-10

## Context

EKS clusters ([ADR 4](0004-eks-clusters-as-terragrunt-stack.md)) must be
imported into Rancher so Fleet ([ADR 3](0003-fleet-for-gitops.md)) can
deliver workloads.

The `k8s-rancher` reference does this in Terraform: its `2_clusters` root
uses the `rancher2` provider (`modules/rancher-cluster-create/aws-eks`), so
Rancher creates the EKS clusters. That couples the two: cluster plans need
Rancher credentials, fail when Rancher is down, and destroy/recreate can
cascade across both.

## Decision

Cluster creation and Rancher registration are independent steps. We
deliberately diverge from the reference here.

- The `infra/cluster` Terragrunt stack only creates AWS/EKS resources. No `rancher2`
  provider.
- Registration is a separate step that calls the Rancher API:
  1. Look up the cluster in Rancher by name; create an imported cluster if
     missing.
  2. Get its cluster registration token / manifest.
  3. Apply the manifest to the EKS cluster (kubeconfig from AWS).
  4. Set the labels Fleet targets on (`environment`, `cluster_id`, ...).

## Consequences

- Clusters can be created, changed, or destroyed without Rancher being
  reachable, and Rancher can be rebuilt without touching cluster state.
- Registration state is not in Terraform state; the registration step must
  be idempotent.
- Deregistration on cluster teardown is also an explicit API step and must
  not be forgotten.
- We own a small registration tool/script (run via a `mise` task) and its
  Rancher API token handling.
