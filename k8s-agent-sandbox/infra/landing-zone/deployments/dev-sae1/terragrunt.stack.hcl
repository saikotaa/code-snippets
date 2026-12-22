# Landing zone for the dev account, sa-east-1 (ADR 8).
# Creates this project's own VPC.
locals {
  deployment = "dev-sae1"
  common = {
    account_id = "000000000000" # REPLACE: your AWS account id
    region     = "sa-east-1"
    name       = "eks-sandbox-dev"
    tags = {
      Project   = "eks-agent-sandbox"
      Env       = "dev"
      Stack     = "landing-zone"
      ManagedBy = "terragrunt"
    }
  }
}

unit "vpc" {
  source = "../../units/vpc"
  path   = "vpc"
  values = {
    common    = local.common
    state_key = "landing-zone/${local.deployment}/vpc"
    inputs = {
      vpc = {
        # Address plan: docs/design/stacks.md §3.1. Confirm free in the account
        # (aws ec2 describe-vpcs) before the first apply.
        cidr               = "10.60.0.0/16"
        availability_zones = ["sa-east-1a", "sa-east-1b", "sa-east-1c"]
        nat_layout         = "shared"
      }
    }
  }
}

# Git provider connection shared by every cluster's Argo CD in this account
# and Region (ADR 11). After the first apply, finish the handshake in the AWS
# console; see infra/modules/git-connection/main.tf.
unit "git_connection" {
  source = "../../units/git-connection"
  path   = "git-connection"
  values = {
    common    = local.common
    state_key = "landing-zone/${local.deployment}/git-connection"
    inputs = {
      provider_type = "GitHub"
    }
  }
}
