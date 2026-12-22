# Agent Substrate (ATE) on our EKS setup: review

Sources, read 2026-11-10:

- https://ate.dev/docs/concepts/architecture/
- Source repo `agent-substrate/substrate` (Apache-2.0, release `v1.0.0`):
  `manifests/ate-install/`, `hack/create-kind-cluster.sh`,
  `cmd/atecontroller/.../workerpool_apply.go`, `docs/reference/sandbox-classes.md`,
  `docs/guides/{operator-install,postgres,node-storage}.md`
- Kubernetes `versioned_feature_list.yaml` (release-1.37)

Nothing here was tested on a cluster. Items marked **verify** need a real run.

## 1. What ATE is

A runtime that packs many mostly-idle sandboxed "actors" (agents) onto a
small set of pre-started worker pods. Idle actors are suspended to a snapshot
(memory + rootfs + volumes); a request resumes them on any free worker in
well under a second. Kubernetes only provisions workers; ATE's own control
plane does the per-actor scheduling.

```
client ──► atenet-router (Envoy + ext_proc) ──► ate-api-server ──► PostgreSQL
                 │   mTLS CONNECT :8443              │ gRPC            (actors, workers)
                 ▼                                   ▼
        worker pod (ateworker + atunnel)  ◄──── atelet (DaemonSet, per node)
          gVisor runsc  or  Kata microVM            │ objectstore-plugin sidecar
                 │ egress                           ▼
                 ▼                           object storage (S3 / GCS): snapshots
          atenet-egress (policy, credential injection)
```

| Component | Kind | Role |
|---|---|---|
| `ate-api-server` | Deployment | gRPC API, scheduler, suspend/resume workflows, authn (mTLS + OIDC), authz (embedded OpenFGA). State in PostgreSQL. |
| `atecontroller` | Deployment | Reconciles `WorkerPool` CRDs into Deployments of worker pods. |
| `atelet` | DaemonSet | Per-node supervisor: restores/checkpoints actors in local workers, node-local snapshot and sandbox-binary cache under `/var/lib/ate`. |
| `ateworker-gvisor` / `ateworker-microvm` | worker pod image | Runs the sandbox; hosts `atunnel` (mTLS tunnel endpoint on 8443). |
| `atenet-router` | Deployment | Envoy ingress; resumes the target actor (`ate-target-actor: <atespace>/<actor>` header), then tunnels to its worker. |
| `atenet-egress` | Deployment | Outbound policy and credential injection; no secrets inside the sandbox. |
| `pod-certificate-controller` | Deployment | Signs pod certificates used for all component-to-component mTLS and for Postgres login. |
| `ate-idp-server` | Deployment | Identity provider for actor JWTs. |
| PostgreSQL | bundled StatefulSet or BYO | Actor/worker records. |
| Object storage | S3 or GCS | Durable snapshots, via the `objectstore-plugin` sidecar. |

Resources: `WorkerPool` and `SandboxConfig` are Kubernetes CRDs.
`ActorTemplate`, `Actor`, `Worker` are **not** Kubernetes objects; they live in
Postgres and are managed with `kubectl ate` / gRPC.

## 2. Requirements against our setup

