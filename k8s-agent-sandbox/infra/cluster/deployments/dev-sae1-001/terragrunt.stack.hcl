# EKS cluster 001 in the dev account, sa-east-1 (ADR 4, ADR 8).
# A new cluster: copy this folder, change cluster_id and cidr.
locals {
  deployment = "dev-sae1-001"
  cluster_id = "001"
  common = {
    account_id = "000000000000" # REPLACE: your AWS account id
    region     = "sa-east-1"
    name       = "eks-sandbox-dev-${local.cluster_id}"
    tags = {
      Project   = "eks-agent-sandbox"
      Env       = "dev"
      Stack     = "cluster"
      ManagedBy = "terragrunt"
    }
  }

  lz = jsondecode(read_tfvars_file("${get_terragrunt_dir()}/../../../landing-zone/deployments/dev-sae1/outputs/landing-zone.outputs.hcl")).vpc
  # Absent until the landing zone's git-connection unit is applied and exported.
  git_connection_arns = try([jsondecode(read_tfvars_file("${get_terragrunt_dir()}/../../../landing-zone/deployments/dev-sae1/outputs/landing-zone.outputs.hcl")).git_connection.arn], [])
}

unit "subnets" {
  source = "../../units/subnets"
  path   = "subnets"
  values = {
    common    = local.common
    state_key = "cluster/${local.deployment}/subnets"
    inputs = {
      vpc_id          = local.lz.vpc_id
      igw_id          = local.lz.igw_id
      nat_gateway_ids = local.lz.nat_gateway_ids
      azs             = local.lz.azs
      cidr            = "10.60.64.0/18"
      tiers = {
        # Large private tier: the VPC CNI gives every pod a VPC IP.
        private = { offset = 0, newbits = 1, public = false, tags = { # 10.60.64.0/19 → /21 per zone
          "kubernetes.io/role/internal-elb"            = "1"
          "kubernetes.io/cluster/${local.common.name}" = "shared"
        } }
        public = { offset = 8, newbits = 4, public = true, tags = { # 10.60.96.0/22 → /24 per zone
          "kubernetes.io/role/elb"                     = "1"
          "kubernetes.io/cluster/${local.common.name}" = "shared"
        } }
      }
    }
  }
}

unit "eks" {
  source = "../../units/eks"
  path   = "eks"
  values = {
    common    = local.common
    state_key = "cluster/${local.deployment}/eks"
    inputs = {
      # 1.37: ATE needs PodCertificateRequest and ClusterTrustBundle, on by default
      # from 1.37 (ADR 10).
      kubernetes_version  = "1.37"
      public_access_cidrs = ["0.0.0.0/0"]
      # REPLACE: the IAM role you sign in with. For an SSO role, the full ARN from
      # `aws iam list-roles`, with its aws-reserved/sso.amazonaws.com path.
      admin_role_arns = ["arn:aws:iam::000000000000:role/REPLACE_ME"]
      # EKS Auto Mode built-in pools (ADR 9). Instance types and sizing are
      # chosen by Auto Mode; custom NodePools go through Argo CD.
      node_pools = ["general-purpose", "system"]
      # Argo CD EKS Capability (ADR 11). REPLACE: your
      # Identity Center instance, its Region and its group ids.
      argocd = {
        idc_instance_arn    = "arn:aws:sso:::instance/ssoins-0000000000000000"
        idc_region          = "us-east-1"
        admin_group_ids     = ["00000000-0000-0000-0000-000000000001"] # admins
        editor_group_ids    = ["00000000-0000-0000-0000-000000000002"] # developers
        codeconnection_arns = local.git_connection_arns
        # A group may hold only one Argo CD role (AWS rejects duplicates). EDITOR
        # already includes everything VIEWER can do.
      }
    }
  }
}

# Nodes with KVM for OpenSandbox's Fast Sandbox runtime (Firecracker). They
# are a managed node group on Amazon Linux 2023, outside EKS Auto Mode: see
# infra/modules/kvm-nodes for why. This unit also installs the add-ons such
# nodes need (VPC CNI, kube-proxy, CoreDNS).
unit "kvm_nodes" {
  source = "../../units/kvm-nodes"
  path   = "kvm-nodes"
  values = {
    common    = local.common
    state_key = "cluster/${local.deployment}/kvm-nodes"
    inputs = {
      # 32 vCPU, 128 Gi, nested virtualization: room for two fastlets, so 10
      # sandboxes of 2 vCPU and 4 Gi. Cluster Autoscaler sets the number of
      # nodes between min_size and max_size: one node always, five at most.
      instance_type = "m8i.8xlarge"
      min_size      = 1
      max_size      = 5
    }
  }
}
