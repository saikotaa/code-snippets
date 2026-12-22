# EKS Auto Mode cluster and its IAM roles (ADR 4, ADR 9). Wraps the community
# module.
module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "~> 21.29"

  name               = var.name
  kubernetes_version = var.kubernetes_version

  vpc_id     = var.vpc_id
  subnet_ids = var.subnet_ids["private"]

  endpoint_private_access      = true
  endpoint_public_access       = true
  endpoint_public_access_cidrs = var.public_access_cidrs

  authentication_mode                      = "API"
  enable_cluster_creator_admin_permissions = false
  access_entries = {
    for i, arn in var.admin_role_arns : "admin-${i}" => {
      principal_arn = arn
      policy_associations = {
        admin = {
          policy_arn   = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"
          access_scope = { type = "cluster" }
        }
      }
    }
  }

  # EKS Auto Mode (ADR 9): AWS runs the nodes and the core add-ons (VPC CNI,
  # CoreDNS, kube-proxy, EBS CSI, pod identity, load balancing), so there are
  # no node groups or add-ons here. The module creates the node IAM role and
  # attaches the Auto Mode policies to the cluster role.
  compute_config = {
    enabled    = true
    node_pools = var.node_pools
  }

  # Auto Mode nodes use the cluster's primary security group.
  create_node_security_group = false

  tags = var.tags
}

# Argo CD as an EKS Capability (ADR 11): AWS runs Argo CD outside the cluster's
# nodes. It is the GitOps engine for everything delivered to this cluster.
# Login is through IAM Identity Center only.
module "argocd" {
  source  = "terraform-aws-modules/eks/aws//modules/capability"
  version = "~> 21.29"

  type         = "ARGOCD"
  name         = "argocd"
  cluster_name = module.eks.cluster_name

  iam_role_name = "${var.name}-argocd"

  configuration = {
    argo_cd = {
      aws_idc = {
        idc_instance_arn = var.argocd.idc_instance_arn
        idc_region       = var.argocd.idc_region
      }
      namespace = var.argocd.namespace
      rbac_role_mapping = [
        for role, groups in {
          ADMIN  = var.argocd.admin_group_ids
          EDITOR = var.argocd.editor_group_ids
          VIEWER = var.argocd.viewer_group_ids
        } :
        {
          role     = role
          identity = [for id in groups : { id = id, type = "SSO_GROUP" }]
        } if length(groups) > 0
      ]
    }
  }

  # ECRRead: pull Helm charts and image metadata from ECR in this account.
  # GitConnections: read private Git repos through CodeConnections, with no
  # token or deploy key in the cluster.
  iam_policy_statements = merge(
    {
      ECRRead = {
        actions = [
          "ecr:GetAuthorizationToken",
          "ecr:BatchCheckLayerAvailability",
          "ecr:GetDownloadUrlForLayer",
          "ecr:BatchGetImage",
        ]
        resources = ["*"]
      }
    },
    length(var.argocd.codeconnection_arns) == 0 ? {} : {
      GitConnections = {
        actions   = ["codeconnections:UseConnection", "codeconnections:GetConnection"]
        resources = var.argocd.codeconnection_arns
      }
    },
  )

  tags = var.tags
}

# Argo CD deploys to this same cluster, so its role needs Kubernetes
# permissions here. EKS creates the access entry for a capability role; this
# attaches cluster-admin to it. scripts/argocd-bootstrap.sh then registers the
# cluster with Argo CD as "local".
resource "aws_eks_access_policy_association" "argocd_local" {
  cluster_name  = module.eks.cluster_name
  principal_arn = module.argocd.iam_role_arn
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"

  access_scope {
    type = "cluster"
  }

  depends_on = [module.argocd]
}
