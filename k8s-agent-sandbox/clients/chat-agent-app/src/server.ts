// Chat agent that manages sandboxes on the cluster through OpenSandbox.
//
// The agent loop is the Pi harness (https://developers.cloudflare.com/agents/harnesses/pi/):
// Pi keeps the transcript, calls the model, runs the tools and recovers after
// a restart, all in this Durable Object's SQLite. This file is the glue
// around it: the tools, the WebSocket to the page, and the approval step.
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { ConnectionConfig, SandboxManager } from "@alibaba-group/opensandbox";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	createRegistry,
	Harness,
	type ConversationView,
	type ConversationWatch,
	type EntryRecord,
	type LiveState,
} from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { routeAgentRequest } from "agents/routing";
import { WebSockets } from "agents/websockets";
import { placementOf } from "./placement";
import { proxySandboxPort } from "./sandbox-proxy";
import { sandboxTools } from "./sandbox-tools";
import { openTerminal } from "./terminal";
import type { Approval, ChatMessage, ChatView, SandboxDetails, SandboxRow, ServerMessage } from "./view";

const PREAMBLE = [
	"You are an assistant that manages sandboxes: Firecracker microVMs with their own Linux kernel, on a Kubernetes cluster.",
	"You act only through your tools: create_sandbox, list_sandboxes, run_command, pause_sandbox, resume_sandbox,",
	"snapshot_sandbox, list_snapshots, expose_port, delete_sandbox.",
	"Rules:",
	"- You do not know which sandboxes exist. Before you say anything about existing sandboxes, call list_sandboxes.",
	"- Create a sandbox only when the user asks for one, and one per request unless told otherwise.",
	"- Use run_command to do work inside a sandbox. For a server or a daemon, set background to true.",
	"- To delete, call delete_sandbox. The page asks the user to approve; do not ask in chat first.",
	"- When the user wants to open something in a browser, call expose_port and give them its browser_url. It needs no header.",
	"- Every tool result has `seconds`. When you report a result, give the sandbox id and the time it took.",
	"- When the user asks for several steps, do them in order, one tool call at a time, and then list each step with its time.",
	"- If a tool returns an error, say what it was. Never state a result a tool did not return.",
	"- Write plain text. No Markdown: the page shows your text as it is.",
].join("\n");

/** How long a tool waits for the user's yes or no. */
const APPROVAL_TIMEOUT_MS = 10 * 60_000;
const MAX_INPUT = 4000;

/** What the page may call on the agent. Every argument is untrusted. */
export class ChatCallables extends RpcTarget {
	readonly #agent: SandboxAgent;
	constructor(agent: SandboxAgent) {
		super();
		this.#agent = agent;
	}

	/** Sends a user message. It is queued when the agent is busy. */
	async send(text: string): Promise<void> {
		if (typeof text !== "string" || text.trim() === "") throw new Error("text must be a non-empty string");
		if (text.length > MAX_INPUT) throw new Error(`text is longer than ${MAX_INPUT} characters`);
		await this.#agent.harness.submit(text);
		await this.#agent.watch();
	}

	/** Every sandbox the API key can see, for the table in the page. */
	async sandboxes(): Promise<SandboxRow[]> {
		return this.#agent.listSandboxes();
	}

	/** One sandbox in full, with the pod and node it runs on. */
	async sandbox(id: string): Promise<SandboxDetails> {
		if (typeof id !== "string" || !/^fsb-[0-9a-f-]{36}$/.test(id)) throw new Error("id must be a sandbox id");
		return this.#agent.describeSandbox(id);
	}

	/** Answers a waiting approval. */
	async answer(id: string, approved: boolean): Promise<void> {
		if (typeof id !== "string" || typeof approved !== "boolean") throw new Error("id and approved are required");
		this.#agent.answerApproval(id, approved);
	}

	/** Stops the running answer and drops queued messages. */
	async stop(): Promise<void> {
		this.#agent.rejectApprovals();
		await this.#agent.harness.session().abort();
	}

	/** Starts a new context. Sandboxes are not touched. */
	async clear(): Promise<void> {
		this.#agent.rejectApprovals();
		const session = this.#agent.harness.session();
		await session.abort();
		await session.reset();
		await this.#agent.watch();
	}
}

export class SandboxAgent extends DurableObject<Env> {
	readonly ai = createAI({ binding: this.env.AI });
	readonly registry = createRegistry();
	#installed = false;

