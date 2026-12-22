output "subnet_ids" {
  description = "Map of tier => subnet ids, in var.azs order."
  value       = { for t in keys(var.tiers) : t => [for az in var.azs : aws_subnet.this["${t}-${az}"].id] }
}

output "subnet_cidrs" {
  description = "Map of tier => subnet ranges, in var.azs order."
  value       = { for t in keys(var.tiers) : t => [for az in var.azs : aws_subnet.this["${t}-${az}"].cidr_block] }
}

output "vpc_id" {
  value = var.vpc_id
}
