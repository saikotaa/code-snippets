#!/usr/bin/env bash
# One-time Argo CD setup for a cluster (ADR 11). Terraform creates the Argo CD
# EKS Capability; this adds the two Kubernetes objects it needs to start
# delivering from Git:
#   1. a cluster Secret registering this EKS cluster with Argo CD as "local"
#   2. the root Application (argocd/bootstrap)
#
#   scripts/argocd-bootstrap.sh infra/cluster/deployments/dev-sae1-001
#
# Safe to re-run. Needs AWS credentials with an EKS access entry on the cluster.
set -euo pipefail

deployment="${1:?cluster deployment directory}"
# This project's folder, which may be a subfolder of the Git repository.
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

outputs=$(terragrunt stack output --non-interactive --format json --working-dir "$deployment")
name=$(jq -r '.eks.cluster_name' <<<"$outputs")
arn=$(jq -r '.eks.cluster_arn' <<<"$outputs")
region=$(jq -r '.eks.region' <<<"$outputs")
namespace=$(jq -r '.eks.argocd_namespace' <<<"$outputs")
[[ "$name" != "null" && -n "$name" ]] || { echo "no eks outputs in $deployment; apply it first" >&2; exit 1; }

kubeconfig=$(mktemp)
trap 'rm -f "$kubeconfig"' EXIT
aws eks update-kubeconfig --name "$name" --region "$region" --kubeconfig "$kubeconfig" >/dev/null
export KUBECONFIG="$kubeconfig"

# The managed Argo CD runs outside the cluster and addresses it by ARN.
kubectl apply -f - <<YAML
apiVersion: v1
kind: Secret
metadata:
  name: local-cluster
  namespace: $namespace
  labels:
    argocd.argoproj.io/secret-type: cluster
stringData:
  name: local
  server: $arn
  project: default
YAML

kubectl apply -n "$namespace" -f "$repo_root/argocd/bootstrap"
echo "Argo CD bootstrapped on $name. UI: $(jq -r '.eks.argocd_server_url' <<<"$outputs")"
