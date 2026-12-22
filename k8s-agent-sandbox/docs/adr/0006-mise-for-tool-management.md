# 6. Use mise for tool management

- Status: Accepted
- Date: 2026-11-10

## Context

The repo needs several CLIs at matching versions: Terraform, Terragrunt,
kubectl, Helm, AWS CLI, and helpers. Different versions across machines and
CI cause state and plan differences.

The reference uses [mise](https://mise.jdx.dev/):
`k8s-rancher/.mise.toml` pins `terraform`, `helm`, `kubectl`, `k9s`, `k3d`,
`just`, and `dotenvx`. mise also has `[tasks]` for repeatable commands.

## Decision

`mise.toml` at the repo root pins every tool to an exact version. Common
commands (plan/apply a deployment, register a cluster, lint) are `mise`
tasks.

- Terraform and Terragrunt versions in `mise.toml` must match the
  `terraform_version_constraint` / `terragrunt_version_constraint` in
  `root.hcl`.
- Commit `mise.lock` for checksum-pinned installs.

## Consequences

- Setup is `mise install`; CI uses the same versions.
- Upgrading a tool is a one-line reviewed change.
- `mise` replaces `just` as the task runner (the reference uses `justfile`),
  so there is one tool to learn.
