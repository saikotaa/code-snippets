# Stack implementation design

> **Rancher removed.** Rancher was never deployed and its stack, module and
> registration script are gone ([ADR 17](../adr/0017-remove-rancher.md)).
> Sections 4, 6 and 7 and every Rancher or Fleet mention below are history.

How each stack in `infra/` and `configs/` is built, based on
reference repos. Decisions are in `docs/adr/`; this doc shows the code
shape. Implemented in `infra/`, `scripts/`, `configs/fleet/`; nothing is
applied yet.

Where the code differs from the sketches below: `modules/subnets` tiers take
an explicit `offset`; the Rancher node runs Amazon Linux 2023 (SSM agent and
AWS CLI preinstalled); the first Fleet bundle is cert-manager.

**EKS Auto Mode (ADR 9):** the cluster uses Auto Mode, so §5.2's
`addons` and `eks_managed_node_groups` blocks and §5.3's `node_groups` input
are replaced by `compute_config` / `node_pools = ["general-purpose", "system"]`.
The default StorageClass is delivered by Argo CD.

**Argo CD (ADR 11):** §7 (Fleet) is superseded. GitOps is Argo CD as an EKS
Capability, created in `modules/eks`; config is in `configs/argocd/`, and
`mise run argocd:bootstrap <cluster>` replaces `fleet-apply`. `fleet_labels`
is now `cluster_labels`. Rancher registration (§6) is optional.

- Rancher/Fleet reference: `jessepinkman9900/code-snippets/k8s-rancher`

## 1. Overview

```
            deployments/<env>/terragrunt.stack.hcl   (account_id, region, sizing)
                               │
 ┌─────────────────────────────┼──────────────────────────────────────────┐
 │ infra/landing-zone          │                                          │
 │   unit vpc ──► VPC, IGW, NAT gateways, LZ public subnets               │
 └──────────────┬─────────────────────────────────────────────────────────┘
                │ outputs/landing-zone.outputs.hcl (committed literals)
       ┌────────┴──────────────────────────┐
       ▼                                   ▼
 infra/rancher/control-plane         infra/cluster
   unit subnets ─► unit rancher-node   unit subnets ─► unit eks
                         │                                 │
                         └──── mise run register-cluster ◄─┘   (Rancher API, ADR 5)
                                         │
                                         ▼
                         configs/fleet  (GitRepo → bundles → clusters by label)
```

Apply order: landing-zone → rancher/control-plane → cluster(s) →
register-cluster → Fleet syncs.

## 2. Shared pieces

### 2.1 File layout

```
infra/
  root.hcl
  modules/
    vpc/            # landing zone network
    subnets/        # tiered subnets + routes in an existing VPC (shared by 2 stacks)
    eks/            # EKS cluster, IAM, node groups, add-ons
    rancher-node/   # EC2 + k3s + Rancher via k3s HelmChart manifests
  landing-zone/
    units/vpc/terragrunt.hcl
    deployments/dev-sae1/
      terragrunt.stack.hcl
      outputs/landing-zone.outputs.hcl     # exported after apply, committed
  rancher/control-plane/
    units/{subnets,rancher-node}/terragrunt.hcl
    deployments/dev-sae1/terragrunt.stack.hcl
  cluster/
    units/{subnets,eks}/terragrunt.hcl
    deployments/dev-sae1-001/terragrunt.stack.hcl
scripts/
  export-outputs.sh
  register-cluster.sh
configs/fleet/{cluster-groups,gitrepos,bundles}
```

Differences from the Terragrunt reference:

| Reference | Here | Why |
|---|---|---|
| Terraform code inside `units/<name>/*.tf` | Code in `infra/modules/`; unit dir holds only `terragrunt.hcl` | `subnets` module shared by two stacks (ADR 4). |
| `stacks/` layer between deployments and units | Deployment lists units directly | One stack per folder (ADR 7). |
| `justfile` + ops scripts | `mise` tasks | ADR 6. |

Kept from it: `root.hcl` include, values passed via generated
`terragrunt.values.hcl`, S3 backend with `use_lockfile`, `dependency` +
`mock_outputs`, `allowed_account_ids`, plan-after-apply hook, cross-stack
values as committed outputs files.

### 2.2 `infra/root.hcl`

