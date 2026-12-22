# Included by every unit through `include "root"`. A unit's own terragrunt.hcl
# holds only its module source, its dependencies, and its inputs.
#
# Keep these pins equal to mise.toml.
terraform_version_constraint  = "= 1.17.0"
terragrunt_version_constraint = "= 1.1.3"

locals {
  # The deployment's stack writes each unit's values beside its terragrunt.hcl.
  # An included file cannot see `values` itself, so read the file.
  values = jsondecode(read_tfvars_file("${get_original_terragrunt_dir()}/terragrunt.values.hcl"))

  # account_id and region are inputs of every deployment (ADR 8).
  common = local.values.common
}

# Units wrap modules from infra/modules, so the provider is generated here.
# allowed_account_ids makes any run with credentials for another account fail
# before it changes anything.
generate "provider" {
  path      = "provider.tf"
  if_exists = "overwrite_terragrunt"
  contents  = <<-EOF
    provider "aws" {
      region              = "${local.common.region}"
      allowed_account_ids = ["${local.common.account_id}"]
      default_tags {
        tags = ${jsonencode(local.common.tags)}
      }
    }
  EOF
}

remote_state {
  backend = "s3"
  generate = {
    path      = "backend.tf"
    if_exists = "overwrite_terragrunt"
  }
  config = {
    bucket       = "eks-agent-sandbox-tfstate-${local.common.account_id}-${local.common.region}"
    key          = "${local.values.state_key}/terraform.tfstate"
    region       = local.common.region
    encrypt      = true
    use_lockfile = true
  }
}

terraform {
  exclude_from_copy = ["**/.terragrunt-stack/**", "**/.terragrunt-cache/**", "**/.terraform/**"]

  # A clean apply must leave a clean plan.
  after_hook "plan_after_apply" {
    commands     = ["apply"]
    run_on_error = false
    execute      = ["terraform", "plan", "-input=false", "-detailed-exitcode"]
  }
}

inputs = merge(
  {
    name = local.common.name
    tags = local.common.tags
  },
  local.values.inputs,
)
