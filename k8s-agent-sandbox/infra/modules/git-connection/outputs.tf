output "arn" {
  value = aws_codeconnections_connection.this.arn
}

output "status" {
  description = "PENDING until the console handshake is done, then AVAILABLE."
  value       = aws_codeconnections_connection.this.connection_status
}

output "repo_url_prefix" {
  description = "Argo CD repoURL for a repo is <prefix>/<owner>/<repo>.git"
  value       = "https://codeconnections.${data.aws_region.current.region}.amazonaws.com/git-http/${data.aws_caller_identity.current.account_id}/${data.aws_region.current.region}/${local.connection_id}"
}
