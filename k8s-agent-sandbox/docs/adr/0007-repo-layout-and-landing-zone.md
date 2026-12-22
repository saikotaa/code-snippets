# 7. Repo layout and a shared landing zone VPC

- Status: Accepted; the `configs/` part is replaced by [ADR 14](0014-repo-layout-argocd-manifests-containers.md)
- Date: 2026-11-10

## Context

The Rancher control plane and every EKS cluster need networking. If each
stack creates its own VPC, we get many VPCs to peer and route between, and
the network lifecycle is tied to whatever runs in it.

## Decision

The repo has this layout:

```
infra/
  root.hcl                     # shared Terragrunt config (backend, version pins, hooks)
  modules/                     # reusable Terraform modules (vpc, subnets, eks, rancher-node)
  landing-zone/                # VPC creation
    units/vpc/
    deployments/<env>/
  cluster/                     # EKS Terragrunt stack (ADR 4)
    units/subnets/
    units/eks/
    deployments/<cluster>/
  rancher/control-plane/       # Rancher Terragrunt stack (ADR 2)
    units/subnets/
    units/rancher-node/
    deployments/<env>/
configs/
  argocd/                      # Argo CD GitOps config (ADR 11)
    bootstrap/
    apps/
    manifests/
```

- `infra/landing-zone` creates the VPC (and shared pieces such as internet
  and NAT gateways). It is the only stack that creates a VPC. The account and "own VPC"
  rule are in [ADR 8](0008-target-aws-account-and-own-vpc.md).
- `infra/cluster` and `infra/rancher/control-plane` take an existing VPC as
  input. Each has a `subnets` unit that creates its own subnets in that VPC,
  and a second unit that consumes those subnets.
- Each stack's deployments use a `terragrunt.stack.hcl` that takes
  `account_id` and `region` as inputs ([ADR 8](0008-target-aws-account-and-own-vpc.md))
  and lists its units directly (no separate `stacks/` layer, since each folder has one stack).
- The VPC ID reaches the other stacks as a deployment value (from the
  landing zone's outputs), not a cross-stack Terragrunt `dependency`, so the
  stacks keep separate lifecycles.
- `infra/` is Terraform/Terragrunt only; `configs/` is Kubernetes/Argo CD
  YAML only.

## Consequences

- One VPC per environment/region; Rancher and clusters can reach each other
  without peering.
- Subnets are owned by the stack that uses them, so destroying a cluster
  removes its subnets but never the VPC.
- Subnet CIDRs must not overlap across stacks in the same VPC; each
  deployment declares its CIDR ranges and we need a simple allocation record
  (e.g. a table in the landing-zone deployment's README).
- Destroying the landing zone requires all cluster and Rancher deployments
  in it to be destroyed first.