| # | ATE needs | Our setup now | Fit |
|---|---|---|---|
| 1 | Kubernetes feature gates `PodCertificateRequest`, `ClusterTrustBundle`, `ClusterTrustBundleProjection`. Alpha/beta and **off by default through 1.36; GA and on by default in 1.37.** | EKS **1.37** (ADR 10). EKS does not let us set control-plane feature gates, so 1.36 would not work. | OK on 1.37. |
| 2 | Rancher able to manage the cluster version | Rancher 2.15.3; its chart requires Kubernetes `< 1.37` for the Rancher server's own cluster. Imported-cluster support for 1.37 is not confirmed. | **Verify at registration** (ADR 10). |
| 3 | Worker pods: unprivileged but with `SYS_ADMIN`, `NET_ADMIN` (+ others), seccomp `Unconfined`, AppArmor `Unconfined`, `hostPath /var/lib/ate` | EKS Auto Mode nodes: AWS-managed Bottlerocket, SELinux enforcing, no host access | **Verify.** Kubernetes allows these pod settings, but gVisor/`runsc` under Bottlerocket's SELinux policy is unproven. |
| 4 | `atelet` DaemonSet: root, `hostPath` `/var/lib/ate`, `/var/lib/kubelet/plugins`, `/var/lib/kubelet/device-plugins`, `/dev`; registers a kubelet device plugin (`ate.dev/kvm`) | Auto Mode | **Verify.** Bottlerocket has `/var` writable; device-plugin socket path is standard. The manifest also mounts GKE-only paths (`/home/kubernetes/bin`, `/etc/srv/kubernetes/cri_auth_config.yaml`) that need an EKS overlay. |
| 5 | Sandbox class `gvisor`: "standard Linux node" | Auto Mode general-purpose pool | Likely OK, subject to #3. |
| 6 | Sandbox class `microvm`: node with `/dev/kvm` (Kata + Cloud Hypervisor) | Auto Mode picks standard virtualized instances | **Not available** unless nodes are bare-metal (`*.metal`) or nested-virt instance types. Needs a custom NodePool restricted to those, or a non-Auto node group. |
| 7 | Snapshot storage: S3 via `objectstore-plugin` (`ATE_STORAGE_BACKEND=s3` + `AWS_*`) | none | **To build:** S3 bucket + IAM role (EKS Pod Identity) for the `atelet` and `ate-api-server` service accounts. |
| 8 | PostgreSQL: bundled (auth by pod certificate) or BYO | none | Bundled works for dev (needs the default StorageClass we ship through Argo CD). Prod: RDS, BYO setup per `docs/guides/postgres.md`. |
| 9 | Optional system-infra isolation: node label/taint `ate.dev/workloadType=ate-system-infra` and `=ate-postgres` | Auto Mode | OK: custom `NodePool` objects with those labels and taints (Argo CD manifests). |
| 10 | Node-local snapshot disk under `/var/lib/ate/snapshots` (optional, for I/O) | Auto Mode `NodeClass` ephemeral storage | Size/IOPS tunable via `NodeClass`; a separate mounted disk is not possible on Auto Mode. |
| 11 | Ingress to `atenet-router` | Auto Mode load balancing built in | OK: `Service` type LoadBalancer / NLB. |
| 12 | Linux hosts running >~1,000 sandboxes need bigger ARP/neighbor tables (`net.ipv4.neigh.default.gc_thresh*`) | Auto Mode | Cannot set node sysctls on Auto Mode. Fine for dev scale. |

## 3. How it installs (GitOps is Argo CD, ADR 11)

There is no Helm chart. The installer is the Go CLI `ate-setup deploy`,
driven by a `SubstrateInstall` settings document. It applies the kustomize
manifests in `manifests/ate-install/` in a specific order and makes choices
along the way:

1. `pod-certificate-controller` first (with an overlay on large clusters),
   then patches its Deployment.
2. The base bundle (`ate-api-server`, `atecontroller`, `atelet`,
   `atenet-router`, …).
3. The `SandboxConfig` and `atenet-egress` variants it selects.
4. Bundled Postgres setup (roles, schema) unless BYO.

Image references in the manifests are `ko://…` build paths, resolved to a
registry (`images.repo` / `images.tag`) at install time. So the raw
manifests cannot be used from Git exactly as they are.

Options for GitOps, best first:

| Option | How | Trade-off |
|---|---|---|
| A. Rendered manifests in Argo CD | Run `ate-setup` render/dry-run (or `kustomize build` + image substitution) in CI, commit output to `manifests/ate/` with an `Application` | True GitOps; must re-render on each ATE upgrade; depends on `ate-setup` supporting a render-only mode — **verify**. |
| B. Installer Job in Argo CD | `Application` with a `Job` running `ate-setup deploy` + a `ConfigMap` holding the `SubstrateInstall` document | Git holds the settings, not the manifests; Argo CD can't detect drift. |
| C. Post-registration step | `mise run ate:install <cluster>` runs `ate-setup` from a workstation/CI | Simplest; outside GitOps. Good for the first trial. |

