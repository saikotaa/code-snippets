#!/usr/bin/env bash
# The parts of the OpenSandbox installation that cannot live in Git. Argo CD
# delivers everything else (argocd/apps/rustfs.yaml, opensandbox.yaml,
# opensandbox-pools.yaml).
#
#   scripts/opensandbox-install.sh render                         # write manifests/opensandbox/resources/firecracker-runtime.yaml from the chart
#   scripts/opensandbox-install.sh bootstrap <cluster deployment> # namespaces and Secrets: keys and store credentials
#   scripts/opensandbox-install.sh forward   <cluster deployment> # serve the API on 127.0.0.1:18090, the gateway on 18091 and a read-only Kubernetes proxy on 18093
#   scripts/opensandbox-install.sh template  <cluster deployment> # build the Python template; prints its id
#   scripts/opensandbox-install.sh env       <cluster deployment> # print OPEN_SANDBOX_* settings for a local client
#   scripts/opensandbox-install.sh status    <cluster deployment> # pods, pool, templates, nodes
#
# Order: bootstrap, commit and push (Argo CD syncs), forward, template.
#
# bootstrap is safe to run again: it keeps every Secret that exists. Keys are
# generated here and stay in the cluster; nothing is written to the repository.
#
# render needs no cluster: run it after a change of OPENSANDBOX_VERSION or of
# manifests/opensandbox/values.yaml, then commit.
#
# Needs: aws, kubectl, jq, openssl, go (1.25 or later, for bootstrap), uv (for template),
# helm and python3 with PyYAML (for render).
# openssl is used for random bytes only, which every version has.
set -euo pipefail

OPENSANDBOX_VERSION="${OPENSANDBOX_VERSION:-release-1.2.0}"
# fast-sandbox at the commit this OpenSandbox release builds against
# (manifests/third-party/fast-sandbox.commit in the OpenSandbox repository).
FAST_SANDBOX_COMMIT="${FAST_SANDBOX_COMMIT:-4c389ae1b0e3823d59eee2ade4fba36682984590}"
API_PORT="${API_PORT:-18090}"
GATEWAY_PORT="${GATEWAY_PORT:-18091}"
KUBE_PORT="${KUBE_PORT:-18093}"

# This project's folder, which may be a subfolder of the Git repository.
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fsb="$repo_root/.cache/fast-sandbox"

system_ns=opensandbox-system
data_ns=opensandbox-dataplane
store_ns=rustfs
store_host=rustfs-svc.rustfs.svc:9000
store_endpoint="http://$store_host"
bucket=sandbox-images

mode="${1:?render | bootstrap | forward | template | env | status}"

if [[ "$mode" == "render" ]]; then
  # The chart's node agent (DaemonSet firecracker-runtime) mounts the host
  # file /etc/hostname. Bottlerocket, the system on EKS Auto Mode nodes, has
  # no such file and does not let a pod create one. The chart has no setting
  # for it, so the agent is switched off in the chart
  # (fast-sandbox.runtime.enabled: false) and delivered from this file
  # instead: the chart's own output for the agent, with one change. An init
  # container writes the node's name to a file in the pod, and the agent
  # reads that as /etc/hostname.
  osb="$repo_root/.cache/OpenSandbox"
  if [[ ! -d "$osb/.git" ]]; then
    git clone --quiet --depth 1 --branch "$OPENSANDBOX_VERSION" https://github.com/opensandbox-group/OpenSandbox.git "$osb"
  fi
  git -C "$osb" fetch --quiet --depth 1 origin tag "$OPENSANDBOX_VERSION"
  git -C "$osb" checkout --quiet "$OPENSANDBOX_VERSION"
  chart="$osb/manifests/charts/opensandbox"
  values="$repo_root/manifests/opensandbox/values.yaml"
  out="$repo_root/manifests/opensandbox/resources/firecracker-runtime.yaml"
  mkdir -p "$(dirname "$out")"
  helm dependency build "$chart" >/dev/null
  on=$(mktemp); off=$(mktemp)
  helm template opensandbox "$chart" -n opensandbox-system -f "$values" --set fast-sandbox.runtime.enabled=true > "$on"
  helm template opensandbox "$chart" -n opensandbox-system -f "$values" --set fast-sandbox.runtime.enabled=false > "$off"
  python3 - "$on" "$off" "$OPENSANDBOX_VERSION" > "$out" <<'PY'
