# k8s-agent-sandbox

Infrastructure for running sandboxed agents on EKS: a landing-zone VPC, an
EKS Auto Mode cluster, Argo CD for GitOps, and
[OpenSandbox](https://github.com/opensandbox-group/OpenSandbox) with its Fast
Sandbox runtime, which starts every sandbox as a
[Firecracker](https://firecracker-microvm.github.io/) microVM.

A sandbox is a small Linux machine with its own kernel. An agent can create
one in about a second, run commands and Docker containers in it, open its
ports, pause it with its memory, resume it, and take snapshots.

Decisions are recorded in [docs/adr](docs/adr/README.md).

## Status

| Part | State |
|---|---|
| Landing zone (`dev-sae1`) | Not applied. The deployments hold placeholders: see [Setup](#setup) |
| EKS cluster `eks-sandbox-dev-001`, Kubernetes 1.37, Auto Mode | Not applied |
| KVM node group (`m8i.8xlarge`, Amazon Linux 2023, 1 to 5 nodes) | Not applied |
| Argo CD (EKS Capability) | Not applied; apps `platform`, `cluster-capacity`, `rustfs`, `opensandbox`, `opensandbox-pools`, `cluster-autoscaler` |
| OpenSandbox `release-1.2.0` with Fast Sandbox | Not installed. In the original deployment create, exec, Docker, port, pause, resume, snapshot and restore were tested |
| Chat agent (`clients/chat-agent-app`) | Needs the cluster above |
| Agent Substrate (ATE) and AX | **Removed from the cluster.** Replaced by OpenSandbox. See [Leftovers](#leftovers). |
| Rancher | **Removed.** Never deployed ([ADR 17](docs/adr/0017-remove-rancher.md)). |

## Architecture

```mermaid
flowchart TB
  dev([Operator]) -->|mise tasks| tg["Terragrunt stacks<br/>infra/"]
  git[("Git repo<br/>argocd, manifests")]
  upstream[("OpenSandbox repo<br/>Helm charts, release-1.2.0")]

  subgraph laptop["Developer machine"]
    browser["Browser<br/>chat, sandbox table, shell"]
    agent["Chat agent<br/>clients/chat-agent-app<br/>Pi harness, OpenSandbox TypeScript SDK"]
    pf["mise run opensandbox:forward<br/>18090 API, 18091 gateway,<br/>18093 read-only Kubernetes proxy"]
    browser --> agent --> pf
  end

  subgraph aws["AWS account, sa-east-1"]
    s3state[("S3 state bucket")]
    argocd["Argo CD<br/>EKS Capability, AWS-managed"]

    subgraph vpc["Landing-zone VPC 10.60.0.0/16"]
      nat["NAT gateway"]

      subgraph cluster["EKS cluster eks-sandbox-dev-001, 10.60.64.0/18"]
        subgraph auto["Auto Mode nodes (Bottlerocket)"]
          server["opensandbox-server<br/>REST API"]
          ctrl["Controllers<br/>OpenSandbox, Fast Sandbox"]
          gw["ingress-gateway<br/>routes to sandbox ports"]
          rustfs[("RustFS<br/>bucket sandbox-images<br/>EBS gp3, 100 Gi")]
          ca["Cluster Autoscaler"]
        end

        subgraph kvm["KVM node group (m8i.8xlarge, Amazon Linux 2023, nested virtualization)"]
          runtime["firecracker-runtime<br/>node agent, one per node"]
          subgraph fastlet["Fastlet pod (SandboxPool python, up to 5 sandboxes)"]
            vm1["Firecracker microVM<br/>sandbox: 2 vCPU, 4 Gi<br/>execd, Docker"]
            vm2["Firecracker microVM<br/>warm, waiting"]
          end
          runtime --> fastlet
        end

        server -->|"FastPath gRPC"| ctrl
        ctrl --> runtime
        gw --> vm1
        runtime -->|"templates, pause images,<br/>snapshots"| rustfs
        ca -->|"1 to 5 nodes"| kvm
      end
    end
  end

  tg --> s3state
  tg -->|creates| vpc
  tg -->|creates| cluster
  tg -->|creates| kvm
  tg -->|creates| argocd

  git -->|"sync"| argocd
  upstream -->|"chart at a pinned tag"| argocd
  argocd -->|"deploys apps"| cluster

  pf -.->|"kubectl port-forward"| server
  pf -.->|"kubectl port-forward"| gw
  vm1 --> nat
```

How the pieces relate:

- **Landing zone** creates the only VPC. Other stacks create their own
  subnets inside it ([ADR 7](docs/adr/0007-repo-layout-and-landing-zone.md),
  [ADR 8](docs/adr/0008-target-aws-account-and-own-vpc.md)).
- **EKS cluster** uses Auto Mode on Kubernetes 1.37
  ([ADR 9](docs/adr/0009-eks-auto-mode.md)). Everything except the sandboxes
  runs on Auto Mode nodes.
- **KVM node group.** Firecracker needs `/dev/kvm` and a TAP network device.
  Auto Mode nodes can give neither: `NodeClass` cannot switch on nested
  virtualization, and Bottlerocket's SELinux policy denies the TAP attach.
  So the sandbox nodes are a managed node group on Amazon Linux 2023 with
  nested virtualization set in the launch template
  ([ADR 16](docs/adr/0016-firecracker-nodes-outside-auto-mode.md)). The
  module also installs the add-ons such nodes need (`vpc-cni`, `kube-proxy`,
  `coredns`). The nodes are labelled and tainted so that only Fast Sandbox
  runs on them. Cluster Autoscaler keeps between one and five.
- **Argo CD** runs as an EKS Capability and delivers everything in
  `argocd/` and `manifests/`. It reads this public repository over HTTPS
  ([repository access](argocd/README.md#repository-access)), and
  OpenSandbox's Helm chart from OpenSandbox's own repository at a pinned
  tag.
- **OpenSandbox** has a server (the REST API the SDK calls), controllers,
  and an ingress gateway that routes a request to a port inside a sandbox.
- **Fast Sandbox** is the runtime. A `SandboxPool` keeps *fastlet* pods on
  the KVM nodes; each fastlet holds up to five microVMs. A sandbox starts
  from a *template*: a golden image of a booted machine (disk, VM state and
  memory), so a new sandbox is a copy that resumes, not a boot. The pool
  `python` keeps one sandbox warm.
- **RustFS** is the S3-compatible store for templates, paused sandboxes and
  snapshots. It runs in the cluster on an EBS volume.
- **Clients** reach OpenSandbox through `kubectl port-forward` only. Nothing
  has an address outside the cluster.

### What a sandbox costs in time

Measured from the chat agent on a developer machine, with a template of
4 Gi disk and 4 Gi memory.

| Operation | Time |
|---|---|
| Create, warm pool | 1.1 to 1.9 s |
| Create, cold (no warm sandbox, image not on the node) | about 75 s |
| Run a command | 0.6 to 0.9 s |
| `docker run` inside the sandbox | 2.3 to 4.2 s |
| HTTP request to a sandbox port through the gateway | 0.6 s |
| Pause | 145 to 183 s |
| Resume | 3.0 to 3.8 s |
| Snapshot | 181 to 202 s |
| New sandbox from a snapshot | 73 to 75 s |

Pause and snapshot are slow because each one uploads the whole disk and
memory (about 9 Gi) to the store. The machine itself is frozen for about a
second.

## Folder structure

```
.
├── mise.toml                      # tool versions, AWS profile, tasks
├── infra/                         # Terraform + Terragrunt only
│   ├── root.hcl                   # shared: provider, S3 state, version pins, hooks
│   ├── modules/
│   │   ├── vpc/                   #   landing-zone VPC, IGW, NAT
│   │   ├── subnets/               #   tiered subnets inside an existing VPC
│   │   ├── eks/                   #   EKS Auto Mode cluster + Argo CD capability
│   │   ├── kvm-nodes/             #   node group with KVM, its add-ons, Cluster Autoscaler's role
│   │   └── git-connection/        #   CodeConnections link to GitHub for Argo CD
│   ├── landing-zone/
│   │   ├── units/{vpc,git-connection}/
│   │   └── deployments/dev-sae1/
│   ├── cluster/
│   │   ├── units/{subnets,eks,kvm-nodes}/
│   │   └── deployments/dev-sae1-001/
├── argocd/                        # Argo CD's own objects
│   ├── bootstrap/                 #   root Application (app of apps)
│   └── apps/                      #   one Application per service
├── manifests/                     # what the apps point at
│   ├── cluster-capacity/          #   the default storage class
│   ├── cluster-autoscaler/        #   Helm values: scales the KVM node group
│   ├── rustfs/                    #   Helm values, and the Job that creates the bucket
│   ├── opensandbox/               #   Helm values, and the node agent (generated by `render`)
│   └── opensandbox-pools/         #   SandboxPool `python`: the warm sandboxes
├── clients/
│   └── chat-agent-app/            # local chat agent that drives sandboxes, with a sandbox table and a shell
├── scripts/                       # called by mise tasks
└── docs/
    ├── adr/                       # architecture decision records
    └── design/                    # stack design
```

Each Terragrunt stack follows the same pattern:

| Layer | What it is |
|---|---|
| `infra/modules/<name>/` | Terraform code. |
| `<stack>/units/<name>/terragrunt.hcl` | Thin wrapper: includes `root.hcl`, points at a module, declares dependencies on other units. |
| `<stack>/deployments/<name>/terragrunt.stack.hcl` | One concrete deployment. Sets `account_id`, `region`, CIDRs, versions, and lists the units. |
| `<stack>/deployments/<name>/outputs/*.outputs.hcl` | Outputs exported after apply, committed, and read by other stacks. |

To add a cluster, copy `infra/cluster/deployments/dev-sae1-001`,
then change `cluster_id` and `cidr`.

## Commands

Run every command in this folder (`k8s-agent-sandbox/`).

### Setup

```bash
mise trust && mise install
```

Replace the placeholders before the first plan:

| File | Value |
|---|---|
| `infra/landing-zone/deployments/dev-sae1/terragrunt.stack.hcl` | `account_id`; the CIDR if `10.60.0.0/16` is in use |
| `infra/cluster/deployments/dev-sae1-001/terragrunt.stack.hcl` | `account_id`, `admin_role_arns`, `idc_instance_arn`, `idc_region`, `admin_group_ids`, `editor_group_ids` |
| `argocd/` (`repoURL`, `targetRevision`, `path`) | Only for another repository, branch or folder |

The provider is locked to `account_id` and refuses any other account.

`mise.toml` sets `AWS_PROFILE=eks-agent-sandbox` for all tasks. That
profile must exist in `~/.aws/config` and point at that account.
If yours has another name, set it in an untracked `mise.local.toml`:

```toml
[env]
AWS_PROFILE = "my-profile-name"
```

Sign in when the session has expired:

```bash
aws sso login --profile eks-agent-sandbox
```

The OpenSandbox tasks also need `kubectl`, `jq`, Go 1.25 or later
(bootstrap), `uv` (template), and `helm` and Python with PyYAML (render).

### Checks (no AWS access needed)

```bash
mise run fmt
```

```bash
mise run validate
```

### Bring up a cluster from nothing

Run in this order. `<cluster>` is `dev-sae1-001`.

1. **Landing zone** (VPC, NAT, Git connection). This writes
   `outputs/landing-zone.outputs.hcl`, which the cluster stack reads. It holds your
   account's ids. On the very first run, set
   `TG_BACKEND_BOOTSTRAP=true` so Terragrunt creates the S3 state bucket.
   Only if Argo CD must read a private repository: finish the Git connection once in the AWS console
   (Developer Tools > Settings > Connections > the pending connection >
   "Update pending connection"), and make sure the `aws-connector-for-github`
   GitHub app can see this repository.

   ```bash
   mise run lz:apply dev-sae1
   ```

2. **Cluster** (EKS, Argo CD capability, KVM node group and its add-ons).

   ```bash
   mise run cluster:apply <cluster>
   ```

3. **Argo CD bootstrap**, once per cluster. Registers the cluster with Argo
   CD and applies the root app; Argo CD then syncs `argocd/apps`.

   ```bash
   mise run argocd:bootstrap <cluster>
   ```

4. **OpenSandbox secrets**, once per cluster. Creates the namespaces, the
   API key, the route signing keys and the store credentials. They are
   generated here and stay in the cluster; nothing is written to Git. Safe
   to run again.

   ```bash
   mise run opensandbox:bootstrap <cluster>
   ```

   Argo CD then syncs `rustfs`, `opensandbox` and `opensandbox-pools`, in
   that order.

5. **Template.** Serve the API on localhost, then build the golden image the
   pool starts sandboxes from. The task prints the template's id.

   ```bash
   mise run opensandbox:forward <cluster>
   ```

   In another terminal:

   ```bash
   mise run opensandbox:template <cluster>
   ```

6. **Check.**

   ```bash
   mise run opensandbox:status <cluster>
   ```

### Use sandboxes from the chat agent

Keep the port-forwards running:

```bash
mise run opensandbox:forward <cluster>
```

Print the settings for `clients/chat-agent-app/.dev.vars`. The output
contains the API key: do not commit it.

```bash
mise run opensandbox:env <cluster>
```

Start the app, then open <http://localhost:5173>:

```bash
cd clients/chat-agent-app && npm install && npm run dev
```

The page has the chat on the left. On the right is a table of every
sandbox; click a row for the pool, pod and node it runs on, and a shell in
it. A port the agent exposes opens in the browser at
`http://<sandbox id>-<port>.localhost:5173/`.

Run every feature without the chat (create, exec, Docker, port, pause,
resume, snapshot, restore), with timings:

```bash
cd clients/chat-agent-app && npm run e2e
```

### Day-to-day

| Task | Command |
|---|---|
| Change a cluster | edit its deployment, then `mise run cluster:plan <cluster>` and `mise run cluster:apply <cluster>` |
| Add or change a service | edit `argocd/apps` or `manifests/`, push; Argo CD syncs |
| Change the warm pool | edit `manifests/opensandbox-pools/pool-python.yaml`, push |
| Change the sandbox node type or count | edit `kvm_nodes` in the cluster's `terragrunt.stack.hcl`, then `cluster:apply` |
| Upgrade OpenSandbox | change `OPENSANDBOX_VERSION` in `scripts/opensandbox-install.sh` and `targetRevision` in `argocd/apps/opensandbox.yaml`, run `scripts/opensandbox-install.sh render`, commit, push, build the template again |
| See what is running | `mise run opensandbox:status <cluster>` |

### Known limits

- **Pause and snapshot take about three minutes**, and each one stores about
  9 Gi. Nothing deletes old ones: the store fills up.
- **One object must stay under about 5 Gi.** RustFS refuses a larger single
  upload, so a template's disk is 4 Gi.
- **A sandbox image needs `nc`**, and the Fast Sandbox images exist for
  amd64 only.
- **Docker in a sandbox** needs cgroups mounted first:
  `mount -t cgroup2 none /sys/fs/cgroup`.
- **Reach sandbox ports through the gateway.** The server's own proxy route
  returns 502 with Fast Sandbox.
- **A sandbox restored from a snapshot** must ask for the pool's size
  (2 CPU, 4 Gi); the SDK's default of 1 CPU is refused.
- **Nested virtualization** is slower than bare metal. Not measured.

### Before production use

- Narrow `public_access_cidrs` on the cluster from `0.0.0.0/0`.
- Give OpenSandbox's API and gateway an address with authentication in
  front; today they are reachable through `kubectl port-forward` only.
- The chat agent's port proxy and shell have no authentication. They are
  for a developer machine.
- Replace RustFS's static keys and single volume with a store that has
  backups and a clean-up rule.

### Tear-down

Destroy in reverse order: the cluster, then the landing zone.

```bash
mise run cluster:destroy dev-sae1-001
```

```bash
terragrunt stack run destroy --working-dir infra/landing-zone/deployments/dev-sae1
```

## Leftovers

The project first ran sandboxes on [Agent Substrate (ATE)](https://ate.dev)
with gVisor, and [AX](https://github.com/google/ax) on top. Both were
removed when OpenSandbox replaced them, with their clients, scripts and
benchmarks. What is left is history: `docs/design/ate-on-eks.md`, ADRs 10,
12, 13 and 15, and `TODO.md`. The paths and tasks they name no longer exist.

The benchmarks were written against AX and are not ported to OpenSandbox.
`npm run e2e` in `clients/chat-agent-app` gives the time of each operation
for one sandbox.

Rancher was planned but never deployed, and its code is removed
([ADR 17](docs/adr/0017-remove-rancher.md)). ADRs 2, 3 and 5 and
`docs/design/stacks.md` still describe it.
