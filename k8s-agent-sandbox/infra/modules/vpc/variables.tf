variable "name" {
  description = "Name prefix for every resource, e.g. eks-sandbox-dev."
  type        = string
}

variable "tags" {
  description = "Extra tags. The provider's default_tags already carry the common tags."
  type        = map(string)
  default     = {}
}

variable "vpc" {
  description = <<-EOT
    cidr:               the VPC range. Must not overlap an existing VPC
                        or any other VPC in the account (ADR 8).
    availability_zones: zones the VPC spans; consumers create subnets in these.
    nat_layout:         "shared" = one NAT gateway in the first zone (cheap),
                        "dedicated" = one per zone (zone-failure tolerant).
  EOT
  type = object({
    cidr               = string
    availability_zones = list(string)
    nat_layout         = optional(string, "shared")
  })

  validation {
    condition     = can(cidrhost(var.vpc.cidr, 0)) && tonumber(split("/", var.vpc.cidr)[1]) <= 20
    error_message = "vpc.cidr must be a valid IPv4 range of /20 or larger."
  }
  validation {
    condition     = contains(["shared", "dedicated"], var.vpc.nat_layout)
    error_message = "vpc.nat_layout must be shared or dedicated."
  }
  validation {
    condition     = length(var.vpc.availability_zones) >= 2
    error_message = "vpc.availability_zones needs at least two zones (EKS requires subnets in two)."
  }
}