import sys, yaml

def load(path):
    docs = [d for d in yaml.safe_load_all(open(path)) if d]
    return {(d["kind"], d["metadata"].get("namespace", ""), d["metadata"]["name"]): d for d in docs}

on, off = load(sys.argv[1]), load(sys.argv[2])
# What the chart adds for the node agent: everything that goes away when it is off.
agent = [doc for key, doc in on.items() if key not in off]
kinds = sorted(d["kind"] for d in agent)
expected = ["ClusterRole", "ClusterRoleBinding", "ConfigMap", "DaemonSet", "Service", "ServiceAccount"]
if kinds != expected:
    sys.exit(f"the chart's node agent objects changed: {kinds}; review scripts/opensandbox-install.sh render")

ds = next(d for d in agent if d["kind"] == "DaemonSet")
spec = ds["spec"]["template"]["spec"]
volume = next(v for v in spec["volumes"] if v["name"] == "node-hostname")
if volume.get("hostPath", {}).get("path") != "/etc/hostname":
    sys.exit("the chart no longer mounts the host's /etc/hostname; the patch may not be needed any more")
volume.pop("hostPath")
volume["emptyDir"] = {}
mounted = 0
for container in spec["containers"]:
    for mount in container.get("volumeMounts", []):
        if mount["name"] == "node-hostname":
            mount["subPath"] = "hostname"
            mounted += 1
if mounted != 1:
    sys.exit(f"expected one container to mount node-hostname, found {mounted}")
spec.setdefault("initContainers", []).insert(0, {
    "name": "node-hostname",
    "image": "public.ecr.aws/docker/library/busybox:1.37",
    "command": ["sh", "-c", 'printf "%s\n" "$NODE_NAME" > /work/hostname'],
    "env": [{"name": "NODE_NAME", "valueFrom": {"fieldRef": {"fieldPath": "spec.nodeName"}}}],
    "volumeMounts": [{"name": "node-hostname", "mountPath": "/work"}],
    "resources": {"requests": {"cpu": "10m", "memory": "16Mi"}, "limits": {"memory": "32Mi"}},
})

order = {k: i for i, k in enumerate(["ServiceAccount", "ClusterRole", "ClusterRoleBinding", "ConfigMap", "Service", "DaemonSet"])}
agent.sort(key=lambda d: order[d["kind"]])
print(f"# Generated by scripts/opensandbox-install.sh render from OpenSandbox {sys.argv[3]}")
print("# (chart fast-sandbox, node agent only) and manifests/opensandbox/values.yaml.")
print("# Do not edit: change the values or the script and render again.")
print("#")
print("# One change against the chart: /etc/hostname comes from an init container,")
print("# not from the host. Bottlerocket has no /etc/hostname. See the script.")
print(yaml.safe_dump_all(agent, sort_keys=False), end="")
PY
  rm -f "$on" "$off"
  echo "wrote $out"
  exit 0
fi

deployment="${2:-}"
[[ -n "$deployment" ]] || { echo "usage: $0 $mode <cluster deployment directory>" >&2; exit 2; }

outputs=$(terragrunt stack output --non-interactive --format json --working-dir "$deployment")
cluster=$(jq -r '.eks.cluster_name' <<<"$outputs")
region=$(jq -r '.eks.region' <<<"$outputs")

kubeconfig=$(mktemp)
workdir=$(mktemp -d)
pids=()
cleanup() {
  for pid in "${pids[@]:-}"; do [[ -n "$pid" ]] && kill "$pid" 2>/dev/null || true; done
  rm -rf "$kubeconfig" "$workdir"
}
trap cleanup EXIT
aws eks update-kubeconfig --name "$cluster" --region "$region" --kubeconfig "$kubeconfig" >/dev/null
export KUBECONFIG="$kubeconfig"

