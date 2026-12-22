variable "name" {
  description = "EKS cluster name."
  type        = string
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "kubernetes_version" {
  description = "EKS minor version. ATE needs 1.37 or later (ADR 10)."
  type        = string
}

variable "vpc_id" {
  type = string
}

variable "subnet_ids" {
  description = "Output of the subnets unit: map of tier => ids. Nodes and control plane ENIs use private."
  type        = map(list(string))
}

variable "public_access_cidrs" {
  description = "Ranges allowed to reach the public API endpoint. Narrow this to VPN/office ranges."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "admin_role_arns" {
  description = "IAM role ARNs given cluster-admin through EKS access entries (e.g. the SSO admin role)."
  type        = list(string)
  default     = []
}

variable "node_pools" {
  description = <<-EOT
    Built-in EKS Auto Mode node pools to enable (ADR 9). "system" runs cluster
    add-ons on dedicated nodes; "general-purpose" runs workloads. Custom
    NodePool / NodeClass objects (instance families, Spot, taints) are
    Kubernetes resources delivered by Argo CD, not Terraform.
  EOT
  type        = list(string)
  default     = ["general-purpose", "system"]

  validation {
    condition     = alltrue([for p in var.node_pools : contains(["general-purpose", "system"], p)])
    error_message = "node_pools may contain only general-purpose and system."
  }
}

variable "argocd" {
  description = <<-EOT
    Argo CD EKS Capability settings (ADR 11).
      idc_instance_arn: IAM Identity Center instance; the only way to log in to Argo CD.
      idc_region:       Region of that Identity Center instance (may differ from the cluster's).
      namespace:        Namespace Argo CD watches for Application objects.
      *_group_ids:      Identity Center group ids mapped to Argo CD ADMIN / EDITOR / VIEWER.
                        Each group in one list only.
  EOT
  type = object({
    idc_instance_arn = string
    idc_region       = string
    namespace        = optional(string, "argocd")
    admin_group_ids  = optional(list(string), [])
    editor_group_ids = optional(list(string), [])
    viewer_group_ids = optional(list(string), [])
    # CodeConnections connections Argo CD may use to read private Git repos.
    # Must be in the cluster's Region.
    codeconnection_arns = optional(list(string), [])
  })
  validation {
    condition     = length(concat(var.argocd.admin_group_ids, var.argocd.editor_group_ids, var.argocd.viewer_group_ids)) == length(distinct(concat(var.argocd.admin_group_ids, var.argocd.editor_group_ids, var.argocd.viewer_group_ids)))
    error_message = "A group id may appear in only one of admin_group_ids, editor_group_ids, viewer_group_ids. EKS rejects an identity mapped to more than one Argo CD role."
  }
}
