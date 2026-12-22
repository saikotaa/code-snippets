// Tools that let the agent manage sandboxes through OpenSandbox.
//
// A sandbox here is a Firecracker microVM (OpenSandbox's Fast Sandbox
// runtime), created from a template. The tools use OpenSandbox's TypeScript
// SDK. Every result carries `seconds`: how long the operation took, seen
// from this Worker.
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { ConnectionConfig, Sandbox, SandboxManager } from "@alibaba-group/opensandbox";
import { browserUrl } from "./sandbox-proxy";

export interface SandboxToolOptions {
	/** OpenSandbox API, host:port. Locally: mise run opensandbox:forward <cluster>. */
	domain: string;
	apiKey: string;
	/** Template ids by name, for example { python: "tpl-…", docker: "tpl-…" }. */
	templates: Record<string, string>;
	/** The port this app is served on, for the browser links to sandbox ports. */
	appPort: string;
	/**
	 * Asks the user to allow one tool call and resolves with the answer. Pi has
	 * no approval step of its own, so the tool waits here before it acts.
	 */
	askApproval(tool: string, input: Record<string, string>, signal: AbortSignal | undefined): Promise<boolean>;
}

// Every sandbox this agent makes carries this mark, and the agent lists only
// those. OpenSandbox's API key sees every sandbox of its tenant.
const OWNER = { key: "created-by", value: "chat-agent" };
/** A sandbox is removed by OpenSandbox this long after its creation. */
const LIFETIME_SECONDS = 60 * 60;
/** The first sandbox on a node waits for the template's image to arrive. */
const READY_TIMEOUT_SECONDS = 300;
const MAX_OUTPUT = 6000;
/** What the pool gives every sandbox (manifests/opensandbox-pools/pool-python.yaml). */
const SANDBOX_SIZE = { cpu: "2", memory: "4Gi" };

const ok = (value: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });
const seconds = (startedMs: number) => Math.round((Date.now() - startedMs) / 10) / 100;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Turns a failed call into a result the model can explain to the user. */
function failure(e: unknown, startedMs: number) {
	const message = e instanceof Error ? e.message : String(e);
	const took = `(failed after ${seconds(startedMs)} s)`;
	if (/fetch failed|ECONNREFUSED|network|connect/i.test(message)) {
		return fail(`Cannot reach OpenSandbox. Is the port-forward running (mise run opensandbox:forward <cluster>)? ${message} ${took}`);
	}
	return fail(`${message} ${took}`);
}

function clip(text: string): string {
	return text.length <= MAX_OUTPUT ? text : `${text.slice(0, MAX_OUTPUT)}\n… (${text.length - MAX_OUTPUT} more characters)`;
}

