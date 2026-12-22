# Carves tiered subnets for one stack out of the landing-zone VPC (ADR 7).
# One block per tier, one subnet per
# zone inside it, with plan-time checks that the range fits the VPC and does
# not overlap anything already there.
locals {
  # Each tier's block is split into 4 so up to 4 zones fit; extra slots stay free.
  zone_bits = 2

  subnets = {
    for pair in setproduct(keys(var.tiers), range(length(var.azs))) :
    "${pair[0]}-${var.azs[pair[1]]}" => {
      tier = pair[0]
      az   = var.azs[pair[1]]
      cidr = cidrsubnet(
        cidrsubnet(var.cidr, var.tiers[pair[0]].newbits, var.tiers[pair[0]].offset),
        local.zone_bits,
        pair[1],
      )
    }
  }

  # IPv4 ranges as [first, last] integers to check containment and overlap.
  to_range = {
    for name, cidr in merge(
      { stack = var.cidr },
      { for i, c in local.vpc_cidrs : "vpc-${i}" => c },
      { for id, s in data.aws_subnet.existing : id => s.cidr_block },
    ) :
    name => [
      sum([for i, o in split(".", cidrhost(cidr, 0)) : tonumber(o) * pow(256, 3 - i)]),
      sum([for i, o in split(".", cidrhost(cidr, 0)) : tonumber(o) * pow(256, 3 - i)]) + pow(2, 32 - tonumber(split("/", cidr)[1])) - 1,
    ]
  }

  vpc_cidrs = [for a in data.aws_vpc.this.cidr_block_associations : a.cidr_block if a.state == "associated"]

  inside_vpc = anytrue([
    for i in range(length(local.vpc_cidrs)) :
    local.to_range.stack[0] >= local.to_range["vpc-${i}"][0] && local.to_range.stack[1] <= local.to_range["vpc-${i}"][1]
  ])

  # Subnets this module already owns are excluded so re-plans pass.
  own_cidrs = toset([for s in local.subnets : s.cidr])
  overlapping = [
    for id, s in data.aws_subnet.existing : id
    if !contains(local.own_cidrs, s.cidr_block) &&
    local.to_range[id][0] <= local.to_range.stack[1] && local.to_range.stack[0] <= local.to_range[id][1]
  ]
}

data "aws_vpc" "this" {
  id = var.vpc_id
}

data "aws_subnets" "existing" {
  filter {
    name   = "vpc-id"
    values = [var.vpc_id]
  }
}

data "aws_subnet" "existing" {
  for_each = toset(data.aws_subnets.existing.ids)
  id       = each.value
}

resource "terraform_data" "range_checks" {
  lifecycle {
    precondition {
      condition     = local.inside_vpc
      error_message = "cidr ${var.cidr} is not inside VPC ${var.vpc_id} (${join(", ", local.vpc_cidrs)})."
    }
    precondition {
      condition     = length(local.overlapping) == 0
      error_message = "cidr ${var.cidr} overlaps existing subnets: ${join(", ", local.overlapping)}."
    }
    precondition {
      condition     = alltrue([for az in var.azs : contains(keys(var.nat_gateway_ids), az)])
      error_message = "nat_gateway_ids has no gateway for some zone in azs."
    }
  }
}

resource "aws_subnet" "this" {
  for_each          = local.subnets
  vpc_id            = var.vpc_id
  availability_zone = each.value.az
  cidr_block        = each.value.cidr
  tags = merge(var.tags, var.tiers[each.value.tier].tags, {
    Name = "${var.name}-${each.value.tier}-${each.value.az}"
    Tier = each.value.tier
  })

  depends_on = [terraform_data.range_checks]
}

# Public tiers share one route table to the internet gateway.
resource "aws_route_table" "public" {
  count  = anytrue([for t in values(var.tiers) : t.public]) ? 1 : 0
  vpc_id = var.vpc_id
  tags   = merge(var.tags, { Name = "${var.name}-public" })
}

resource "aws_route" "public_internet" {
  count                  = length(aws_route_table.public)
  route_table_id         = aws_route_table.public[0].id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = var.igw_id
}

# Private tiers get one route table per zone to that zone's NAT gateway.
resource "aws_route_table" "private" {
  for_each = anytrue([for t in values(var.tiers) : !t.public]) ? toset(var.azs) : toset([])
  vpc_id   = var.vpc_id
  tags     = merge(var.tags, { Name = "${var.name}-private-${each.key}" })
}

resource "aws_route" "private_nat" {
  for_each               = aws_route_table.private
  route_table_id         = each.value.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = var.nat_gateway_ids[each.key]
}

resource "aws_route_table_association" "this" {
  for_each       = local.subnets
  subnet_id      = aws_subnet.this[each.key].id
  route_table_id = var.tiers[each.value.tier].public ? aws_route_table.public[0].id : aws_route_table.private[each.value.az].id
}
