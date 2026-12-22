# The contract the cluster stacks read from
# deployments/<env>/outputs/landing-zone.outputs.hcl.

output "vpc_id" {
  value = aws_vpc.this.id
}

output "vpc_cidr" {
  value = aws_vpc.this.cidr_block
}

output "igw_id" {
  value = aws_internet_gateway.this.id
}

output "nat_gateway_ids" {
  description = "Map of zone => NAT gateway the zone's private subnets route through."
  value       = local.nat_gateway_ids
}

output "azs" {
  value = local.azs
}

output "reserved_cidrs" {
  description = "Ranges the landing zone uses itself; consumer stacks must not overlap them."
  value       = values(local.public_cidrs)
}
