output "cluster_name" {
  value = module.eks.cluster_name
}

output "cluster_arn" {
  value = module.eks.cluster_arn
}

output "cluster_endpoint" {
  value = module.eks.cluster_endpoint
}

output "cluster_certificate_authority_data" {
  value = module.eks.cluster_certificate_authority_data
}

output "oidc_provider_arn" {
  value = module.eks.oidc_provider_arn
}

output "cluster_primary_security_group_id" {
  description = "Security group EKS Auto Mode nodes use."
  value       = module.eks.cluster_primary_security_group_id
}

output "node_iam_role_name" {
  description = "Role of Auto Mode nodes; custom NodeClass objects reference it."
  value       = module.eks.node_iam_role_name
}

output "region" {
  value = data.aws_region.current.region
}

output "argocd_server_url" {
  description = "Argo CD UI/API endpoint (login through IAM Identity Center)."
  value       = module.argocd.argocd_server_url
}

output "argocd_namespace" {
  value = var.argocd.namespace
}

data "aws_region" "current" {}