```hcl
# Included by every unit. A unit's terragrunt.hcl holds only source,
# dependencies, and inputs.
terraform_version_constraint  = "= 1.17.0" # must match mise.toml
terragrunt_version_constraint = "= 1.1.3"  # must match mise.toml

locals {
  # The stack writes each unit's values beside its terragrunt.hcl.
  values = jsondecode(read_tfvars_file("${get_original_terragrunt_dir()}/terragrunt.values.hcl"))
  common = local.values.common # { account_id, region, name, tags }
}

# Units are thin wrappers around modules, so the provider is generated here.
generate "provider" {
  path      = "provider.tf"
  if_exists = "overwrite_terragrunt"
  contents  = <<-EOF
    provider "aws" {
      region              = "${local.common.region}"
      allowed_account_ids = ["${local.common.account_id}"]
      default_tags { tags = ${jsonencode(local.common.tags)} }
    }
  EOF
}

remote_state {
  backend  = "s3"
  generate = { path = "backend.tf", if_exists = "overwrite_terragrunt" }
  config = {
    bucket       = "eks-agent-sandbox-tfstate-${local.common.account_id}-${local.common.region}"
    key          = "${path_relative_to_include()}/terraform.tfstate"
    region       = local.common.region
    encrypt      = true
    use_lockfile = true
  }
}

terraform {
  exclude_from_copy = ["**/.terragrunt-stack/**", "**/.terragrunt-cache/**", "**/.terraform/**"]
  # A clean apply must leave a clean plan.
  after_hook "plan_after_apply" {
    commands     = ["apply"]
    run_on_error = false
    execute      = ["terraform", "plan", "-input=false", "-detailed-exitcode"]
  }
}

inputs = merge(local.common, local.values.inputs)
```

`allowed_account_ids` makes any run with credentials for an account other
than `000000000000` fail before it changes anything (ADR 8).

### 2.3 Unit wrapper pattern

Every unit looks like this (example: `infra/cluster/units/eks/terragrunt.hcl`):

```hcl
include "root" {
  path = find_in_parent_folders("root.hcl")
}

terraform {
  source = "${get_repo_root()}/infra//modules/eks"
}

dependency "subnets" {
  config_path = "../subnets"
  mock_outputs = {
    subnet_ids = { public = ["subnet-mock-a"], private = ["subnet-mock-a"] }
  }
  mock_outputs_allowed_terraform_commands = ["init", "validate", "plan"]
}

inputs = {
  subnet_ids = dependency.subnets.outputs.subnet_ids
}
```

### 2.4 Cross-stack values

`scripts/export-outputs.sh`: after a stack applies,
`mise run export-outputs <deployment>` writes
`deployments/<env>/outputs/<stack>.outputs.hcl` from
`terragrunt stack output`. The file is committed. Downstream deployments
read it with `read_tfvars_file`. This keeps stacks on separate lifecycles
(no cross-stack `dependency`), and a reviewer sees every value that crosses
a stack boundary.

## 3. Landing zone — `infra/landing-zone`

### 3.1 Address plan

One `/16` per account+region. Must not overlap any other VPC in `000000000000` — confirm with
`aws ec2 describe-vpcs` before the first apply.

| Range | Owner | Use |
|---|---|---|
| `10.60.0.0/16` | landing-zone | VPC CIDR (placeholder; to confirm) |
| `10.60.0.0/20` | landing-zone | LZ public subnets (one `/24` per AZ) for NAT gateways |
| `10.60.16.0/20` | rancher/control-plane | Rancher subnets |
| `10.60.64.0/18` | cluster `001` | EKS subnets |
| `10.60.128.0/18` | cluster `002` | EKS subnets |

EKS gets `/18` per cluster because the VPC CNI gives every pod a VPC IP.

### 3.2 `modules/vpc`

No interface endpoints or DNS (add later if needed).

Resources:
- `aws_vpc` (DNS support + hostnames on).
- `aws_internet_gateway`.
- `aws_subnet.public` — first `/24` per AZ, for NAT gateways only.
- `aws_route_table.public` → `0.0.0.0/0` via IGW.
- `aws_eip` + `aws_nat_gateway` — `nat_layout = "shared"` (one, in the first
  AZ; cheap for dev) or `"dedicated"` (one per AZ).

Outputs (the contract other stacks read):

