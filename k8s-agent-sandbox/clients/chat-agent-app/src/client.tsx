import type { AgentStub } from "agents/client";
import { useAgent } from "agents/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { SandboxPane } from "./sandbox-pane";
import type { ChatCallables } from "./server";
import type { ChatView, ServerMessage } from "./view";

const suggestions = ["Create a python sandbox", "List my sandboxes", "Start a web server on port 8000 in my sandbox and give me a link"];

const EMPTY: ChatView = { messages: [], live: null, running: false, tools: [], approvals: [], error: null, model: "" };

function Chat() {
	// One conversation per name: http://localhost:5173/?chat=work. Tabs with the
	// same name share one agent instance, its history and its approval prompts.
	const chat = new URLSearchParams(window.location.search).get("chat") ?? "default";
	const [view, setView] = useState<ChatView>(EMPTY);
	const [failure, setFailure] = useState<string | null>(null);
	const [connected, setConnected] = useState(false);

	const agent = useAgent({
		agent: "SandboxAgent",
		name: chat,
		onOpen: () => setConnected(true),
		onClose: () => setConnected(false),
		onMessage: (event) => {
			if (typeof event.data !== "string") return;
			try {
				const message = JSON.parse(event.data) as ServerMessage;
				// Other frames on this socket belong to the Agents protocol.
				if (message.type === "view") setView(message.view);
			} catch {
				// Not JSON: not ours.
			}
		},
	});
	const calls = agent.stub as AgentStub<ChatCallables>;

	/** Runs a call on the agent and shows its error, if any. */
	const run = (call: () => Promise<unknown>) => {
		setFailure(null);
		call().catch((e: unknown) => setFailure(e instanceof Error ? e.message : String(e)));
	};
	const send = (text: string) => run(() => calls.send(text));
	// Stable identity: the pane's timer must not restart on every render.
	const stub = useRef(calls);
	stub.current = calls;
	const loadSandboxes = useCallback(() => stub.current.sandboxes(), []);
	const describeSandbox = useCallback((id: string) => stub.current.sandbox(id), []);

	const end = useRef<HTMLDivElement>(null);
	useEffect(() => {
		end.current?.scrollIntoView({ block: "end" });
	}, [view]);

	const idle = !view.running && view.messages.length === 0;

	return (
		<div className="layout">
		<main>
			<header>
				<h1>Sandbox chat agent</h1>
				<span className="status">{connected ? view.model : "connecting…"}</span>
				<button type="button" className="quiet" onClick={() => run(() => calls.clear())}>
					Clear history
				</button>
			</header>

			<section className="messages">
				{idle && (
					<div className="empty">
						<p>Ask for a sandbox.</p>
						{suggestions.map((s) => (
							<button key={s} type="button" className="quiet" onClick={() => send(s)}>
								{s}
							</button>
						))}
					</div>
				)}

				{view.messages.map((msg) => {
					if (msg.role === "tool" && msg.tool) {
						return (
							<details key={msg.id} className={msg.tool.isError ? "tool error" : "tool"}>
								<summary>
									{msg.tool.name}({compact(msg.tool.input)}) {msg.tool.isError ? "failed" : "done"}
								</summary>
								<pre>{msg.text}</pre>
							</details>
						);
					}
					if (msg.role === "notice") {
						return (
							<p key={msg.id} className="notice">
								{msg.text}
							</p>
						);
					}
					return (
						<article key={msg.id} className={msg.role}>
							<strong>{msg.role === "user" ? "You" : "Agent"}</strong>
							<p>{msg.text}</p>
						</article>
					);
				})}

				{view.tools.map((tool) => (
					<p key={tool.callId} className="tool running">
						{tool.name} running…
					</p>
				))}

				{/* A tool that changes something waits here for the user. */}
				{view.approvals.map((approval) => (
					<div key={approval.id} className="approval">
						<p>
							Approve <strong>{approval.tool}</strong>?
						</p>
						<pre>{JSON.stringify(approval.input, null, 2)}</pre>
						<button type="button" onClick={() => run(() => calls.answer(approval.id, true))}>
							Approve
						</button>
						<button type="button" className="quiet" onClick={() => run(() => calls.answer(approval.id, false))}>
							Reject
						</button>
					</div>
				))}

				{view.live !== null && view.live !== "" && (
					<article className="assistant">
						<strong>Agent</strong>
						<p>{view.live}</p>
					</article>
				)}
				{view.running && view.tools.length === 0 && view.approvals.length === 0 && !view.live && (
					<p className="notice">Agent is thinking…</p>
				)}

				{view.error && <p className="notice error">{view.error}</p>}
				{failure && <p className="notice error">{failure}</p>}
				<div ref={end} />
			</section>

			<form
				onSubmit={(e) => {
					e.preventDefault();
					const input = e.currentTarget.elements.namedItem("message") as HTMLInputElement;
					if (!input.value.trim()) return;
					// A message sent while the agent works is queued and answered next.
					send(input.value);
					input.value = "";
				}}
			>
				<input name="message" placeholder="Create a sandbox called demo" autoComplete="off" autoFocus />
				{view.running ? (
					<button type="button" className="quiet" onClick={() => run(() => calls.stop())}>
						Stop
					</button>
				) : (
					<button type="submit" disabled={!connected}>
						Send
					</button>
				)}
			</form>
		</main>
		<SandboxPane load={loadSandboxes} describe={describeSandbox} connected={connected} activity={view.messages.length + (view.running ? 1 : 0)} />
		</div>
	);
}

/** Tool input on one line: name="demo", size="large". */
function compact(input: unknown): string {
	if (input === null || typeof input !== "object") return "";
	return Object.entries(input)
		.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
		.join(", ");
}

export default function App() {
	return <Chat />;
}
