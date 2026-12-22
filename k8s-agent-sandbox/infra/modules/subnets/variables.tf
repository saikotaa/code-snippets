variable "name" {
  description = "Name prefix, e.g. eks-sandbox-dev-001."
  type        = string
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "vpc_id" {
  description = "Landing-zone VPC (ADR 8)."
  type        = string
}

variable "igw_id" {
  description = "Landing-zone internet gateway; public tiers route through it."
  type        = string
}

variable "nat_gateway_ids" {
  description = "Map of zone => NAT gateway; private tiers route through the one in their zone."
  type        = map(string)
}

variable "azs" {
  description = "Zones to create subnets in, one subnet per tier per zone."
  type        = list(string)
}

variable "cidr" {
  description = "This stack's share of the VPC. Must sit inside the VPC and overlap no other subnet."
  type        = string
}

variable "tiers" {
  description = <<-EOT
    Map of tier name => settings. Each tier gets one block of var.cidr, split
    evenly across var.azs.
      offset:  which block of var.cidr (index at the given newbits)
      newbits: block size relative to var.cidr (1 = half, 2 = quarter, ...)
      public:  true routes 0.0.0.0/0 to the internet gateway, false to NAT
      tags:    extra subnet tags (e.g. kubernetes.io/role/elb)
  EOT
  type = map(object({
    offset  = number
    newbits = number
    public  = bool
    tags    = optional(map(string), {})
  }))
}