export function sandboxTools({ domain, apiKey, templates, appPort, askApproval }: SandboxToolOptions): ToolRegistration<any>[] {
	// One configuration for all calls. Calls into a sandbox (commands, health)
	// go to OpenSandbox's gateway, at the address the server hands out
	// (server.gateway.host in manifests/opensandbox/values.yaml). The server's
	// own proxy route is not used: with Fast Sandbox it answers 502.
	const config = () => new ConnectionConfig({ domain, apiKey, requestTimeoutSeconds: 120 });
	const manager = () => SandboxManager.create({ connectionConfig: config() });
	const connect = (sandboxId: string) => Sandbox.connect({ sandboxId, connectionConfig: config() });
	const templateNames = Object.keys(templates);

	async function state(id: string): Promise<string> {
		return (await manager().getSandboxInfo(id)).status.state;
	}

	/** Polls until the sandbox reports `want`. OpenSandbox answers pause and resume before they are done. */
	async function waitForState(id: string, want: string, timeoutMs: number): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const now = await state(id);
			if (now === want) return;
			if (now === "Failed" || now === "Terminated") throw new Error(`sandbox ${id} is ${now}`);
			if (Date.now() > deadline) throw new Error(`sandbox ${id} is still ${now}, not ${want}, after ${timeoutMs / 1000} s`);
			await sleep(500);
		}
	}

	const createSandbox = defineTool({
		name: "create_sandbox",
		description:
			"Create a sandbox: a Firecracker microVM with its own Linux kernel, 2 CPU and 4 Gi. " +
			`Start it from a template (${templateNames.join(", ") || "none configured"}) or from a snapshot id. ` +
			"The docker template has Docker installed but not running. Before the first docker command, run " +
			"`mount -t cgroup2 none /sys/fs/cgroup` (the guest mounts no cgroups, and dockerd stops without them), " +
			"then start `dockerd > /var/log/dockerd.log 2>&1` in the background and wait about 8 seconds. " +
			"Returns the sandbox id. The first sandbox after a while can take a minute.",
		parameters: obj({
			template: opt(oneOf(templateNames.length > 0 ? templateNames : ["python"], { description: "Template name. Default: python." })),
			snapshot_id: opt(str({ description: "Start from this snapshot instead of a template." })),
		}),
		async execute({ template, snapshot_id }) {
			const started = Date.now();
			try {
				let sandbox: Sandbox;
				if (snapshot_id) {
					sandbox = await Sandbox.create({
						connectionConfig: config(),
						snapshotId: snapshot_id,
						// The pool fixes the size. Without this the SDK asks for its
						// own default (1 CPU), which the pool refuses.
						resource: SANDBOX_SIZE,
						timeoutSeconds: LIFETIME_SECONDS,
						metadata: { [OWNER.key]: OWNER.value },
						readyTimeoutSeconds: READY_TIMEOUT_SECONDS,
					});
				} else {
					const name = template ?? "python";
					const templateId = templates[name];
					if (!templateId) return fail(`No template called ${name}. Known: ${templateNames.join(", ")}.`);
					sandbox = await Sandbox.createFromTemplate({
						connectionConfig: config(),
						templateId,
						timeoutSeconds: LIFETIME_SECONDS,
						metadata: { [OWNER.key]: OWNER.value },
						readyTimeoutSeconds: READY_TIMEOUT_SECONDS,
					});
				}
				return ok({ sandbox_id: sandbox.id, from: snapshot_id ? `snapshot ${snapshot_id}` : `template ${template ?? "python"}`, seconds: seconds(started) });
			} catch (e) {
				return failure(e, started);
			}
		},
	});

	const listSandboxes = defineTool({
		name: "list_sandboxes",
		description: "List the sandboxes this agent created, with their state. This is the only way to know which sandboxes exist now.",
		parameters: obj({}),
		replay: "safe",
		async execute() {
			const started = Date.now();
			try {
				const page = await manager().listSandboxInfos({ metadata: { [OWNER.key]: OWNER.value } });
				return ok({
					sandboxes: page.items.map((s) => ({ sandbox_id: s.id, state: s.status.state, created: s.createdAt, expires: s.expiresAt })),
					seconds: seconds(started),
				});
			} catch (e) {
				return failure(e, started);
			}
		},
	});

	const runCommand = defineTool({
		name: "run_command",
		description:
			"Run a shell command in a running sandbox and return its output and exit code. " +
			"For a command that keeps running (a server, a daemon) set background to true: it returns at once.",
		parameters: obj({
			sandbox_id: str(),
			command: str({ description: "Shell command line." }),
			background: opt(oneOf([true, false], { description: "Start it and return. Default: false." })),
			timeout_seconds: opt(num({ description: "Stop the command after this long. Default: 120." })),
		}),
		async execute({ sandbox_id, command, background = false, timeout_seconds = 120 }) {
			const started = Date.now();
			try {
				const sandbox = await connect(sandbox_id);
				const result = await sandbox.commands.run(command, { background, timeoutSeconds: timeout_seconds });
				const text = (messages: { text: string }[]) => clip(messages.map((m) => m.text).join("\n"));
				return ok({
					exit_code: result.exitCode ?? null,
					stdout: text(result.logs.stdout),
					stderr: text(result.logs.stderr),
					...(result.error ? { error: `${result.error.name}: ${result.error.value}` } : {}),
					...(background ? { background: true } : {}),
					seconds: seconds(started),
				});
			} catch (e) {
				return failure(e, started);
			}
		},
	});

	const pauseSandbox = defineTool({
		name: "pause_sandbox",
		description:
			"Pause a running sandbox. Its memory, CPU state and disk are saved to object storage and it stops using compute. " +
			"Processes continue from the same point after resume_sandbox.",
		parameters: obj({ sandbox_id: str() }),
		async execute({ sandbox_id }) {
			const started = Date.now();
			try {
				await manager().pauseSandbox(sandbox_id);
				const accepted = seconds(started);
				await waitForState(sandbox_id, "Paused", 300_000);
				return ok({ sandbox_id, state: "Paused", accepted_after_seconds: accepted, seconds: seconds(started) });
			} catch (e) {
				return failure(e, started);
			}
		},
	});

	const resumeSandbox = defineTool({
		name: "resume_sandbox",
		description: "Resume a paused sandbox from its saved memory and disk. Returns when it runs again.",
		parameters: obj({ sandbox_id: str() }),
		async execute({ sandbox_id }) {
			const started = Date.now();
			try {
				await manager().resumeSandbox(sandbox_id);
				const accepted = seconds(started);
				await waitForState(sandbox_id, "Running", 300_000);
				const running = seconds(started);
				// Running is not yet reachable: wait until a command gets through.
				const sandbox = await connect(sandbox_id);
				const deadline = Date.now() + 60_000;
				for (;;) {
					if (await sandbox.isHealthy().catch(() => false)) break;
					if (Date.now() > deadline) throw new Error("sandbox runs but does not answer after 60 s");
					await sleep(250);
				}
				return ok({ sandbox_id, state: "Running", accepted_after_seconds: accepted, running_after_seconds: running, seconds: seconds(started) });
			} catch (e) {
				return failure(e, started);
			}
		},
	});

	const snapshotSandbox = defineTool({
		name: "snapshot_sandbox",
		description:
			"Take a snapshot of a running sandbox: a saved copy of its state that new sandboxes can start from " +
			"(create_sandbox with snapshot_id). The sandbox keeps running. Returns the snapshot id when it is ready.",
		parameters: obj({ sandbox_id: str(), name: opt(str({ description: "A name for the snapshot." })) }),
		async execute({ sandbox_id, name }) {
			const started = Date.now();
			try {
				const m = manager();
				let snapshot = await m.createSnapshot(sandbox_id, name ? { name } : undefined);
				const deadline = Date.now() + 600_000;
				while (snapshot.status.state === "Creating" || snapshot.status.state === "Pending") {
					if (Date.now() > deadline) throw new Error(`snapshot ${snapshot.id} is still ${snapshot.status.state} after 10 minutes`);
					await sleep(1000);
					snapshot = await m.getSnapshot(snapshot.id);
				}
				if (snapshot.status.state !== "Ready") return fail(`snapshot ${snapshot.id} ended ${snapshot.status.state} (${seconds(started)} s)`);
				return ok({ snapshot_id: snapshot.id, state: snapshot.status.state, sandbox_id, seconds: seconds(started) });
			} catch (e) {
				return failure(e, started);
			}
		},
	});

	const listSnapshots = defineTool({
		name: "list_snapshots",
		description: "List snapshots, with their state and the sandbox each was taken from.",
		parameters: obj({}),
		replay: "safe",
		async execute() {
			const started = Date.now();
			try {
				const page = await manager().listSnapshots();
				return ok({
					snapshots: page.items.map((s) => ({ snapshot_id: s.id, name: s.name, state: s.status.state, sandbox_id: s.sandboxId, created: s.createdAt })),
					seconds: seconds(started),
				});
			} catch (e) {
				return failure(e, started);
			}
		},
	});

	const exposePort = defineTool({
		name: "expose_port",
		description:
			"Get the addresses under which a port of a sandbox can be reached from outside. " +
			"browser_url opens in a browser as it is: give that one to a person. " +
			"endpoint with headers is for programs: OpenSandbox's gateway, which needs the header on every request. " +
			"Something must listen on that port inside the sandbox, on 0.0.0.0.",
		parameters: obj({ sandbox_id: str(), port: num({ description: "Port inside the sandbox." }) }),
		replay: "safe",
		async execute({ sandbox_id, port }) {
			const started = Date.now();
			try {
				const sandbox = await connect(sandbox_id);
				const endpoint = await sandbox.getEndpoint(port);
				return ok({
					browser_url: browserUrl(sandbox_id, port, appPort),
					endpoint: endpoint.endpoint,
					headers: endpoint.headers ?? {},
					seconds: seconds(started),
				});
			} catch (e) {
				return failure(e, started);
			}
		},
	});

	const deleteSandbox = defineTool({
		name: "delete_sandbox",
		description:
			"Delete one sandbox. Everything in it is lost; snapshots taken from it stay. " +
			"The user is asked to approve in the page before anything is deleted; the result says what happened.",
		parameters: obj({ sandbox_id: str() }),
		async execute({ sandbox_id }, _api, context) {
			const approved = await askApproval("delete_sandbox", { sandbox_id }, context.abortSignal);
			if (!approved) return ok({ deleted: false, reason: "The user did not approve. Nothing was changed." });
			const started = Date.now();
			try {
				await manager().killSandbox(sandbox_id);
				return ok({ deleted: true, sandbox_id, seconds: seconds(started) });
			} catch (e) {
				return failure(e, started);
			}
		},
	});

	return [createSandbox, listSandboxes, runCommand, pauseSandbox, resumeSandbox, snapshotSandbox, listSnapshots, exposePort, deleteSandbox];
}
