# chat-agent-app

A chat agent that drives sandboxes on the cluster. You type "create a
sandbox and run postgres in it" and the agent calls OpenSandbox. Next to the
chat, the page lists every sandbox and opens a shell in the one you pick.

It runs on your machine. The agent loop is the
[Pi harness](https://developers.cloudflare.com/agents/harnesses/pi/) of the
Cloudflare Agents SDK, in a Durable Object. The sandbox calls use the
OpenSandbox TypeScript SDK (`@alibaba-group/opensandbox`).

```
browser ──WebSocket──► SandboxAgent (Durable Object, in local workerd)
   │                     │  Pi harness: transcript, model calls, tools, recovery
   │                     │  ├─► Workers AI          (the model; runs on Cloudflare)
   │                     │  ├─► OpenSandbox API     (127.0.0.1:18090)
   │                     │  └─► Kubernetes, read-only (127.0.0.1:18093): pod and node of a sandbox
   │                     └─ transcript in the object's SQLite, under .wrangler/
   ├──/terminal/<id>───► Worker ──► gateway (127.0.0.1:18091) ──► shell in the sandbox
   └──<id>-<port>.localhost ► Worker ──► gateway ──► a port in the sandbox
```

The three local ports are `kubectl port-forward` and `kubectl proxy`,
started by `mise run opensandbox:forward <cluster>`.

## Run it

You need a Cloudflare account and `kubectl` access to the cluster.

1. Log in to Cloudflare, once. The model runs on Workers AI, also in local
   development.

   ```bash
   npx wrangler login
   ```

2. Serve OpenSandbox on local ports. Leave it running.

   ```bash
   mise run opensandbox:forward <cluster>
   ```

3. Create `.dev.vars` in this folder (not in Git) with the API key and the
   template ids. The first command prints the key; the second lists the
   templates.

   ```bash
   mise run opensandbox:env <cluster>
   ```

   ```bash
   mise run opensandbox:status <cluster>
   ```

   ```
   OPEN_SANDBOX_API_KEY=<the key>
   OPEN_SANDBOX_TEMPLATES=python=tpl-…,docker=tpl-…
   ```

4. Install and start.

   ```bash
   npm install
   ```

   ```bash
   npm run dev
   ```

5. Open http://localhost:5173 and try:

   - `Create a sandbox`
   - `Run python3 --version in it`
   - `Start a web server on port 8000 and give me a link`
   - `Pause it`, then `Resume it`
   - `Delete it`: the page asks you to approve first.

## The page

- **Left: the chat.** Each tool call shows its result and how long it took.
- **Right: the sandboxes.** A table of every sandbox in OpenSandbox, read
  again every 5 seconds. Click a row: a box under the table shows the pool,
  the pod, the node (type, zone, node group) and the microVM. **Open
  shell** starts a terminal in the sandbox under that box. A shell needs a
  running sandbox.

## What the agent can do

| Tool | What it does | Approval |
|---|---|---|
| `create_sandbox` | Starts a sandbox from a template, or from a snapshot | No |
| `list_sandboxes` | Lists the sandboxes this agent made | No |
| `run_command` | Runs a shell command in a sandbox; returns output and exit code | No |
| `expose_port` | Returns a link the browser can open for a port in a sandbox | No |
| `pause_sandbox` | Stores the sandbox, with its memory, and frees its place | No |
| `resume_sandbox` | Brings a paused sandbox back | No |
| `snapshot_sandbox` | Stores a copy; the sandbox keeps running | No |
| `list_snapshots` | Lists snapshots | No |
| `delete_sandbox` | Deletes one | Yes |

Every result carries `seconds`, the time the call took.

**Approval.** Pi has no approval step for tool calls, so the app has its
own: `delete_sandbox` waits, the page shows Approve and Reject, and the
tool deletes only after Approve. No answer in 10 minutes, Stop, or a restart
of the agent count as a rejection.

**Ports.** `expose_port` returns
`http://<sandbox id>-<port>.localhost:5173/`. Browsers resolve any
`*.localhost` name to this machine; the Worker reads the sandbox and the
port from the name and passes the request to the gateway.

The page also has **Stop** (ends the running answer) and **Clear history**
(starts a new context; sandboxes are not touched). A message sent while the
agent works is queued and answered next.

## Automated test

Sends chat messages to the running agent, as the page does, and prints the
time of each tool call: create, exec, Docker, port, pause, resume, snapshot,
restore, delete. Needs `npm run dev`, the port-forwards and `.dev.vars`. The
Docker part needs a template named `docker`.

```bash
npm run e2e
```

`npm run e2e basic`, `docker` or `restore` runs one part.

## Settings

| Setting | Default | What |
|---|---|---|
| `OPEN_SANDBOX_DOMAIN` | `127.0.0.1:18090` | OpenSandbox's API |
| `KUBE_API_URL` | `http://127.0.0.1:18093` | Read-only Kubernetes proxy, for the pod and node of a sandbox |
| `APP_PORT` | `5173` | The port this app is served on, for links to sandbox ports |
| `MODEL` | `@cf/zai-org/glm-5.3-flash` | Workers AI model. A new conversation starts with it; an old one keeps the model it started with |
| `OPEN_SANDBOX_API_KEY` | none | In `.dev.vars` only |
| `OPEN_SANDBOX_TEMPLATES` | none | In `.dev.vars` only: `name=template id`, separated by commas |

Defaults are in `wrangler.jsonc`.

Conversations: `http://localhost:5173/?chat=work` opens a separate
conversation named `work`. Tabs with the same name share the history and
the approval prompts: an approval can be answered from either tab.

## Files

| Path | What |
|---|---|
| `src/server.ts` | `SandboxAgent`: the Pi harness, the system prompt, the WebSocket to the page, the approval step; the Worker's routing |
| `src/sandbox-tools.ts` | The tools, as Pi tools on the OpenSandbox SDK |
| `src/sandbox-proxy.ts` | `<sandbox id>-<port>.localhost` to a port in a sandbox |
| `src/terminal.ts` | `/terminal/<id>`: WebSocket relay to a shell in a sandbox |
| `src/placement.ts` | Finds the pod and node of a sandbox |
| `src/view.ts` | What the agent sends to the page |
| `src/client.tsx`, `src/sandbox-pane.tsx`, `src/terminal-view.tsx` | The page: chat, sandbox table and details, terminal |
| `scripts/e2e.mjs` | The automated test |
| `wrangler.jsonc` | Worker configuration: Workers AI, the Durable Object, settings |
| `worker-configuration.d.ts` | Types for the Worker's settings. Generated on `npm run dev` and `npm run typecheck`; not in Git |

## Limits

- **Pause and snapshot take about three minutes.** Each uploads the whole
  disk and memory. Create from the warm pool takes 1 to 2 seconds; when the
  pool is empty, about 75 seconds.
- **Docker needs cgroups mounted first** in a sandbox:
  `mount -t cgroup2 none /sys/fs/cgroup`. The agent's prompt says so.
- **Approvals live in memory.** A restart of the agent while a delete waits
  ends that tool call; ask again.
- **The page shows the newest 50 to 100 entries** of a conversation, which
  is what Pi's view holds.
- **Pi Durable is experimental.** The Pi packages are pinned to the minor
  version the installed `agents` release supports (`~1.5.0`), and React to
  the exact version they ask for. Update them together.
- **No authentication.** Anyone who reaches the page can run commands in
  every sandbox, through the chat, the shell and the port links. It is for
  a developer machine. Do not deploy it as it is.
- Not deployed and not tried on Cloudflare itself, only with `npm run dev`.
