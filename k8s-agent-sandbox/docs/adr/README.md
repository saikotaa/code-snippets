# Architecture Decision Records

| # | Title | Status |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |
| [0002](0002-rancher-control-plane-with-terragrunt.md) | Provision the Rancher control plane with Terragrunt and Terraform | Superseded by 0017 |
| [0003](0003-fleet-for-gitops.md) | Use Rancher Fleet for GitOps delivery to clusters | Superseded by 0011 |
| [0004](0004-eks-clusters-as-terragrunt-stack.md) | Create EKS clusters with a Terragrunt stack of units and deployments | Accepted |
| [0005](0005-register-clusters-via-rancher-api.md) | Register clusters with Rancher through the Rancher API, not Terraform | Superseded by 0017 |
| [0006](0006-mise-for-tool-management.md) | Use mise for tool management | Accepted |
| [0007](0007-repo-layout-and-landing-zone.md) | Repo layout and a shared landing zone VPC | Accepted; `configs/` part replaced by 0014 |
| [0008](0008-target-aws-account-and-own-vpc.md) | Deploy into one AWS account with our own VPC | Accepted |
| [0009](0009-eks-auto-mode.md) | Use EKS Auto Mode for cluster compute | Accepted |
| [0010](0010-eks-1-37-for-ate.md) | Run EKS clusters on Kubernetes 1.37 for ATE | Accepted |
| [0011](0011-argocd-eks-capability.md) | Use Argo CD as an EKS Capability for GitOps | Accepted |
| [0012](0012-ate-install-model.md) | Install ATE with its installer once, then keep it in sync with Argo CD | Accepted; export replaced by 0015 |
| [0013](0013-ax-on-ate-with-private-images.md) | Run AX on ATE, with our own images in private ECR | Accepted |
| [0014](0014-repo-layout-argocd-manifests-containers.md) | Top-level folders: argocd, manifests, containers | Accepted |
| [0015](0015-ate-manifests-from-upstream-kustomize.md) | Build ATE manifests from upstream with kustomize | Accepted |
| [0016](0016-firecracker-nodes-outside-auto-mode.md) | Run Firecracker sandboxes on nodes outside EKS Auto Mode | Accepted |
| [0017](0017-remove-rancher.md) | Remove Rancher | Accepted |

## References

- Rancher + Fleet: https://github.com/jessepinkman9900/code-snippets/tree/main/k8s-rancher

New ADR: copy the latest file, bump the number, add a row here.