```hcl
output "vpc_id"          { value = aws_vpc.this.id }
output "vpc_cidr"        { value = aws_vpc.this.cidr_block }
output "igw_id"          { value = aws_internet_gateway.this.id }
output "nat_gateway_ids" { value = local.nat_gateway_ids } # map: az => nat id, same shape in both layouts
output "azs"             { value = var.vpc.availability_zones }
```

### 3.3 Deployment

```hcl
# infra/landing-zone/deployments/dev-sae1/terragrunt.stack.hcl
locals {
  common = {
    account_id = "000000000000" # REPLACE: your AWS account id
    region     = "sa-east-1"
    name       = "eks-sandbox-dev"
    tags       = { Project = "eks-agent-sandbox", Env = "dev", ManagedBy = "terragrunt" }
  }
}

unit "vpc" {
  source = "../../units/vpc"
  path   = "vpc"
  values = {
    common = local.common
    inputs = {
      vpc = {
        cidr               = "10.60.0.0/16"
        availability_zones = ["sa-east-1a", "sa-east-1b", "sa-east-1c"]
        nat_layout         = "shared"
      }
    }
  }
}
```

## 4. Rancher control plane — `infra/rancher/control-plane`

### 4.1 `units/subnets` → `modules/subnets`

Same module as the cluster stack. Based on the reference
"carve tiers out of a range" logic.