	readonly harness = new PiHarness({
		harness: ({ storage, context, onWake }) => {
			// The factory runs again when Pi reopens: install the tools once.
			if (!this.#installed) {
				this.registry.install({
					name: "sandboxes",
					sections: [{ key: "preamble", render: () => PREAMBLE, tag: false }],
					tools: sandboxTools({
						domain: this.env.OPEN_SANDBOX_DOMAIN,
						apiKey: this.env.OPEN_SANDBOX_API_KEY,
						templates: templatesFrom(this.env.OPEN_SANDBOX_TEMPLATES),
						appPort: this.env.APP_PORT,
						askApproval: (tool, input, signal) => this.#askApproval(tool, input, signal),
					}),
				});
				this.#installed = true;
			}
			const models = createModels();
			models.setProvider(this.ai.provider);
			return Harness.open(
				storage,
				{
					models,
					registry: this.registry,
					onWake,
					settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1000 } },
					onReport: (report) => console.warn("pi report", report),
				},
				context,
			);
		},
		// maxTurns stops a model that keeps calling tools without answering.
		defaults: { model: this.ai(this.env.MODEL), maxTurns: 24 },
	});

	readonly webSockets: WebSockets = new WebSockets({
		callables: new ChatCallables(this),
		handlers: {
			onConnect: async (connection) => {
				await this.watch();
				connection.send(this.#frame());
			},
		},
	});

	readonly lifecycle = Lifecycle.install(this).use(this.webSockets).use(this.harness);

	/** Read straight from OpenSandbox, not through the model. */
	async listSandboxes(): Promise<SandboxRow[]> {
		const manager = SandboxManager.create({
			connectionConfig: new ConnectionConfig({ domain: this.env.OPEN_SANDBOX_DOMAIN, apiKey: this.env.OPEN_SANDBOX_API_KEY, requestTimeoutSeconds: 15 }),
		});
		const page = await manager.listSandboxInfos();
		return page.items.map((s) => ({
			id: s.id,
			state: s.status.state,
			created: new Date(s.createdAt).toISOString(),
			expires: s.expiresAt ? new Date(s.expiresAt).toISOString() : null,
			mine: s.metadata?.["created-by"] === "chat-agent",
		}));
	}

	/** OpenSandbox's own record of a sandbox, joined with where Kubernetes says it runs. */
	async describeSandbox(id: string): Promise<SandboxDetails> {
		const manager = SandboxManager.create({
			connectionConfig: new ConnectionConfig({ domain: this.env.OPEN_SANDBOX_DOMAIN, apiKey: this.env.OPEN_SANDBOX_API_KEY, requestTimeoutSeconds: 15 }),
		});
		const [info, placement] = await Promise.all([manager.getSandboxInfo(id), placementOf(id, this.env.KUBE_API_URL || "http://127.0.0.1:18093")]);
		return {
			id: info.id,
			state: info.status.state,
			message: info.status.message ?? info.status.reason ?? null,
			created: new Date(info.createdAt).toISOString(),
			expires: info.expiresAt ? new Date(info.expiresAt).toISOString() : null,
			mine: info.metadata?.["created-by"] === "chat-agent",
			metadata: info.metadata ?? {},
			placement,
		};
	}

	// ---- the conversation, sent to the pages -----------------------------------

	#watch: ConversationWatch | undefined;
	#opening: Promise<void> | undefined;
	#view: ConversationView | undefined;

	/** After a restart: pages that stayed connected need a watch again. */
	async onStart(): Promise<void> {
		for (const _ of this.webSockets.getConnections()) {
			await this.watch();
			this.#broadcast();
			break;
		}
	}

	/** Follows the session, once. A watch lives in memory and ends when Pi closes. */
	watch(): Promise<void> {
		if (this.#watch) return Promise.resolve();
		this.#opening ??= (async () => {
			try {
				const watch = await this.harness.session().watch();
				this.#watch = watch;
				this.#view = watch.value;
				watch.start(async (call) => {
					if (call.kind !== "value") return;
					this.#view = call.value;
					this.#broadcast();
				});
				void watch.closed.then(() => {
					if (this.#watch === watch) this.#watch = undefined;
				});
			} finally {
				this.#opening = undefined;
			}
		})();
		return this.#opening;
	}

	#frame(): string {
		const message: ServerMessage = { type: "view", view: this.#project() };
		return JSON.stringify(message);
	}

	#broadcast(): void {
		const frame = this.#frame();
		for (const connection of this.webSockets.getConnections()) {
			try {
				connection.send(frame);
			} catch {
				// The connection closed between the listing and the send.
			}
		}
	}

	/** Pi's view of the session, as what the page shows. */
	#project(): ChatView {
		const view = this.#view;
		const live = (view?.docs["pi.live"] ?? {}) as LiveState;
		const entries = view?.entries ?? [];
		// A reset starts a new context: show from the newest one.
		const from = entries.findLastIndex((entry) => entry.kind === "pi.reset");
		const messages = projectEntries(from === -1 ? entries : entries.slice(from + 1));
		const partial = live.generation?.message as AssistantMessage | undefined;
		const failed = live.runFailure;
		return {
			messages,
			live: partial ? textOf(partial) : null,
			running: live.run !== undefined,
			tools: (live.tools ?? []).filter((slot) => slot.status === "running").map((slot) => ({ callId: slot.callId, name: slot.name })),
			approvals: [...this.#approvals.values()].map(({ approval }) => approval),
			error:
				failed === undefined || failed.reason === "aborted"
					? null
					: `Not answered: ${failed.reason}${failed.detail === undefined ? "" : `: ${failed.detail}`}`,
			model: this.env.MODEL,
		};
	}

	// ---- approvals ---------------------------------------------------------------

	// Pi has no approval step for tool calls. A tool that needs one waits here,
	// in memory, until the page answers. If the object restarts meanwhile, Pi
	// ends the tool call as interrupted and nothing is done.
	readonly #approvals = new Map<string, { approval: Approval; settle: (approved: boolean) => void }>();

	#askApproval(tool: string, input: Record<string, string>, signal: AbortSignal | undefined): Promise<boolean> {
		const id = crypto.randomUUID();
		return new Promise<boolean>((resolve) => {
			const settle = (approved: boolean) => {
				if (!this.#approvals.delete(id)) return;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.#broadcast();
				resolve(approved);
			};
			const onAbort = () => settle(false);
			const timer = setTimeout(() => settle(false), APPROVAL_TIMEOUT_MS);
			signal?.addEventListener("abort", onAbort);
			this.#approvals.set(id, { approval: { id, tool, input }, settle });
			this.#broadcast();
			if (signal?.aborted) settle(false);
		});
	}

	answerApproval(id: string, approved: boolean): void {
		const waiting = this.#approvals.get(id);
		if (!waiting) throw new Error("This approval is no longer waiting.");
		waiting.settle(approved);
	}

	rejectApprovals(): void {
		for (const { settle } of [...this.#approvals.values()]) settle(false);
	}
}

/** "python=tpl-1,docker=tpl-2" as { python: "tpl-1", docker: "tpl-2" }. */
function templatesFrom(setting: string | undefined): Record<string, string> {
	const pairs = (setting ?? "").split(",").map((pair) => pair.trim().split("="));
	return Object.fromEntries(pairs.filter((pair) => pair.length === 2 && pair[0] && pair[1]));
}

function textOf(message: { content: unknown }): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.map((part: { type: string; text?: string }) => (part.type === "text" ? (part.text ?? "") : ""))
		.join("");
}