`WorkerPool` and `SandboxConfig` objects are plain CRDs and fit an Argo CD
`Application` in every option. Argo CD can also build kustomize directly, so
option A may reduce to an `Application` on a kustomize overlay that sets the
images — **verify** against what `ate-setup` does beyond applying manifests.

## 4. What this means for our decisions

1. **Kubernetes version — decided (ADR 10).** The cluster deployment now
   uses EKS 1.37. The Rancher server's own k3s stays on 1.36. Rancher 2.15
   importing a 1.37 cluster is unconfirmed: **verify at registration**; if it
   fails, run the cluster unregistered until Rancher supports 1.37.
2. **EKS Auto Mode (ADR 9).** gVisor workers probably run, but it is unproven
   on Bottlerocket (#3, #4). microVM workers need bare-metal or nested-virt
   nodes (#6). Fallback already noted in ADR 9: add a managed node group
   (AL2023, optionally metal) beside Auto Mode for ATE workers and pin
   `WorkerPool.spec.template.nodeSelector` to it.
3. **New Terraform.** An `ate` unit (or additions to the `eks` unit): S3
   snapshot bucket, IAM role + Pod Identity associations for `atelet` and
   `ate-api-server`, optionally RDS.
4. **GitOps.** ATE is not a Helm chart. Start with option C, move to A (Argo CD).

## 5. Suggested first trial

1. Apply the cluster (already on EKS 1.37); try Rancher registration.
2. Add S3 bucket + Pod Identity role.
3. `ate-setup deploy ate-system` with `ATE_STORAGE_BACKEND=s3`, bundled
   Postgres, `gvisor` sandbox class.
4. Run the counter demo: create actor, request, suspend, resume.
5. Record what failed on Auto Mode nodes; decide Auto Mode vs. a dedicated
   node group for workers.

## 6. Stage 1 implementation (in progress)

Decided: two stages. Stage 1 installs ATE by hand with its own installer to
learn what a working install looks like on EKS Auto Mode; stage 2 captures
that in Argo CD.

Findings from reading `ate-setup` v1.0.0:

- It has two targets: kind, and everything else, which it treats as GKE with
  Google Cloud Storage. There is no EKS path and no render-only mode.
- The S3 code path exists (kind uses it) and builds its client with the
  standard AWS credential chain, so EKS Pod Identity works without keys.
- Prebuilt images are at `ghcr.io/agent-substrate/substrate/<image>:<tag>`.
  Demo images are not published.

What stage 1 does:

| Piece | Where |
|---|---|
| S3 snapshot bucket, IAM role, Pod Identity for service accounts `atelet` and `ate-api-server` in `ate-system` | `infra/modules/ate`, unit `ate` in the cluster stack |
| Fetch ATE at a tag into `.cache/`, patch its base manifests for EKS, build `ate-setup` | `scripts/ate-install.sh prepare` |
| The patch: storage sidecars to S3 + `AWS_REGION`; remove atelet's two GKE-only host mounts and their flags | `scripts/ate-patch-manifests.py` |
| Run the installer with prebuilt images, gVisor only | `mise run ate:install <cluster>` |

Workarounds, to remove in stage 2:

- `--snapshot-transfer-gsa-name` and `--gcp-project-id` are set to
  placeholder values only to pass the installer's non-kind check.
- Snapshot location is passed as `gs://<bucket>/`, as ATE's kind (S3) setup
  does.

Not yet known: whether the API server's storage sidecar starts with the
placeholder Google account, whether Auto Mode nodes accept atelet and the
gVisor workers, and whether the counter demo image can be built and pushed.

### Stage 1 results so far (2026-11-10)

| Step | Result |
|---|---|
| `ate-setup deploy ate-system` (prebuilt images, gVisor only, S3) | Succeeded after three fixes: pass `--context`; drop the `PodMonitoring` object (Google Managed Prometheus CRD); placeholder GSA/project values. |
| Pod certificates on EKS 1.37 | Work: controller rolled out, three trust bundles published. |
| Bundled Postgres on `auto-ebs-gp3` | Works. |
| Storage sidecars | Log "Using S3 storage backend"; start fine with the placeholder Google account. |
| atelet and gVisor worker pods on Auto Mode (Bottlerocket) | Run, register, report the gVisor runtime. |
| First actor | **Failed**: `runsc create` → `fork/exec …/gvisor-sentry-prewarmer: no space left on device`. |

Cause of the actor failure: Auto Mode nodes have
`user.max_user_namespaces = 0` (Bottlerocket default), and gVisor's sandbox
needs a user namespace. The kernel reports the exhausted limit as ENOSPC.
Disk was 5% used.

Fix: Auto Mode's `NodeClass` exposes that sysctl under
`spec.advancedCompute.kernel.sysctl`. A dedicated `NodeClass` + tainted
`NodePool` named `ate-workers` sets it, and WorkerPools select those nodes
(`manifests/cluster-capacity/ate-worker-nodes.yaml`, then named
`manifests/eks-auto-mode`, delivered by
Argo CD). The same `NodeClass` field also allows the
`net.ipv4.neigh.default.gc_thresh*` sysctls ATE asks for above ~1,000
sandboxes (requirement #12), so that is possible on Auto Mode after all.

Also learned: ATE requires actor images pinned by digest.

### Stage 1 result: working end to end (2026-11-10)

With workers on the `ate-workers` node pool, `mise run ate:actor` passes:

| Step | Result |
|---|---|
| Actor template, golden snapshot | Built in about 12 s. |
| First request | HTTP 200 in 3.4 s; actor `RUNNING` in a gVisor sandbox on an Auto Mode node. |
| Suspend (`--mode sync`) | Actor `SUSPENDED`; snapshot objects (`checkpoint.img.zstd`, `pages.img.zstd`, `rootfs/…`) in the S3 bucket, written through Pod Identity. |
| Second request | HTTP 200 in 3.3 s; actor resumed from the snapshot. |

Two more things learned on the way:

- A worker pod can be `Running` before ATE lists it as a worker. Check
  `kubectl ate get workers` before sending traffic after moving a pool.
- ATE drops `CAP_CHOWN` from actors, so stock `nginx` fails at startup. The
  test uses `traefik/whoami`, a static binary that needs no privileges.

Still open before stage 2 (Argo CD):

- The request times here (~3.3 s) include the local `kubectl ate proxy`
  port-forward; they are not a measure of ATE's resume latency.
- The test image holds no state, so "memory survives suspend/resume" is not
  shown yet. That needs ATE's counter demo image, built and pushed somewhere
  atelet can pull from.
- ~~atelet can only pull public actor images.~~ Fixed on 2026-11-11: atelet
  uses the ECR credential plugin with its Pod Identity role (ADR 13).
- microVM sandbox class is untested (needs `/dev/kvm`).
- Observability: components log "OTLP … produced zero addresses"; no
  collector is installed.
- Default identity: `kubectl ate` acts as the shared `ate-client` service
  account, a bootstrap owner. Fine for a sandbox, not for shared use.

## 7. Stage 2: Argo CD (2026-11-11)

Decision recorded in [ADR 12](../adr/0012-ate-install-model.md): the
installer runs once per cluster; Argo CD keeps what it applied in sync.

How the manifests are produced: `ate-setup` applies with server-side apply as
field manager `ate-setup`. `scripts/ate-export.py` reads each object's
`managedFields` and rebuilds it from only the fields that manager owns.
Objects the installer applied without setting any field (some service
accounts, the two namespaces) are exported by name.

Result on `eks-sandbox-dev-001`:

| Check | Result |
|---|---|
| Objects exported | 69, in `manifests/ate/` (5 files, ordered by prefix) |
| Secrets in the export | 0 |
| `kubectl diff --server-side` of the export against the live cluster | empty |
| Images | all pinned as `tag@sha256:…` by the installer |

Left out on purpose: Secrets (CA and key pools, Postgres connection
strings), `kube-root-ca.crt`, `default` service accounts, the Postgres PVC.

The first sync (2026-11-11) was manual. It added Argo CD's tracking annotation
to 66 objects and changed nothing else: no pod restarted and every Deployment
stayed at revision 1. The application now syncs automatically with self-heal
on and pruning off.

Replaced later the same day: `manifests/ate` (since renamed
`manifests/ate-system`) is now a kustomize overlay on
ATE's own manifests, and the export script is gone
([ADR 15](../adr/0015-ate-manifests-from-upstream-kustomize.md)). The overlay
builds the same 70 objects.

Not done yet:

- The demo WorkerPool and ActorTemplate are still applied by hand.
- The overlay has not been tested through an ATE upgrade.

## 8. AX on top of ATE (2026-11-11)

Decision and reasons: [ADR 13](../adr/0013-ax-on-ate-with-private-images.md).

Result on `eks-sandbox-dev-001`:

| Check | Result |
|---|---|
| atelet loads the ECR credential plugin | yes |
| atelet pulls a private ECR image | yes (`Resolved image credentials from credential provider`, AX runner image) |
| ax-server and Postgres | Running |
| `mise run ax:check`: create, resume, exec, delete a task | passed (`installation-ok`) |
| gRPC-Web call through `ax-grpc-web` | `ListTasks` returned `grpc-status: 0` |
| TypeScript client (`clients/ax-ts`, `npm run example`) | passed: create + resume until Ready 1.5 s, suspend 0.33 s, resume 0.36 s |

The TypeScript timings are one run from a laptop through `kubectl
port-forward` to sa-east-1. They include that network path and are not a
benchmark.

Order for a new cluster:

1. `mise run cluster:apply <cluster>` (ECR repositories, pull policy).
2. `mise run images:build <cluster>`; commit the deployment's `images.env`.
3. `mise run ate:install <cluster>`.
4. `mise run ax:bootstrap <cluster>`, `mise run ax:render <cluster>`.
5. Commit and push; Argo CD syncs the `ax-system` application.
6. `mise run ax:check <cluster>`.

Not done yet:

- Nothing outside the cluster can reach `ax-grpc-web`, by decision: agents
  run on a developer machine for now and use `mise run ax:forward <cluster>`.
  A deployed Durable Object would need an authenticating front (for example
  Cloudflare Tunnel with Access).
- Traffic to a running task still goes through `atenet-router`, which admits
  only listed SPIFFE IDs. There is no outside path to it yet.
- Worker pools are in `manifests/ate-workerpools` (pool `large`). The demo
  pool, the demo actor template and the `ate:demo` and `ate:actor` tasks
  were removed from the repo on 2026-11-11.
- No `Workspace` or `Model` has been tried, only a bare task.

## 9. Sandbox setup time (2026-11-11)

Measured with `benchmarks/src/setup-time.ts` (`benchmarks/run.sh setup`). Each run takes
one AX task through create, first start, suspend, resume and delete, one
task at a time. "Ready" is AX's own condition: actor running and workspace
set up. `ResumeTask` returned Ready every time, so no polling is in the
numbers.

From a pod inside the cluster (30 runs, 0 failed), in milliseconds:

| Step | min | p50 | p95 | max |
|---|---|---|---|---|
| Network baseline (`ListTasks`) | 2 | 2 | 2 | 2 |
| Create task | 22 | 23 | 26 | 30 |
| First start (from the template's golden snapshot) | 161 | 179 | 193 | 197 |
| Suspend (checkpoint) | 97 | 109 | 132 | 139 |
| Resume (from the task's own checkpoint) | 149 | 168 | 187 | 199 |
| Delete | 99 | 119 | 135 | 152 |

**A new sandbox is ready in about 200 ms** (create + first start, p50 203 ms).

From a laptop through `kubectl port-forward` to sa-east-1 (20 runs): each
call costs about 205 ms of network on top, so create + first start was
616 ms at p50. Two of the 20 resumes failed with `ResourceExhausted: no
worker has room for the actor`.

What these numbers do and do not cover:

- The smallest possible task: default runner image, command `sleep
  infinity`, no Workspace, no Model. A real agent image and workspace setup
  will add time.
- The warm path only. The runner image was already cached on the worker and
  the template's golden snapshot already existed. The first task after a new
  image or template pays for a pull and a snapshot build; not measured.
- No concurrency. One task at a time against a pool of two workers.
- Whether `SuspendTask` returns before the snapshot is fully in S3 was not
  checked.
- The two failures show that a worker is not always free again the moment a
  task is suspended or deleted. With two workers and back-to-back runs it
  happened in 2 of 40 resumes from the laptop and 0 of 60 in the cluster.

## 10. Scale benchmark (2026-11-11)

Question: how many sandboxes run at the same time, and how long does the
cluster take to get there. Tool: `benchmarks/run.sh scale <n>`
(`benchmarks/src/scale.ts`). Standard sandboxes (2 CPU, 7 Gi), one
per worker, through AX, from a laptop over `kubectl port-forward`. The
sandbox runs `sleep infinity`. One run of each case.

ATE does not add workers by itself. The benchmark raises the worker pool's
replicas, as an autoscaler would, so these are the times an autoscaler could
reach, not what happens today when a request finds no room.

**Ceiling.** 100 sandboxes ran at once; the 101st was refused with
`ResourceExhausted`. The limit is the node pool's cap of 200 vCPU: EKS Auto
Mode added six `m6a.8xlarge` (32 vCPU) to the one `m6a.2xlarge`, 200 vCPU
in all.

**Scale up, 2 to 100 workers.**

| Case | First new node ready | All nodes ready | 100 workers ready |
|---|---|---|---|
| Cold: one 8 vCPU node running | 26 s | 31 s | 89.5 s |
| Warm: the seven nodes already running | n/a | n/a | 23.1 s |

In the cold case no worker became ready between 31 s and 50 s: nodes were
up, atelet was starting and the worker image was being pulled.

**Sandboxes, 100 at once.**

| Step | Done | Wall time | Per sandbox: p50 | p95 | max | Retries |
|---|---|---|---|---|---|---|
| Create and start | 100 of 100 | 6.5 s | 6.3 s | 6.5 s | 6.5 s | 0 |
| Suspend | 100 of 100 | 5.6 s | 5.6 s | 5.6 s | 5.6 s | |
| Resume | 100 of 100 | 11.9 s | 3.5 s | 3.7 s | 11.9 s | 24 |

For comparison, 4 at once: start 0.6 to 1.0 s, suspend 0.3 s, resume 0.4 to
1.5 s. So time per sandbox grows with the size of the burst; about 15
sandboxes start per second.

**Scale down.** After the pool went back to 2 workers, the six empty nodes
were removed between 6 and 8 minutes later (the node pool waits 5 minutes
after a node is empty). The two remaining workers were on the original
small node, so no large node was kept.

Findings:

- A resume sent right after a suspend can be refused with
  `ResourceExhausted`: AX reports a task Suspended before ATE has freed its
  worker. 24 of 100 resumes needed a retry. A client must retry. This also
  explains the 3 failures in 60 in section 9.
- The first full run crashed after the scale-up step, on a bug in the
  benchmark (output of `kubectl get pods` for 100 pods exceeded a buffer).
  Its scale-up numbers are the cold case above; the rest comes from a
  second run, started while the nodes were still up.

Not measured: sandboxes that do work (these were idle), more than 100,
large sandboxes, a mix of sizes, repeated runs, and the path a deployed
agent would use instead of a port-forward.

