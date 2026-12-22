# 11. Use Argo CD as an EKS Capability for GitOps

- Status: Accepted (supersedes [ADR 3](0003-fleet-for-gitops.md))
- Date: 2026-11-10

## Context

[ADR 3](0003-fleet-for-gitops.md) chose Rancher Fleet to deliver services to
clusters. Since then:

- Clusters must run Kubernetes 1.37 for ATE ([ADR 10](0010-eks-1-37-for-ate.md)),
  and Rancher 2.15 does not officially support importing 1.37. Fleet only
  reaches a cluster after Rancher imports it, so delivery would depend on an
  unsupported import.
- Clusters use EKS Auto Mode ([ADR 9](0009-eks-auto-mode.md)); we prefer
  AWS-managed components over ones we run on nodes.
- ATE ships kustomize manifests, not a Helm chart. Argo CD handles kustomize
  directly.

Options considered: (a) Argo CD as an **EKS Capability** (AWS runs Argo CD
outside the cluster's nodes); (b) self-managed Argo CD installed by Fleet;
(c) keep Fleet only.

## Decision

Each EKS cluster gets **Argo CD as an EKS Capability**, created by Terraform
in the `eks` unit (`terraform-aws-modules/eks/aws//modules/capability`,
`type = "ARGOCD"`). Argo CD is the only GitOps engine. Fleet is not used.

- Login is through IAM Identity Center
  (the capability's `idc_region` allows a cluster in another region). Identity
  Center groups map to Argo CD `ADMIN` / `EDITOR` / `VIEWER` in the cluster
  deployment (`argocd.*_group_ids`).
- The capability's IAM role gets cluster-admin on its own cluster through an
  EKS access policy association, so Argo CD can deploy there.
- `mise run argocd:bootstrap <cluster>` (once per cluster) registers the
  cluster with Argo CD as `local` and applies the root `Application`.
- Git layout: `argocd/{bootstrap,apps}` and `manifests/`. `apps/` holds one
  `Application` per service (app-of-apps); all use `destination.name: local`.
- Rancher stays for cluster inventory, access, and UI. Registration
  ([ADR 5](0005-register-clusters-via-rancher-api.md)) is optional and no
  longer on the delivery path.

## Consequences

- GitOps works as soon as the cluster is applied and bootstrapped; it does
  not depend on Rancher supporting the cluster's Kubernetes version.
- No Argo CD pods to run, patch, or size; unaffected by Auto Mode node
  replacement.
- AWS fee for the capability (hourly, plus per Application). Check the EKS
  pricing page for sa-east-1.
- Argo CD itself cannot be customized: AWS picks the version; no custom
  config-management plugins; UI login only through Identity Center.
- Argo CD is per cluster, not one hub for all clusters. Every cluster reads
  the same `argocd/apps`; per-cluster differences need overlays or
  ApplicationSets later.
- Private Git repos are read through an AWS CodeConnections connection
  (`infra/landing-zone` unit `git-connection`, same Region as the cluster).
  The capability role gets `codeconnections:UseConnection` /
  `GetConnection`; `Application` objects use the connection's URL as
  `repoURL`. No token or deploy key is stored. The connection needs a
  one-time manual handshake in the AWS console, which requires approval to
  install the AWS Connector GitHub app on the organisation. ECR read is
  also granted to the capability role.
- To verify at first apply: that EKS creates the access entry for the
  capability role before the policy association runs, and the exact form of
  the `local` cluster Secret (`server` = cluster ARN).
