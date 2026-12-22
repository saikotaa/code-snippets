// A shell in a sandbox, for the terminal in the page.
//
// OpenSandbox's daemon in every sandbox (execd) offers an interactive shell
// over a WebSocket (its "PTY sessions"). It sits behind OpenSandbox's
// gateway, which wants a signed route in a request header, and a browser
// cannot set headers on a WebSocket. So the page connects here:
//
//   ws://<this app>/terminal/<sandbox id>
//
// and this Worker opens the shell at the gateway with the header, then
// passes frames both ways without looking at them. The frame format is
// execd's own and is handled in the page (src/terminal-view.tsx).
//
// It is a shell through OpenSandbox, not SSH: no keys, no SSH server in the
// sandbox. For local use: whoever reaches this app gets a root shell in
// every sandbox the API key can see.
import { routeFor } from "./sandbox-proxy";

const PATH = /^\/terminal\/(fsb-[0-9a-f-]{36})$/;
/** The port execd listens on in every sandbox. */
const EXECD_PORT = 44772;

/** Handles a terminal request, or returns null when the request is not one. */
export async function openTerminal(request: Request, env: Env): Promise<Response | null> {
	const match = PATH.exec(new URL(request.url).pathname);
	if (!match) return null;
	if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
		return new Response("This address is a WebSocket: open it from the terminal in the page.\n", { status: 426 });
	}
	const sandboxId = match[1];

	let upstream: WebSocket;
	let endSession: () => void;
	try {
		const route = await routeFor(sandboxId, EXECD_PORT, env, true);
		const base = `http://${route.endpoint}`;
		// 1. A session. The shell itself starts when the WebSocket opens.
		const created = await fetch(`${base}/pty`, {
			method: "POST",
			headers: { ...route.headers, "content-type": "application/json" },
			body: JSON.stringify({ cwd: "/" }),
		});
		if (!created.ok) throw new Error(`the sandbox refused a shell session: HTTP ${created.status} ${(await created.text()).slice(0, 200)}`);
		const { session_id: sessionId } = (await created.json()) as { session_id: string };
		endSession = () => {
			void fetch(`${base}/pty/${sessionId}`, { method: "DELETE", headers: route.headers }).catch(() => undefined);
		};
		// 2. Its WebSocket, through the gateway.
		const opened = await fetch(`${base}/pty/${sessionId}/ws`, { headers: { ...route.headers, upgrade: "websocket" } });
		if (!opened.webSocket) {
			endSession();
			throw new Error(`the gateway did not open a WebSocket: HTTP ${opened.status}`);
		}
		upstream = opened.webSocket;
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		return new Response(`Cannot open a shell in ${sandboxId}: ${message}\n`, { status: 502 });
	}

	const pair = new WebSocketPair();
	const page = pair[1];
	page.accept();
	upstream.accept();

	// Binary frames can arrive as Blob objects, depending on the runtime's
	// settings. Sending a Blob on would send its name as text, so each frame
	// is turned into bytes first, and frames are sent in the order they came.
	const forward = (from: WebSocket, to: WebSocket) => {
		try {
			from.binaryType = "arraybuffer";
		} catch {
			// Not settable here: the Blob case below covers it.
		}
		let queue = Promise.resolve();
		from.addEventListener("message", (event) => {
			const data: unknown = event.data;
			queue = queue.then(async () => {
				const frame = data instanceof Blob ? await data.arrayBuffer() : (data as string | ArrayBuffer);
				try {
					to.send(frame);
				} catch {
					// The other side is gone; its close handler ends this side.
				}
			});
		});
	};
	forward(page, upstream);
	forward(upstream, page);

	let closed = false;
	const close = (other: WebSocket, code: number, reason: string) => {
		if (closed) return;
		closed = true;
		try {
			// 1000 to 4999, without the codes a program may not send itself.
			other.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000, reason.slice(0, 100));
		} catch {
			// Already closed.
		}
		endSession();
	};
	page.addEventListener("close", (event) => close(upstream, event.code, event.reason));
	upstream.addEventListener("close", (event) => close(page, event.code, event.reason));
	page.addEventListener("error", () => close(upstream, 1011, "page connection failed"));
	upstream.addEventListener("error", () => close(page, 1011, "sandbox connection failed"));

	return new Response(null, { status: 101, webSocket: pair[0] });
}