has_secret() { kubectl -n "$1" get secret "$2" >/dev/null 2>&1; }
secret_value() { kubectl -n "$1" get secret "$2" -o "jsonpath={.data.$3}" | base64 --decode; }
random_key() { openssl rand -hex "${1:-24}"; }

# Forwards a Service port and waits until it answers.
forward() { # namespace service local:remote
  kubectl -n "$1" port-forward --address 127.0.0.1 "svc/$2" "$3" >/dev/null 2>&1 &
  pids+=("$!")
  local port="${3%%:*}"
  for _ in $(seq 1 30); do
    if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "port-forward to $1/$2 did not come up on $port" >&2
  return 1
}

api_key() { secret_value "$system_ns" opensandbox-api-key api-key; }

case "$mode" in
  bootstrap)
    for ns in "$store_ns" "$system_ns" "$data_ns"; do
      kubectl create namespace "$ns" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    done

    # 1. Object store credentials. RustFS reads them from this Secret.
    if has_secret "$store_ns" rustfs-credentials; then
      echo "kept    $store_ns/rustfs-credentials"
    else
      kubectl -n "$store_ns" create secret generic rustfs-credentials \
        --from-literal=RUSTFS_ACCESS_KEY="opensandbox-$(random_key 4)" \
        --from-literal=RUSTFS_SECRET_KEY="$(random_key 24)" >/dev/null
      echo "created $store_ns/rustfs-credentials"
    fi
    access_key=$(secret_value "$store_ns" rustfs-credentials RUSTFS_ACCESS_KEY)
    secret_key=$(secret_value "$store_ns" rustfs-credentials RUSTFS_SECRET_KEY)

    # 2. The same credentials, in the three shapes Fast Sandbox reads them.
    # They are always written again, so they follow the store's Secret.

    # For template builds (the builder pod publishes the golden image).
    kubectl -n "$data_ns" create secret generic sandbox-oss-credentials \
      --from-literal=accessKeyId="$access_key" \
      --from-literal=secretAccessKey="$secret_key" \
      --from-literal=endpoint="$store_endpoint" \
      --from-literal=region=us-east-1 \
      --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    echo "applied $data_ns/sandbox-oss-credentials"

    # For the node agent (pulls images; the write pair publishes checkpoints).
    # The file is compiled by fast-sandbox's own code, at the pinned commit.
    if [[ ! -d "$fsb/.git" ]]; then
      git clone --quiet https://github.com/opensandbox-group/fast-sandbox.git "$fsb"
    fi
    git -C "$fsb" fetch --quiet origin "$FAST_SANDBOX_COMMIT" 2>/dev/null || git -C "$fsb" fetch --quiet origin
    git -C "$fsb" checkout --quiet "$FAST_SANDBOX_COMMIT"
    mkdir -p "$fsb/.registry-gen"
    cat > "$fsb/.registry-gen/main.go" <<'GO'
package main

import (
	"fmt"
	"os"

	"fast-sandbox/internal/registryconfig"
)

// Reads host, endpoint, access key and secret key from the environment, so
// that no key appears in a process list.
func main() {
	credential := registryconfig.Credential{
		Host:          os.Getenv("STORE_HOST"),
		Endpoint:      os.Getenv("STORE_ENDPOINT"),
		Username:      os.Getenv("STORE_ACCESS_KEY"),
		Password:      os.Getenv("STORE_SECRET_KEY"),
		WriteUsername: os.Getenv("STORE_ACCESS_KEY"),
		WritePassword: os.Getenv("STORE_SECRET_KEY"),
	}
	compiled, err := registryconfig.NewCompiled([]registryconfig.Credential{credential})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	payload, err := compiled.Marshal()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Stdout.Write(payload)
}
GO
    (cd "$fsb" && STORE_HOST="$store_host" STORE_ENDPOINT="$store_endpoint" \
      STORE_ACCESS_KEY="$access_key" STORE_SECRET_KEY="$secret_key" \
      go run ./.registry-gen) > "$workdir/registry.json"
    jq -e '.credentials[0].writeUsername' "$workdir/registry.json" >/dev/null \
      || { echo "compiled registry.json has no write credential" >&2; exit 1; }
    kubectl -n "$system_ns" create secret generic fast-sandbox-agent-registry \
      --from-file=registry.json="$workdir/registry.json" \
      --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    echo "applied $system_ns/fast-sandbox-agent-registry"

    # For the fastlet pods of a pool.
    kubectl -n "$data_ns" create secret docker-registry registry-rustfs \
      --docker-server="$store_host" --docker-username="$access_key" --docker-password="$secret_key" \
      --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    kubectl -n "$data_ns" create configmap fast-sandbox-registry \
      --from-literal="registries.yaml=registries:
  - host: $store_host
    secretRef:
      name: registry-rustfs
" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    echo "applied $data_ns/registry-rustfs and configmap fast-sandbox-registry"

    # 3. API key: every call to the server carries it.
    if has_secret "$system_ns" opensandbox-api-key; then
      echo "kept    $system_ns/opensandbox-api-key"
    else
      kubectl -n "$system_ns" create secret generic opensandbox-api-key \
        --from-literal=api-key="$(random_key 32)" >/dev/null
      echo "created $system_ns/opensandbox-api-key"
    fi

    # 4. Key ring shared by the server (signs sandbox addresses) and the
    #    gateway (checks them). HMAC-SHA256; "a" is the key's name.
    if has_secret "$system_ns" opensandbox-secure-access; then
      echo "kept    $system_ns/opensandbox-secure-access"
    else
      kubectl -n "$system_ns" create secret generic opensandbox-secure-access \
        --from-literal=keys="a=$(openssl rand -base64 32 | tr -d '\n')" \
        --from-literal=active-key=a >/dev/null
      echo "created $system_ns/opensandbox-secure-access"
    fi

    # 5. Ed25519 pair for the Fast Sandbox controller's route signing. The
    #    chart's default is a published development key.
    if has_secret "$system_ns" fast-sandbox-route-keys; then
      echo "kept    $system_ns/fast-sandbox-route-keys"
    else
      # Made with Go, not openssl: the openssl that ships with macOS
      # (LibreSSL) has no Ed25519. Prints the 32-byte seed, then the public key.
      mkdir -p "$workdir/routekeys"
      cat > "$workdir/routekeys/main.go" <<'GO'
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"os"
)

