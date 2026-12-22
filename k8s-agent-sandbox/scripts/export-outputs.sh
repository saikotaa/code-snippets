#!/usr/bin/env bash
# Writes a deployment's unit outputs to <deployment>/outputs/<name>.outputs.hcl,
# the literals other stacks read (ADR 7). Commit the file after it changes.
#
#   scripts/export-outputs.sh infra/landing-zone/deployments/dev-sae1 landing-zone
set -euo pipefail

deployment="${1:?deployment directory}"
name="${2:?outputs name}"
target="$deployment/outputs/$name.outputs.hcl"

mkdir -p "$deployment/outputs"
{
  echo "# Outputs of $deployment, exported after apply. Generated: do not edit."
  terragrunt stack output --non-interactive --working-dir "$deployment"
} >"$target.tmp"
terragrunt hcl fmt --file "$target.tmp" >/dev/null 2>&1 || true
mv "$target.tmp" "$target"
echo "wrote $target"
