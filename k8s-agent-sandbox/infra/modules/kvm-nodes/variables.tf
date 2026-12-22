variable "name" {
  description = "Name prefix; normally the EKS cluster name."
  type        = string
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "cluster_name" {
  description = "EKS cluster the nodes join."
  type        = string
}

variable "subnet_ids" {
  description = "Private subnets for the nodes."
  type        = list(string)
}

variable "instance_type" {
  description = <<-EOT
    Instance type. It must support nested virtualization: an 8th generation
    Intel type (c8i, m8i, r8i and their flex variants).
  EOT
  type        = string
  default     = "m8i.8xlarge" # 32 vCPU, 128 Gi
}

variable "desired_size" {
  description = <<-EOT
    Number of nodes when the group is created. After that Cluster Autoscaler
    sets the number, between min_size and max_size, and a change here has no
    effect.
  EOT
  type        = number
  default     = 1
}

variable "min_size" {
  description = <<-EOT
    Fewest nodes. Keep 1: CoreDNS for these nodes runs on them, and its pods
    keep a node from being removed anyway.
  EOT
  type        = number
  default     = 1
}

variable "max_size" {
  description = "Most nodes. This is the cost limit."
  type        = number
  default     = 5
}

variable "autoscaler" {
  description = "Where Cluster Autoscaler runs: the service account that gets its AWS role."
  type        = object({ namespace = string, service_account = string })
  default     = { namespace = "kube-system", service_account = "cluster-autoscaler" }
}

variable "disk_size_gb" {
  description = "Root volume. Fast Sandbox keeps golden images, root filesystems and memory snapshots on it."
  type        = number
  default     = 300
}

variable "labels" {
  description = "Node labels. Fast Sandbox's node agent, pools and template builds select on them."
  type        = map(string)
  default     = { "opensandbox.io/node-pool" = "fast-sandbox" }
}

variable "taint" {
  description = "Taint that keeps other workloads off these nodes."
  type        = object({ key = string, value = string, effect = string })
  default     = { key = "opensandbox.io/runtime", value = "firecracker", effect = "NO_SCHEDULE" }
}
