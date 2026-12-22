include "root" {
  path   = find_in_parent_folders("root.hcl")
  expose = true
}

terraform {
  source = "${dirname(find_in_parent_folders("root.hcl"))}//modules/kvm-nodes"
}

dependency "eks" {
  config_path = "../eks"
  mock_outputs = {
    cluster_name = "mock-cluster"
  }
  mock_outputs_allowed_terraform_commands = ["init", "validate", "plan"]
}

dependency "subnets" {
  config_path = "../subnets"
  mock_outputs = {
    subnet_ids = { private = ["subnet-00000000000000001", "subnet-00000000000000002"] }
  }
  mock_outputs_allowed_terraform_commands = ["init", "validate", "plan"]
}

# Merged explicitly so the dependency values extend, not replace, root.hcl inputs.
inputs = merge(include.root.inputs, {
  cluster_name = dependency.eks.outputs.cluster_name
  subnet_ids   = dependency.subnets.outputs.subnet_ids["private"]
})
