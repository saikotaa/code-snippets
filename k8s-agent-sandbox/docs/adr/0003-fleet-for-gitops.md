# 3. Use Rancher Fleet for GitOps delivery to clusters

- Status: Superseded by [ADR 11](0011-argocd-eks-capability.md)
- Date: 2026-11-10

## Context

Once clusters exist, we need to install and keep in sync the services that
run on them, such as operators packaged as Helm charts (for example the
[ATE operator](https://ate.dev/docs/guides/operator-install/)). Manual
`helm install` per cluster does not scale and drifts.

Reference: [`k8s-rancher/fleet`](https://github.com/jessepinkman9900/code-snippets/tree/main/k8s-rancher/fleet)
uses three folders:

| Folder | Holds |
|---|---|
| `cluster-groups/` | `ClusterGroup` objects selecting clusters by labels (`environment`, `cluster_id`). |
| `gitrepos/` | `GitRepo` objects pointing Fleet at bundle paths, with `targets` by `clusterSelector`. |
| `bundles/<service>/<component>/` | `fleet.yaml` per Helm chart: repo, chart, pinned version, `dependsOn`, `diff.comparePatches`, and `targetCustomizations` with `env/<env>.yaml` values files. |

## Decision

We use Rancher Fleet as the GitOps engine. Fleet configuration lives in
`configs/fleet/` ([ADR 7](0007-repo-layout-and-landing-zone.md)), using the
reference layout above.

- Git is the source of truth for what runs on each cluster.
- Each service is one or more Helm-chart bundles with pinned chart versions.
  Ordering between charts uses `dependsOn` (e.g. CRDs before controllers).
- Per-environment differences go in `env/<env>.yaml` values files selected by
  `targetCustomizations`, not in separate bundles.
- Clusters are targeted by labels, so a newly registered cluster picks up its
  workloads automatically.

## Consequences

- Adding a service to clusters is a Git change, not a manual step.
- Fleet ships with Rancher, so no extra GitOps controller (Argo CD, Flux).
- Cluster labels become a contract: registration
  ([ADR 5](0005-register-clusters-via-rancher-api.md)) must set the labels
  Fleet targets on (at least `environment`, `cluster_id`; add `region` if
  bundles need it).
- `GitRepo` objects must be applied to Rancher once (`fleet-default`
  namespace); decide whether that is manual, scripted, or Terraform in the
  control-plane stack.
