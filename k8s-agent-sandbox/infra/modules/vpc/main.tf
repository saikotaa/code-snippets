# The landing zone VPC (ADR 7). The only module that creates a VPC; the
# cluster stacks carve their own subnets out of it.
locals {
  azs = var.vpc.availability_zones

  # The landing zone keeps the first /24 of the VPC per zone for its own public
  # subnets (NAT gateways only). Consumer stacks plan their ranges outside the
  # first /20 (see docs/design/stacks.md, address plan).
  newbits      = 24 - tonumber(split("/", var.vpc.cidr)[1])
  public_cidrs = { for i, az in local.azs : az => cidrsubnet(var.vpc.cidr, local.newbits, i) }

  nat_zones = var.vpc.nat_layout == "shared" ? [local.azs[0]] : local.azs

  # One gateway id per zone in either layout, so consumers see the same shape.
  nat_gateway_ids = {
    for az in local.azs : az => aws_nat_gateway.this[var.vpc.nat_layout == "shared" ? local.azs[0] : az].id
  }
}

resource "aws_vpc" "this" {
  cidr_block           = var.vpc.cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = merge(var.tags, { Name = var.name })
}

# AWS creates a default security group that allows all traffic between its
# members; empty it so nothing relies on it by accident.
resource "aws_default_security_group" "this" {
  vpc_id = aws_vpc.this.id
  tags   = merge(var.tags, { Name = "${var.name}-default-unused" })
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = merge(var.tags, { Name = "${var.name}-igw" })
}

resource "aws_subnet" "public" {
  for_each                = local.public_cidrs
  vpc_id                  = aws_vpc.this.id
  availability_zone       = each.key
  cidr_block              = each.value
  map_public_ip_on_launch = false
  tags                    = merge(var.tags, { Name = "${var.name}-lz-public-${each.key}" })
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  tags   = merge(var.tags, { Name = "${var.name}-lz-public" })
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "public" {
  for_each       = aws_subnet.public
  subnet_id      = each.value.id
  route_table_id = aws_route_table.public.id
}

resource "aws_eip" "nat" {
  for_each = toset(local.nat_zones)
  domain   = "vpc"
  tags     = merge(var.tags, { Name = "${var.name}-nat-${each.key}" })
}

resource "aws_nat_gateway" "this" {
  for_each      = toset(local.nat_zones)
  allocation_id = aws_eip.nat[each.key].id
  subnet_id     = aws_subnet.public[each.key].id
  tags          = merge(var.tags, { Name = "${var.name}-nat-${each.key}" })

  depends_on = [aws_internet_gateway.this]
}
