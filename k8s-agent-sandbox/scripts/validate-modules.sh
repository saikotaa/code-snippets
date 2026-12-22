#!/usr/bin/env bash
# terraform init (no backend) + validate for every module. Makes no AWS calls.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../infra/modules"
for m in */; do
  echo "== ${m%/}"
  (cd "$m" && terraform init -backend=false -input=false >/dev/null && terraform validate)
done
