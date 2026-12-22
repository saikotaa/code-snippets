output "node_group_name" {
  value = aws_eks_node_group.this.node_group_name
}

output "node_role_arn" {
  value = aws_iam_role.node.arn
}

output "instance_type" {
  value = var.instance_type
}

output "autoscaler_role_arn" {
  value = aws_iam_role.autoscaler.arn
}