Inputs: `vpc_id`, `cidr` (this stack's `/20`), `azs`, `igw_id`,
`nat_gateway_ids`, `tiers` (which tiers to create), `subnet_tags` per tier.

```hcl
locals {
  # One block per tier inside var.cidr; one subnet per AZ in each block.
  tier_offsets = { public = 0, private = 1 }
  subnets = {
    for pair in setproduct(keys(var.tiers), range(length(var.azs))) :
    "${pair[0]}-${var.azs[pair[1]]}" => {
      tier = pair[0]
      az   = var.azs[pair[1]]
      cidr = cidrsubnet(cidrsubnet(var.cidr, var.tiers[pair[0]].newbits, local.tier_offsets[pair[0]]), 2, pair[1])
    }
  }
}

resource "aws_subnet" "this" { for_each = local.subnets ... }
resource "aws_route_table" "public"  { route { cidr_block = "0.0.0.0/0", gateway_id     = var.igw_id } }
resource "aws_route_table" "private" { for_each = toset(var.azs) # per-AZ NAT
  route { cidr_block = "0.0.0.0/0", nat_gateway_id = var.nat_gateway_ids[each.key] } }

output "subnet_ids" { value = { for t in keys(var.tiers) : t => [for az in var.azs : aws_subnet.this["${t}-${az}"].id] } }
```

The reference also checks that the range sits inside the VPC and overlaps no
other subnet; copy those checks as `precondition`s so a bad CIDR fails at
plan.

### 4.2 `units/rancher-node` → `modules/rancher-node`

Reference (`rancher-server-ec2`) uses: public EC2 with an allow-all security
group, SSH key written to disk, k3s installed over SSH (`ssh_resource`),
kubeconfig pulled back over SSH, cert-manager + Rancher via the `helm`
provider, hostname `rancher.<ip>.sslip.io`.

Changes here:

| Reference | Here | Why |
|---|---|---|
| SSH key + `ssh_resource` | `user_data` (cloud-init) + SSM Session Manager | No keys on disk, no port 22. |
| `helm` provider over pulled kubeconfig | k3s auto-deploy manifests: `HelmChart` CRs written to `/var/lib/rancher/k3s/server/manifests/` | No kubeconfig round trip; k3s's helm-controller installs and reconciles cert-manager and Rancher. |
| Allow-all SG, public IP | Node in private subnet; public NLB (TCP 443 → node) in public subnets; SG allows 443 from NLB | Smaller attack surface. |
| `bootstrapPassword` in tfvars | `random_password` → Secrets Manager; node reads it with its instance role | No secret in Git or tfvars. |
| `rancher2_bootstrap` in Terraform | Not in this stack | ADR 5: no `rancher2` provider; first-login/token is a `mise` task. |

Resources:
- `aws_iam_role` + instance profile: `AmazonSSMManagedInstanceCore`,
  `secretsmanager:GetSecretValue` on the bootstrap secret.
- `aws_security_group`: 443 and 6443 from NLB/VPC; egress all.
- `aws_instance`: Ubuntu or SLE Micro AMI, `t3.xlarge` (Rancher's 4 vCPU /
  16 GiB minimum), 50 GiB gp3, private subnet, `user_data` below.
- `aws_lb` (network, internet-facing) + target group + listener 443 (TCP).
- `random_password` + `aws_secretsmanager_secret`.
- Optional `aws_route53_record` when a hosted zone is given; otherwise
  hostname is `rancher.<nlb-ip>.sslip.io` like the reference.

`user_data` (templatefile):

```bash
#!/bin/bash
set -euo pipefail
curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION="${k3s_version}" sh -s - server
mkdir -p /var/lib/rancher/k3s/server/manifests
cat > /var/lib/rancher/k3s/server/manifests/cert-manager.yaml <<'EOF'
apiVersion: helm.cattle.io/v1
kind: HelmChart
metadata: { name: cert-manager, namespace: kube-system }
spec:
  repo: https://charts.jetstack.io
  chart: cert-manager
  version: "${cert_manager_version}"
  targetNamespace: cert-manager
  createNamespace: true
  valuesContent: |
    crds: { enabled: true }
EOF
BOOTSTRAP=$(aws secretsmanager get-secret-value --secret-id "${secret_arn}" --query SecretString --output text)
cat > /var/lib/rancher/k3s/server/manifests/rancher.yaml <<EOF
apiVersion: helm.cattle.io/v1
kind: HelmChart
metadata: { name: rancher, namespace: kube-system }
spec:
  repo: https://releases.rancher.com/server-charts/stable
  chart: rancher
  version: "${rancher_version}"
  targetNamespace: cattle-system
  createNamespace: true
  valuesContent: |
    hostname: ${hostname}
    replicas: 1
    bootstrapPassword: $BOOTSTRAP
EOF
```

Note: Rancher chart supports only certain k3s/Kubernetes minor versions —
pin `k3s_version` and `rancher_version` together from Rancher's support
matrix.

Outputs: `rancher_url`, `instance_id`, `bootstrap_secret_arn`, `nlb_dns`.

### 4.3 Deployment

```hcl
# infra/rancher/control-plane/deployments/dev-sae1/terragrunt.stack.hcl
locals {
  common = { account_id = "000000000000", region = "sa-east-1", name = "eks-sandbox-dev-rancher", tags = {...} }
  lz     = jsondecode(read_tfvars_file("${get_repo_root()}/infra/landing-zone/deployments/dev-sae1/outputs/landing-zone.outputs.hcl"))
}

unit "subnets" {
  source = "../../units/subnets"
  path   = "subnets"
  values = {
    common = local.common
    inputs = {
      vpc_id          = local.lz.vpc.vpc_id
      igw_id          = local.lz.vpc.igw_id
      nat_gateway_ids = local.lz.vpc.nat_gateway_ids
      azs             = local.lz.vpc.azs
      cidr            = "10.60.16.0/20"
      tiers           = { public = { newbits = 2 }, private = { newbits = 2 } }
    }
  }
}

unit "rancher_node" {
  source = "../../units/rancher-node"
  path   = "rancher-node"
  values = {
    common = local.common
    inputs = {
      instance_type        = "t3.xlarge"
      k3s_version          = "<pinned>"
      rancher_version      = "<pinned>"
      cert_manager_version = "<pinned>"
      hostname             = null # null → sslip.io from NLB IP
    }
  }
}
```

## 5. EKS cluster — `infra/cluster`

### 5.1 `units/subnets`

Same `modules/subnets` as Rancher, with EKS tags:

```hcl
tiers = {
  public  = { newbits = 4, tags = { "kubernetes.io/role/elb" = "1" } }           # small: LBs only
  private = { newbits = 1, tags = { "kubernetes.io/role/internal-elb" = "1" } }  # large: nodes + pods
}
# plus "kubernetes.io/cluster/<cluster_name>" = "shared" on every subnet
```

With a `/18`: private tier = `/19` split into three `/21` (2,048 IPs per
AZ); public tier = `/22` split into three `/24`.

### 5.2 `units/eks` → `modules/eks`

Wraps the community module `terraform-aws-modules/eks/aws` (pin a major,
e.g. `~> 21.0`) rather than writing raw `aws_eks_*` resources. It already
handles cluster IAM role, node IAM roles, OIDC, access entries, add-ons.
The reference's `rancher2_cluster` + `eks_config_v2` is **not** used
(ADR 5).

```hcl
module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "~> 21.0"

  name               = var.name
  kubernetes_version = var.kubernetes_version
  vpc_id             = var.vpc_id
  subnet_ids         = var.subnet_ids.private

  endpoint_public_access       = true
  endpoint_public_access_cidrs = var.public_access_cidrs # lock down to office/VPN
  endpoint_private_access      = true

  enable_cluster_creator_admin_permissions = false
  access_entries = { for arn in var.admin_role_arns : arn => {
    principal_arn = arn
    policy_associations = { admin = {
      policy_arn   = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"
      access_scope = { type = "cluster" }
    } }
  } }

  addons = {
    vpc-cni                = { before_compute = true }
    kube-proxy             = {}
    coredns                = {}
    eks-pod-identity-agent = { before_compute = true }
    aws-ebs-csi-driver     = { pod_identity_association = [...] }
  }

  eks_managed_node_groups = { for name, ng in var.node_groups : name => {
    instance_types = ng.instance_types
    capacity_type  = ng.capacity_type # ON_DEMAND | SPOT
    min_size       = ng.min
    max_size       = ng.max
    desired_size   = ng.desired
    labels         = ng.labels
    taints         = ng.taints
  } }
}
```

Outputs: `cluster_name`, `cluster_endpoint`, `cluster_ca`,
`oidc_provider_arn`, `node_security_group_id`. Plus `fleet_labels`
passed straight through from the deployment, so registration reads them
from one place.

### 5.3 Deployment

```hcl
# infra/cluster/deployments/dev-sae1-001/terragrunt.stack.hcl
locals {
  common = { account_id = "000000000000", region = "sa-east-1", name = "eks-sandbox-dev-001", tags = {...} }
  lz     = jsondecode(read_tfvars_file("${get_repo_root()}/infra/landing-zone/deployments/dev-sae1/outputs/landing-zone.outputs.hcl"))
}

unit "subnets" {
  source = "../../units/subnets"
  path   = "subnets"
  values = { common = local.common, inputs = {
    vpc_id = local.lz.vpc.vpc_id, igw_id = local.lz.vpc.igw_id,
    nat_gateway_ids = local.lz.vpc.nat_gateway_ids, azs = local.lz.vpc.azs,
    cidr = "10.60.64.0/18", cluster_name = local.common.name,
  } }
}

unit "eks" {
  source = "../../units/eks"
  path   = "eks"
  values = { common = local.common, inputs = {
    kubernetes_version = "1.34"
    admin_role_arns    = ["arn:aws:iam::000000000000:role/aws-reserved/sso.amazonaws.com/<region>/AWSReservedSSO_AWSAdministratorAccess_..."]
    node_groups = {
      system = { instance_types = ["m7i.large"], capacity_type = "ON_DEMAND", min = 2, max = 3, desired = 2, labels = {}, taints = {} }
    }
    fleet_labels = { environment = "dev", cluster_id = "001", region = "sa-east-1" }
  } }
}
```

A new cluster = copy this folder, change `name`, `cidr`, `cluster_id`,
sizing.

## 6. Registration — `scripts/register-cluster.sh` (ADR 5)

Run as `mise run register-cluster infra/cluster/deployments/dev-sae1-001`.

```
1. read outputs        terragrunt stack output → cluster_name, region, fleet_labels
2. find or create      GET  /v3/clusters?name=<cluster_name>
                       POST /v3/clusters {"type":"cluster","name":..,"labels":{..}}   (imported cluster)
3. get manifest        GET  /v3/clusterregistrationtokens?clusterId=<id>  → manifestUrl
                       (POST /v3/clusterregistrationtoken if none yet)
4. apply to EKS        aws eks update-kubeconfig --name <cluster_name> --region <region>
                       kubectl apply -f <manifestUrl>
5. sync labels         PUT /v3/clusters/<id> labels = fleet_labels  (Fleet targets on these)
6. wait                poll until cluster state = active
```

`deregister-cluster` does `DELETE /v3/clusters/<id>` and is run before
`terragrunt stack run destroy` on a cluster deployment.

Token: Rancher API token in env (`RANCHER_URL`, `RANCHER_TOKEN`), loaded
from Secrets Manager by the mise task — never in Git.

## 7. Fleet — `configs/fleet`

Same layout as the reference.

```
configs/fleet/
  cluster-groups/dev.yaml          # ClusterGroup: matchLabels environment=dev
  gitrepos/platform.yaml           # GitRepo → this repo, paths: configs/fleet/bundles/*
  bundles/
    cert-manager/fleet.yaml
    ate/
      fleet.yaml
      env/dev.yaml
```

```yaml
# configs/fleet/gitrepos/platform.yaml
apiVersion: fleet.cattle.io/v1alpha1
kind: GitRepo
metadata: { name: platform, namespace: fleet-default }
spec:
  repo: https://github.com/<org>/eks-agent-sandbox.git
  branch: main
  paths:
    - configs/fleet/bundles/cert-manager
    - configs/fleet/bundles/ate
  targets:
    - clusterGroup: dev
```

```yaml
# configs/fleet/bundles/<service>/fleet.yaml  (reference shape)
defaultNamespace: <ns>
helm:
  repo: <chart repo>
  chart: <chart>
  version: <pinned>
dependsOn:
  - name: cert-manager
targetCustomizations:
  - name: dev
    clusterSelector: { matchLabels: { environment: dev } }
    helm: { valuesFiles: [env/dev.yaml] }
```

The `GitRepo` and `ClusterGroup` objects go to the Rancher local cluster
once: `mise run fleet-apply` (`kubectl apply -f configs/fleet/{cluster-groups,gitrepos}`
with the Rancher kubeconfig). Private repo → add a `clientSecretName`.

### 7.1 ATE operator — open issue

The ATE operator install guide installs with the `ate-setup deploy` CLI and
a `SubstrateInstall` config document, not a Helm chart. It also needs a
Postgres connection, a snapshot storage location, and (per the guide)
sandbox-class workers such as microVM nodes. Before a Fleet bundle is
possible we need one of:

1. A Helm chart for the operator (ask the ATE team / check their repo).
2. Rendered manifests from `ate-setup` (if it can output YAML instead of
   applying) committed as a raw-manifest bundle.
3. A Kubernetes `Job` bundle that runs `ate-setup deploy` in-cluster.

Option 1 or 2 fits GitOps; option 3 is a fallback.

## 8. mise tasks

```toml
[tasks."lz:apply"]          run = "terragrunt stack run apply --working-dir infra/landing-zone/deployments/{{arg(name='env')}}"
[tasks."export-outputs"]    run = "scripts/export-outputs.sh {{arg(name='deployment')}}"
[tasks."rancher:apply"]     run = "terragrunt stack run apply --working-dir infra/rancher/control-plane/deployments/{{arg(name='env')}}"
[tasks."cluster:plan"]      run = "terragrunt stack run plan  --working-dir infra/cluster/deployments/{{arg(name='cluster')}}"
[tasks."cluster:apply"]     run = "terragrunt stack run apply --working-dir infra/cluster/deployments/{{arg(name='cluster')}}"
[tasks."register-cluster"]  run = "scripts/register-cluster.sh {{arg(name='deployment')}}"
[tasks."deregister-cluster"] run = "scripts/register-cluster.sh --delete {{arg(name='deployment')}}"
[tasks."fleet-apply"]       run = "kubectl apply -f configs/fleet/cluster-groups -f configs/fleet/gitrepos"
```

Tools to add to `mise.toml`: `awscli`, `jq`, `aqua:aws/session-manager-plugin`.

## 9. Open items

| Item | Needed before |
|---|---|
| VPC CIDR — confirm `10.60.0.0/16` is free in the account | landing-zone apply |
| State bucket name; create it or let Terragrunt create it | first apply |
| Rancher hostname/TLS: sslip.io + self-signed vs Route53 + ACM/Let's Encrypt | rancher apply |
| Rancher / k3s / cert-manager versions from Rancher support matrix | rancher apply |
| EKS admin role ARNs (SSO role) and public endpoint CIDRs | cluster apply |
| ATE operator packaging (§7.1) | ATE bundle |
| Git repo URL + auth for Fleet `GitRepo` | fleet-apply |
