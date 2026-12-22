# 4. Create EKS clusters with a Terragrunt stack of units and deployments

- Status: Accepted (node groups and node types amended by [ADR 9](0009-eks-auto-mode.md))
- Date: 2026-11-10

## Context

We need to create many EKS clusters that differ in region, node types, and
size, while sharing the same building blocks.

Reference: an existing Terragrunt repo that
uses Terragrunt stacks:

- `root.hcl`: shared by every unit through `include "root"`. Pins
  `terraform_version_constraint` / `terragrunt_version_constraint`,
  generates the S3 backend (`use_lockfile = true`), reads the unit's
  `terragrunt.values.hcl`, and adds hooks (e.g. `plan` after `apply` to catch
  drift).
- `units/<name>/`: a thin `terragrunt.hcl` with source, `dependency` blocks
  (with `mock_outputs` for plan/validate), and inputs. Units have
  `tests/*.tftest.hcl`.
- `deployments/<name>/terragrunt.stack.hcl`: one per concrete environment,
  setting account, region, network, and sizing values.

## Decision

EKS clusters are a Terragrunt stack in `infra/cluster/` (layout in
[ADR 7](0007-repo-layout-and-landing-zone.md)), following the reference
conventions above:

| Path | Purpose |
|---|---|
| `infra/root.hcl` | Shared backend, version pins, hooks (shared with all stacks). |
| `infra/modules/` | Reusable Terraform modules: `subnets`, `eks`. |
| `units/subnets/` | Creates the cluster's subnets (and route tables) in the landing-zone VPC. |
| `units/eks/` | Takes the subnets and creates the EKS Auto Mode cluster plus associated IAM roles ([ADR 9](0009-eks-auto-mode.md)). Depends on `subnets`. |
| `deployments/<cluster>/` | `terragrunt.stack.hcl` per cluster: `account_id`, `region`, VPC ID, subnet CIDRs, Kubernetes version, node pools, Argo CD settings, cluster labels. |

Unlike the reference, Terraform logic goes in `infra/modules/` and units stay
thin wrappers, so the `subnets` module is shared with the Rancher stack.
The stack does not create the VPC.

## Consequences

- A new cluster is a new deployment with values, not new Terraform code.
- Module and unit changes roll out to every deployment that uses them, so
  they need review and unit tests (`terraform test`).
- `mock_outputs` keep `plan` working before dependencies exist.
- This stack has no Rancher provider or Rancher resources; see
  [ADR 5](0005-register-clusters-via-rancher-api.md).
