# 2. Provision the Rancher control plane with Terragrunt and Terraform

- Status: Superseded by [ADR 17](0017-remove-rancher.md)
- Date: 2026-11-10

## Context

We need a Rancher management server (the "control plane") to give a single
pane over many downstream Kubernetes clusters. Its infrastructure must be
reproducible and reviewable.

Reference: [`k8s-rancher`](https://github.com/jessepinkman9900/code-snippets/tree/main/k8s-rancher)
provisions Rancher with plain Terraform in numbered root modules
(`0_network`, `1_rancher`, `2_clusters`). The Rancher module runs an EC2
instance with k3s, then installs cert-manager and the Rancher Helm chart via
the `helm` provider, and bootstraps the admin user.

## Decision

The Rancher control plane is a Terragrunt stack in
`infra/rancher/control-plane/` (layout in [ADR 7](0007-repo-layout-and-landing-zone.md)):

| Path | Purpose |
|---|---|
| `units/subnets/` | Creates the control plane's subnets in the landing-zone VPC. |
| `units/rancher-node/` | Takes the subnets and sets up the Rancher node: host, k3s, cert-manager and Rancher Helm releases, admin bootstrap. Depends on `subnets`. |
| `deployments/<env>/` | `terragrunt.stack.hcl` with `account_id`, `region`, VPC ID, subnet CIDRs, instance type, Rancher version, hostname. |

Terraform code lives in `infra/modules/`; units are thin Terragrunt wrappers.
The stack does not create the VPC.

## Consequences

- Control-plane infrastructure is code-reviewed and repeatable.
- Terragrunt dependencies replace the manual "copy `vpc_id` into
  `terraform.tfvars`" step the reference repo needs.
- The control plane has its own state and lifecycle, separate from the
  downstream clusters ([ADR 4](0004-eks-clusters-as-terragrunt-stack.md),
  [ADR 5](0005-register-clusters-via-rancher-api.md)).
- Open: whether the Rancher node is EC2 + k3s (as in the reference) or a
  small EKS cluster, and how its hostname/TLS is set (reference uses
  `sslip.io`).
