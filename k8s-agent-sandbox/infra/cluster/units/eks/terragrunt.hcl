include "root" {
  path   = find_in_parent_folders("root.hcl")
  expose = true
}

terraform {
  source = "${dirname(find_in_parent_folders("root.hcl"))}//modules/eks"
}

dependency "subnets" {
  config_path = "../subnets"
  mock_outputs = {
    vpc_id     = "vpc-00000000000000000"
    subnet_ids = { public = ["subnet-00000000000000000"], private = ["subnet-00000000000000001", "subnet-00000000000000002"] }
  }
  mock_outputs_allowed_terraform_commands = ["init", "validate", "plan"]
}

# Merged explicitly so the dependency values extend, not replace, root.hcl inputs.
inputs = merge(include.root.inputs, {
  vpc_id     = dependency.subnets.outputs.vpc_id
  subnet_ids = dependency.subnets.outputs.subnet_ids
})
