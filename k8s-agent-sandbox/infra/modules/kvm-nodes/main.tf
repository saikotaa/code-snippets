# Nodes with KVM for OpenSandbox's Fast Sandbox runtime (Firecracker microVMs).
#
# Why these nodes are not EKS Auto Mode nodes, like the rest of the cluster:
#
# 1. Auto Mode nodes run Bottlerocket, and its SELinux policy stops a process
#    from attaching to an existing TAP network device (kernel log on such a
#    node: `avc: denied { relabelfrom } comm="firecracker" tclass=tun_socket`).
#    Firecracker gets its network exactly that way, so no microVM starts
#    there. The policy cannot be changed on Auto Mode. Amazon Linux 2023 does
#    not enforce such a policy.
# 2. Auto Mode has no setting for nested virtualization. A launch template
#    has, so an ordinary instance can offer /dev/kvm and bare metal is not
#    needed, and the size can be chosen.
#
# What comes with leaving Auto Mode:
#
# - Auto Mode runs the VPC CNI, kube-proxy and DNS inside its own nodes. Nodes
#   outside it need them as ordinary add-ons, installed here. They run on
#   these nodes only.
# - Auto Mode's Karpenter does not scale the group. Cluster Autoscaler does
#   (argocd/apps/cluster-autoscaler.yaml); this module gives it its role.

data "aws_eks_cluster" "this" {
  name = var.cluster_name
}

# ---- node role ----------------------------------------------------------------

resource "aws_iam_role" "node" {
  name = "${var.name}-kvm-node"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "node" {
  for_each = toset([
    "AmazonEKSWorkerNodePolicy",
    "AmazonEKS_CNI_Policy",               # the VPC CNI on these nodes uses the node role
    "AmazonEC2ContainerRegistryPullOnly", # pull from ECR in this account
    "AmazonSSMManagedInstanceCore",       # shell on a node through Session Manager, no SSH key
  ])
  role       = aws_iam_role.node.name
  policy_arn = "arn:aws:iam::aws:policy/${each.value}"
}

# ---- add-ons for nodes outside Auto Mode ---------------------------------------

# Their DaemonSets tolerate every taint and leave Auto Mode nodes alone.
resource "aws_eks_addon" "vpc_cni" {
  cluster_name                = var.cluster_name
  addon_name                  = "vpc-cni"
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"
  tags                        = var.tags
}

resource "aws_eks_addon" "kube_proxy" {
  cluster_name                = var.cluster_name
  addon_name                  = "kube-proxy"
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"
  tags                        = var.tags
}

# DNS for pods on these nodes. Auto Mode nodes answer DNS themselves and do
# not use this deployment. CoreDNS must run somewhere outside Auto Mode, and
# these are the only such nodes, so it gets their label and taint. After the
# node group: the add-on waits for its pods to run.
resource "aws_eks_addon" "coredns" {
  cluster_name                = var.cluster_name
  addon_name                  = "coredns"
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"
  configuration_values = jsonencode({
    nodeSelector = var.labels
    tolerations = [{
      key      = var.taint.key
      operator = "Equal"
      value    = var.taint.value
      effect   = "NoSchedule"
    }]
  })
  tags = var.tags

  depends_on = [aws_eks_node_group.this]
}

# ---- nodes ----------------------------------------------------------------------

resource "aws_launch_template" "this" {
  name_prefix = "${var.name}-kvm-"

  # The point of this module: /dev/kvm on an ordinary instance.
  cpu_options {
    nested_virtualization = "enabled"
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = var.disk_size_gb
      volume_type           = "gp3"
      iops                  = 6000
      throughput            = 250
      encrypted             = true
      delete_on_termination = true
    }
  }

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2 # pods reach the instance metadata service through one more hop
  }

  tag_specifications {
    resource_type = "instance"
    tags          = merge(var.tags, { Name = "${var.name}-kvm" })
  }
  tag_specifications {
    resource_type = "volume"
    tags          = merge(var.tags, { Name = "${var.name}-kvm" })
  }

  tags = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_eks_node_group" "this" {
  cluster_name    = var.cluster_name
  node_group_name = "${var.name}-kvm"
  node_role_arn   = aws_iam_role.node.arn
  subnet_ids      = var.subnet_ids
  version         = data.aws_eks_cluster.this.version

  ami_type       = "AL2023_x86_64_STANDARD"
  capacity_type  = "ON_DEMAND"
  instance_types = [var.instance_type]

  scaling_config {
    desired_size = var.desired_size
    min_size     = var.min_size
    max_size     = var.max_size
  }

  launch_template {
    id      = aws_launch_template.this.id
    version = aws_launch_template.this.latest_version
  }

  labels = var.labels

  taint {
    key    = var.taint.key
    value  = var.taint.value
    effect = var.taint.effect
  }

  update_config {
    max_unavailable = 1
  }

  tags = var.tags

  # Cluster Autoscaler owns the number of nodes between min_size and
  # max_size. Without this, every apply would set it back to desired_size.
  lifecycle {
    ignore_changes = [scaling_config[0].desired_size]
  }

  # A node is not Ready without a pod network.
  depends_on = [
    aws_iam_role_policy_attachment.node,
    aws_eks_addon.vpc_cni,
    aws_eks_addon.kube_proxy,
  ]
}

# ---- Cluster Autoscaler ------------------------------------------------------------

# Cluster Autoscaler adds a node when a pod that only these nodes can take
# does not fit, and removes a node that stays empty. It is installed by Argo
# CD in kube-system and runs on an Auto Mode node. This is its AWS side: a
# role its service account gets through EKS Pod Identity.

resource "aws_iam_role" "autoscaler" {
  name = "${var.name}-cluster-autoscaler"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "pods.eks.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
    }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy" "autoscaler" {
  name = "scale-node-groups"
  role = aws_iam_role.autoscaler.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Read: find the groups, and learn what a node of a group at zero
        # would look like (its type, labels and taints).
        Sid    = "Read"
        Effect = "Allow"
        Action = [
          "autoscaling:DescribeAutoScalingGroups",
          "autoscaling:DescribeAutoScalingInstances",
          "autoscaling:DescribeLaunchConfigurations",
          "autoscaling:DescribeScalingActivities",
          "autoscaling:DescribeTags",
          "ec2:DescribeImages",
          "ec2:DescribeInstanceTypes",
          "ec2:DescribeLaunchTemplateVersions",
          "ec2:GetInstanceTypesFromInstanceRequirements",
          "eks:DescribeNodegroup",
        ]
        Resource = "*"
      },
      {
        # Change: only groups that EKS tagged as this cluster's.
        Sid    = "Scale"
        Effect = "Allow"
        Action = [
          "autoscaling:SetDesiredCapacity",
          "autoscaling:TerminateInstanceInAutoScalingGroup",
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "aws:ResourceTag/k8s.io/cluster-autoscaler/${var.cluster_name}" = "owned"
          }
        }
      },
    ]
  })
}

# The association may exist before the service account does; it takes effect
# when the autoscaler's pod starts.
resource "aws_eks_pod_identity_association" "autoscaler" {
  cluster_name    = var.cluster_name
  namespace       = var.autoscaler.namespace
  service_account = var.autoscaler.service_account
  role_arn        = aws_iam_role.autoscaler.arn
  tags            = var.tags
}
