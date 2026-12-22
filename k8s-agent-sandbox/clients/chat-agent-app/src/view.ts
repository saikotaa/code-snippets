// What the page shows for the conversation. The agent builds it from Pi's
// view of the session and sends it to every connected page on each change.

export interface ChatMessage {
	id: string;
	role: "user" | "assistant" | "tool" | "notice";
	text: string;
	/** Set for role "tool": one finished tool call. */
	tool?: { name: string; input: unknown; isError: boolean };
}

/** A tool call that waits for the user's yes or no. */
export interface Approval {
	id: string;
	tool: string;
	input: Record<string, string>;
}

export interface ChatView {
	messages: ChatMessage[];
	/** The answer being written now. */
	live: string | null;
	/** True while the agent works on an answer. */
	running: boolean;
	/** Tool calls running now. */
	tools: { callId: string; name: string }[];
	approvals: Approval[];
	/** Why the last run ended without an answer. */
	error: string | null;
	model: string;
}

export type ServerMessage = { type: "view"; view: ChatView };

/** One row of the sandbox table. */
export interface SandboxRow {
	id: string;
	state: string;
	created: string;
	expires: string | null;
	/** Created by this agent, not by another client of the same OpenSandbox. */
	mine: boolean;
}

/** Everything known about one sandbox, for the details box. */
export interface SandboxDetails extends SandboxRow {
	/** Why it is in this state, in OpenSandbox's words. */
	message: string | null;
	metadata: Record<string, string>;
	placement: import("./placement").Placement;
}
