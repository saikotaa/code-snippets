# 8. Deploy into one AWS account with our own VPC

- Status: Accepted
- Date: 2026-11-10

## Context

We need an AWS account for the landing zone, the Rancher control plane, and
the EKS clusters. The account may already host other work in
existing VPCs.

## Decision

- Our deployments target one AWS account. `000000000000` is
  a placeholder for it.
- Account and region are **inputs of each deployment's
  `terragrunt.stack.hcl`** (`account_id`, `region`), passed down to every
  unit. No unit, module, or `root.hcl` hard-codes them. `root.hcl` uses them
  to configure the AWS provider (`allowed_account_ids = [account_id]`) and
  the state backend, so a run with credentials for another account fails.
- We do **not** use an existing VPC. The `infra/landing-zone` stack
  ([ADR 7](0007-repo-layout-and-landing-zone.md)) creates a dedicated VPC
  for this project, and the cluster and Rancher stacks create their subnets
  only in that VPC.

Example deployment values:

```hcl
# infra/cluster/deployments/<cluster>/terragrunt.stack.hcl
locals {
  account_id = "000000000000" # REPLACE: your AWS account id
  region     = "sa-east-1"
}
```

## Consequences

- Our subnets, route tables, and security groups never touch the VPCs
  that other work depends on; destroying these stacks cannot break it.
- The new VPC's CIDR must not overlap any other VPC in the account, in case we peer or
  attach to a transit gateway later. Pick the CIDR before the first apply
  and record it in the landing-zone deployment.
- We need our own NAT gateway(s) and internet gateway in the new VPC (extra
  cost compared with reusing an existing VPC).
- Check the account's VPC, EIP, and NAT gateway quotas before the first
  apply.
- Adding another account or region later is a new deployment, not a code
  change.
- The first deployments (`dev-sae1`) use **sa-east-1**.
- Open: the Terraform state bucket name.
