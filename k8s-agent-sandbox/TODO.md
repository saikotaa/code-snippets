# To do

Open work that is not started. Known gaps of what is built are in
[docs/design/ate-on-eks.md](docs/design/ate-on-eks.md).

## Node sizing and worker pool sizing

What the first test used, and what it showed:

- A demo pool of 2 workers, each limited to 1 CPU and 1 Gi, on a 2 vCPU
  node chosen by EKS Auto Mode. Removed from the repo on 2026-11-11.
- A worker holds actors by CPU and memory, not by count.
- AX gives a task 1 CPU and 512 Mi unless it sets `resources`, so that pool
  could run one AX task at a time.
- Symptom seen in the setup-time benchmark: `ResourceExhausted: no worker
  has room for the actor` on 3 of 60 resumes from a laptop
  (docs/design/ate-on-eks.md, section 9).

Decided on 2026-11-11: two sizes, memory guaranteed, one worker per sandbox
slot.

| Size | Sandbox | Worker | Warm workers |
|---|---|---|---|
| standard | 2 CPU, 7 Gi | 2 CPU (1.9 requested), 7232 Mi | 1 |
| large | 4 CPU, 16 Gi | 4 CPU, 16448 Mi | 0 |

Both pools run on one node pool, `ate-workers`: m family, 8, 16 or 32 vCPU,
chosen by EKS Auto Mode for the workers that wait, capped at 200 vCPU. One
pool instead of one per size, so that mixed sizes fill the same nodes: with
two pools, the first large worker started a 32 vCPU node for itself.

Standard is 7 Gi, not 8 Gi, so that four workers fit an 8 vCPU node: the
node keeps about 2.4 Gi for itself. CPU is the one place not promised in
full: 1.9 of 2 per standard worker.

Files: `manifests/ate-workerpools`, `manifests/cluster-capacity`.

Considered and not chosen: memory-optimized (r) nodes with CPU shared 2:1
between sandboxes. About 7 sandboxes per node instead of 3, at the price of
no CPU guarantee.

Still open:

- Node use is limited more by warm idle workers and by nodes that are
  removed only when empty than by node size.
- Autoscaling of worker replicas. ATE does not add workers by itself, so
  today `replicas` is the number of sandboxes that can run at once, and
  large sandboxes need a Git change before they can start.
- A test of ATE alone with memory-fidelity snapshots. The removed
  `ate:actor` task was the only one; AX snapshots volumes only.
- AX sets no worker selector, so a small sandbox can occupy a large
  worker when one exists.
- Whether clients should retry on `ResourceExhausted`, and for how long.

Questions to answer:

- How much CPU and memory does one agent sandbox need, running and idle?
- How many sandboxes should be running at once, and how many suspended?
- Workers per node, and worker size, for that load. What oversubscription
  is safe?
- Which instance types should `ate-workers` allow? Does snapshot I/O need
  local NVMe?
- Should AX get its own worker pool, managed by Argo CD?
- Should clients retry on `ResourceExhausted`, and for how long?