/** Pi's transcript entries as chat rows. A tool result row carries the call's input. */
function projectEntries(entries: readonly EntryRecord[]): ChatMessage[] {
	const inputs = new Map<string, unknown>();
	const rows: ChatMessage[] = [];
	for (const entry of entries) {
		const message = entry.model?.[0];
		if (message === undefined || entry.kind === "pi.system") continue;
		const id = String(entry.id);
		switch (message.role) {
			case "user":
				rows.push({ id, role: "user", text: textOf(message) });
				break;
			case "assistant": {
				for (const part of message.content) if (part.type === "toolCall") inputs.set(part.id, part.arguments);
				const text = textOf(message);
				if (message.errorMessage) rows.push({ id, role: "notice", text: `Model error: ${message.errorMessage}` });
				else if (text.trim() !== "") rows.push({ id, role: "assistant", text });
				break;
			}
			case "toolResult":
				rows.push({
					id,
					role: "tool",
					text: textOf(message),
					tool: { name: message.toolName, input: inputs.get(message.toolCallId) ?? {}, isError: message.isError },
				});
				break;
		}
	}
	return rows;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		// A sandbox's port, opened in a browser: http://<sandbox>-<port>.localhost:<port>/
		const proxied = await proxySandboxPort(request, env);
		if (proxied) return proxied;
		// A shell in a sandbox, for the terminal in the page: /terminal/<sandbox>
		const terminal = await openTerminal(request, env);
		if (terminal) return terminal;
		// The agent's WebSocket, then the chat page itself.
		return (await routeAgentRequest(request, env)) ?? env.ASSETS.fetch(request);
	},
} satisfies ExportedHandler<Env>;
