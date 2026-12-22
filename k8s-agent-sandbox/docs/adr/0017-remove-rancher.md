# 17. Remove Rancher

- Status: Accepted
- Date: 2026-11-17

## Context

[ADR 2](0002-rancher-control-plane-with-terragrunt.md) planned a Rancher
control plane on one EC2 node, and
[ADR 5](0005-register-clusters-via-rancher-api.md) planned to register each
EKS cluster with it through the Rancher API. Rancher was to give one place to
see and manage clusters, and Rancher Fleet was to deliver the services
([ADR 3](0003-fleet-for-gitops.md)).

None of it was used:

- The Rancher stack was never applied. No Rancher node or subnets ever
  existed in the account.
- Argo CD as an EKS Capability replaced Fleet
  ([ADR 11](0011-argocd-eks-capability.md)), which made registration
  optional, and no cluster was registered.
- The kept code still cost something. `mise run cluster:destroy` called the
  Rancher deregistration script first, and that script stops without
  `RANCHER_TOKEN`, so a cluster could not be destroyed through the task.

## Decision

Remove Rancher from the repository:

- the stack `infra/rancher/control-plane` and the module
  `infra/modules/rancher-node`;
- `scripts/register-cluster.sh` and the tasks `rancher:plan`,
  `rancher:apply` and `register-cluster`;
- the Rancher step in `cluster:destroy`, which now only runs
  `terragrunt stack run destroy`;
- the `cluster_labels` input and output of `infra/modules/eks`, which only
  the registration script read.

ADRs 2 and 5 are superseded by this one. They and
`docs/design/stacks.md` stay as history.

## Consequences

- There is no single view across clusters. The EKS console, `kubectl` and
  the Argo CD UI of each cluster are what remain.
- The address range `10.60.16.0/20`, planned for Rancher's subnets in
  `docs/design/stacks.md`, is free.
- If a fleet view is needed later, choose it again from the start. Do not
  restore this code: it was never applied or tested.