func main() {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(base64.StdEncoding.EncodeToString(private.Seed()))
	fmt.Println(base64.StdEncoding.EncodeToString(public))
}
GO
      route_keys=$(go run "$workdir/routekeys/main.go")
      private=$(sed -n 1p <<<"$route_keys")
      public=$(sed -n 2p <<<"$route_keys")
      [[ ${#private} -eq 44 && ${#public} -eq 44 ]] || { echo "route key generation failed" >&2; exit 1; }
      kubectl -n "$system_ns" create secret generic fast-sandbox-route-keys \
        --from-literal=private-key="$private" --from-literal=public-key="$public" >/dev/null
      echo "created $system_ns/fast-sandbox-route-keys"
    fi

    echo
    echo "Next: commit and push so that Argo CD syncs rustfs, opensandbox and opensandbox-pools."
    ;;

  forward)
    forward "$system_ns" opensandbox-server "$API_PORT:80"
    forward "$system_ns" opensandbox-ingress-gateway "$GATEWAY_PORT:80"
    # The Kubernetes API, read-only and only for what tells where a sandbox
    # runs: Fast Sandbox's own records, the pods of the data plane, and nodes.
    # OpenSandbox's API does not say which pod and node hold a sandbox. The
    # proxy uses this login; a client of it needs no credentials.
    kubectl proxy --address 127.0.0.1 --port "$KUBE_PORT" \
      --accept-paths "^/apis/sandbox\.fast\.io/v1alpha2/namespaces/$data_ns/(sandboxes|sandboxpools)(/[^/]+)?\$|^/api/v1/namespaces/$data_ns/pods(/[^/]+)?\$|^/api/v1/nodes(/[^/]+)?\$" \
      --reject-methods '^(POST|PUT|PATCH|DELETE)$' >/dev/null 2>&1 &
    pids+=("$!")
    echo "OpenSandbox API:     http://127.0.0.1:$API_PORT"
    echo "OpenSandbox gateway: http://127.0.0.1:$GATEWAY_PORT   (sandbox ports; must match server.gateway.host in manifests/opensandbox/values.yaml)"
    echo "Kubernetes, read-only: http://127.0.0.1:$KUBE_PORT   (which pod and node a sandbox is on)"
    echo "Settings for a client: scripts/opensandbox-install.sh env $deployment"
    echo "Ctrl-C stops all three."
    wait
    ;;

  env)
    # Printed for `eval` or a .dev.vars file. The key is a secret: do not commit it.
    echo "OPEN_SANDBOX_DOMAIN=127.0.0.1:$API_PORT"
    echo "OPEN_SANDBOX_API_KEY=$(api_key)"
    ;;

  template)
    # The golden image for the `python` pool: Linux with Python, booted once in
    # a microVM and snapshotted, so that a sandbox starts from memory.
    #
    # The image must contain `nc` (netcat): the guest's init uses it and stops
    # with "nc_missing" without it. The Debian-based python images have none;
    # the Alpine one has BusyBox's.
    #
    # Disk and memory are 4 Gi each on purpose. A pause writes the root disk
    # and the memory as one object each, and RustFS refuses an object above
    # its size limit (about 5 Gi): with a 10 Gi disk every pause failed with
    # EntityTooLarge.
    image="${TEMPLATE_IMAGE:-docker.io/library/python:3.13-alpine}"
    forward "$system_ns" opensandbox-server "$API_PORT:80"
    osb() {
      OPEN_SANDBOX_DOMAIN="127.0.0.1:$API_PORT" OPEN_SANDBOX_API_KEY="$(api_key)" \
        uvx --from opensandbox-cli osb "$@"
    }
    created=$(osb template create \
      --image "$image" \
      --publish "s3://$bucket/publish" \
      --format native \
      --resource cpu=2 --resource memory=4Gi --resource disk="${TEMPLATE_DISK:-4Gi}" \
      --warmup-seconds 15 \
      --metadata origin=eks-agent-sandbox \
      -o json)
    template_id=$(jq -r '.template_id' <<<"$created")
    [[ -n "$template_id" && "$template_id" != null ]] || { echo "no template id in: $created" >&2; exit 1; }
    echo "template $template_id: building from $image (a few minutes)"
    for _ in $(seq 1 90); do
      phase=$(kubectl -n "$data_ns" get sandboxtemplates.sandbox.fast.io "$template_id" -o jsonpath='{.status.phase}' 2>/dev/null || true)
      echo "  phase: ${phase:-unknown}"
      case "$phase" in
        Succeeded) echo "template id: $template_id"; exit 0 ;;
        Failed)
          echo "template $template_id failed. Last lines of its build:" >&2
          kubectl -n "$data_ns" logs "$template_id-build-1" --tail=200 2>/dev/null \
            | grep -E "failed|FAILED|_missing|Error|panic" | tail -8 | cut -c1-400 >&2
          exit 1 ;;
      esac
      sleep 10
    done
    echo "template $template_id did not finish in 15 minutes" >&2
    exit 1
    ;;

  status)
    echo "== nodes"
    kubectl get nodes -l opensandbox.io/node-pool=fast-sandbox -L node.kubernetes.io/instance-type,karpenter.sh/capacity-type,fast-sandbox.io/firecracker-node
    echo "== $store_ns"; kubectl -n "$store_ns" get pods,pvc
    echo "== $system_ns"; kubectl -n "$system_ns" get pods -o wide
    echo "== $data_ns"; kubectl -n "$data_ns" get pods,sandboxpools.sandbox.fast.io,sandboxtemplates.sandbox.fast.io,sandboxes.sandbox.fast.io 2>&1
    ;;

  *)
    echo "unknown mode: $mode" >&2
    exit 2
    ;;
esac
