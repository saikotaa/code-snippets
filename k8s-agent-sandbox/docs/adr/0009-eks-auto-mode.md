# 9. Use EKS Auto Mode for cluster compute

- Status: Accepted
- Date: 2026-11-10

## Context

The first version of the cluster stack ([ADR 4](0004-eks-clusters-as-terragrunt-stack.md))
used EKS managed node groups with fixed instance types, and installed the
core add-ons itself (VPC CNI, CoreDNS, kube-proxy, pod identity agent, EBS
CSI driver). It had no autoscaler, so node count changed only by editing the
deployment. Running Karpenter and keeping add-ons and node AMIs patched
would be our job.

EKS Auto Mode moves that work to AWS: it provisions and scales nodes
(Karpenter-based), patches and replaces them, and runs the core add-ons and
load-balancer integration as part of the service.

## Decision

EKS clusters use **EKS Auto Mode**.

- `infra/modules/eks` sets `compute_config = { enabled = true, node_pools = [...] }`
  on the community EKS module. It defines no managed node groups and no
  add-ons, and no node security group (Auto Mode nodes use the cluster's
  primary security group).
- A deployment chooses the built-in node pools with `node_pools`
  (default `["general-purpose", "system"]`). It no longer sets instance
  types or node counts.
- Anything beyond the built-in pools is a Kubernetes object, delivered by
  Argo CD ([ADR 11](0011-argocd-eks-capability.md)) from
  `manifests/eks-auto-mode/` (renamed `manifests/cluster-capacity/` on
  2026-11-11, with its Argo CD application): the default `StorageClass`
  (provisioner `ebs.csi.eks.amazonaws.com`), and any custom `NodePool` /
  `NodeClass` (instance families, Spot, taints).

This supersedes the "node types in deployments" part of ADR 4.

## Consequences

- No node groups, add-on versions, Karpenter, or node AMI updates to manage.
  Nodes scale with pod demand, including to fewer nodes when idle.
- Cost: an Auto Mode management fee per instance (about 12% of the
  on-demand EC2 price; check the EKS pricing page for sa-east-1) on top of
  EC2. The fee is based on the on-demand price even for Spot or Savings
  Plans capacity.
- Nodes are locked down: AWS-owned Bottlerocket AMI, no SSH or SSM access,
  and a maximum node lifetime of 21 days, so workloads must tolerate node
  replacement (PodDisruptionBudgets, more than one replica).
- Node sizing moves from Terraform to Kubernetes (`NodePool` objects in
  Git, applied by Argo CD). A cluster deployment has fewer inputs.
- **Risk — ATE sandbox workers.** The ATE operator guide describes
  sandbox-class workers such as microVM nodes. Auto Mode does not allow
  custom AMIs or host-level changes, so those workloads may not run on Auto
  Mode nodes. If so, options are: a self-managed or managed node group
  alongside Auto Mode in the same cluster (the EKS module supports both), or
  a separate non-Auto cluster for sandboxes. Verify before deploying ATE.
- Rancher imports an Auto Mode cluster like any other
  ([ADR 5](0005-register-clusters-via-rancher-api.md)); its agents run on
  the general-purpose pool.
