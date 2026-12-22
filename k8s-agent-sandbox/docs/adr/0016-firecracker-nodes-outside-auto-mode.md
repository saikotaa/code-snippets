# 16. Run Firecracker sandboxes on nodes outside EKS Auto Mode

- Status: Accepted
- Date: 2026-11-12

## Context

OpenSandbox's Fast Sandbox runtime starts each sandbox as a Firecracker
microVM. Firecracker needs two things from a node:

1. **KVM**: the device `/dev/kvm`.
2. **A TAP network device it can attach to.** The runtime creates the device
   first and Firecracker then opens it by name.

The cluster is EKS Auto Mode ([ADR 9](0009-eks-auto-mode.md)). Its nodes are
chosen by `NodePool` and `NodeClass` objects and always run Bottlerocket. We
tried to give Fast Sandbox Auto Mode nodes and found two limits. They are
independent, and the second one decides.

**Limit 1: KVM. Auto Mode cannot switch on nested virtualization.** An
ordinary instance offers `/dev/kvm` only when nested virtualization is
enabled at launch, in the launch template's CPU options (8th generation
Intel types only: c8i, m8i, r8i). `NodeClass` has no such setting; its
`advancedCompute` covers huge pages and sysctls. So on Auto Mode only a
bare-metal instance has KVM. The smallest x86 bare-metal type in sa-east-1
is `m5zn.metal`: 48 vCPU, 6.32 USD per hour on demand. The arm64 bare-metal
types are cheaper, but OpenSandbox publishes the Fast Sandbox images for
amd64 only.

**Limit 2: the TAP device. Bottlerocket's SELinux policy denies the
attach.** On an `m5zn.metal` Auto Mode node everything else passed: KVM,
an XFS state disk with reflink, the kernel modules. The first template build
then failed when its microVM started:

```
Open tap device failed: Permission denied (os error 13)
```

The node's kernel log names the cause:

```
avc: denied { relabelfrom } comm="firecracker"
  scontext=system_u:system_r:control_t:s0:c0.c1023
  tcontext=system_u:system_r:control_t:s0:c0.c1023
  tclass=tun_socket permissive=0
```

A probe with plain `ip` showed the same: creating a TAP device works,
attaching to an existing one is denied, in a privileged pod. The policy is
part of Bottlerocket and cannot be changed on Auto Mode. The stronger pod
label (`super_t`) is not granted there: a pod that asked for it kept
`control_t`.

This one is about the operating system, not the instance. Even if AWS added
nested virtualization to `NodeClass` tomorrow, `m8i.4xlarge` on Auto Mode
would get KVM and still fail at the TAP step, the same way bare metal did.

| | `m8i.4xlarge`, Auto Mode | `m5zn.metal`, Auto Mode | `m8i.4xlarge`, managed node group, AL2023 |
|---|---|---|---|
| `/dev/kvm` | No: nested virtualization cannot be enabled | Yes | Yes: launch template |
| TAP attach | Denied (Bottlerocket) | Denied (Bottlerocket) | Allowed |
| Firecracker works | No | No | Yes |

A smaller Bottlerocket difference was found on the way and is handled
separately: Bottlerocket has no `/etc/hostname`, which the chart's node agent
mounts. See "Consequences".

## Decision

The nodes for Fast Sandbox are a **managed node group on Amazon Linux 2023**,
outside Auto Mode, made by Terraform (`infra/modules/kvm-nodes`).

- Amazon Linux 2023 enforces no SELinux policy by default, so Firecracker can
  attach to its TAP device.
- The group's launch template sets `cpu_options.nested_virtualization =
  "enabled"`, so an ordinary 8th generation Intel instance has `/dev/kvm`.
  Bare metal is not needed.
- The nodes carry the label `opensandbox.io/node-pool: fast-sandbox` and the
  taint `opensandbox.io/runtime=firecracker:NoSchedule`. Only Fast Sandbox's
  node agent, pool pods and template builds select and tolerate them.

Everything else in the cluster stays on Auto Mode.

## Consequences

**What it costs to leave Auto Mode**

- Auto Mode runs the VPC CNI, kube-proxy and DNS inside its own nodes. Nodes
  outside it need them as EKS add-ons: `vpc-cni`, `kube-proxy`, `coredns`.
  The module installs all three. CoreDNS can only run on these nodes, so it
  gets their label and taint. The add-ons are one more thing to keep current.
- Auto Mode does not scale a managed node group. Without something else the
  number of nodes is a fixed value in Terraform.
- The cluster has two kinds of node, made in two ways: `NodePool` objects in
  Git for Auto Mode, Terraform for these.

**What was checked on a node of the new group** (`m8i.4xlarge`, 2026-11-12)

| Check | Result |
|---|---|
| `/dev/kvm` | Present; VMX on every CPU |
| SELinux | Not enforcing |
| State disk | XFS, reflink copy works |
| TAP create, then attach again | Both work |
| DNS from the new node, and from an Auto Mode node | Both resolve |
| `vpc-cni` and `kube-proxy` pods | On the new node only |
| Fast Sandbox node agent | "9 checks: 9 pass" |
| Template build | The microVM boots and the golden image is published |
| Sandbox from the template | Starts; commands run; outbound network works |

**Nested virtualization is slower than bare metal.** A microVM here is a
virtual machine inside a virtual machine. It is the price of a 16 vCPU node
at about a fifth of the smallest bare-metal type's price. Not measured yet
against bare metal.

**The `/etc/hostname` change stays.** The node agent is delivered from
`manifests/opensandbox/resources/firecracker-runtime.yaml`, the chart's own
output with one mount changed, so that it does not depend on the node's
system. On Amazon Linux 2023 the file exists and the change is not needed;
it does no harm.

**If AWS changes either limit**, this decision is worth another look: a
`NodeClass` setting for nested virtualization alone is not enough; the
Bottlerocket policy must allow the TAP attach as well.

## Alternatives

- **Bare metal on Auto Mode.** Has KVM, fails at the TAP step. Tried.
- **Raise the pod's SELinux label to `super_t`.** Not granted on Auto Mode,
  and it would mean running sandbox infrastructure with the node's strongest
  label.
- **OpenSandbox without Firecracker**, on its default Kubernetes runtime.
  Works on Auto Mode nodes, but a pause keeps the disk only, not memory, and
  a sandbox cannot run Docker. That gives up the reasons for trying
  OpenSandbox.
- **Build the Fast Sandbox images for arm64** to use cheaper arm64 bare
  metal. A porting job with no upstream support, and Limit 2 would still
  apply on Auto Mode.
