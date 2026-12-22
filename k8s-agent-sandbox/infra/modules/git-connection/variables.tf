variable "name" {
  description = "Name prefix; the connection is named <name>-<provider>."
  type        = string
}

variable "tags" {
  type    = map(string)
  default = {}
}

variable "provider_type" {
  description = "Git provider: GitHub, GitLab, or Bitbucket."
  type        = string
  default     = "GitHub"
}
