# AWS CodeConnections connection to the Git provider (ADR 11). Argo CD
# capabilities in this account and Region read private repos through it, so
# there is no token or deploy key to manage.
#
# Terraform creates the connection in PENDING state. A person must finish the
# handshake once in the AWS console (Developer Tools > Settings > Connections >
# "Update pending connection"), which installs/authorises the AWS Connector
# GitHub app for the organisation. Until then Argo CD cannot read the repo.
#
# The connection must be in the same Region as the EKS cluster that uses it.
resource "aws_codeconnections_connection" "this" {
  # Connection names are limited to 32 characters.
  name          = substr("${var.name}-${lower(var.provider_type)}", 0, 32)
  provider_type = var.provider_type
  tags          = var.tags
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  connection_id = element(split("/", aws_codeconnections_connection.this.arn), 1)
}
