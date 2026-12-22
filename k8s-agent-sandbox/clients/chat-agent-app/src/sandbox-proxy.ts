// Lets a browser open a port of a sandbox.
//
// OpenSandbox's gateway finds the sandbox by a request header
// (OpenSandbox-Ingress-To), which carries a signed route. A browser cannot
// send that header from its address bar. So this Worker takes requests for
//
//   http://<sandbox id>-<port>.localhost:<this app's port>/any/path
//
// asks OpenSandbox for the route of that sandbox and port, and passes the
// request on to the gateway with the header set. Browsers resolve every
// *.localhost name to this machine, so no DNS or hosts entry is needed, and
// the sandbox's site sits at the root of its own origin: absolute paths,
// cookies and redirects work as the site expects.
//
// For local use. Anyone who can reach this app can reach every port of every
// sandbox the API key can see.
import { ConnectionConfig, Sandbox } from "@alibaba-group/opensandbox";

const HOST = /^(fsb-[0-9a-f-]{36})-(\d{1,5})\.localhost$/;

/** `http://fsb-…-8080.localhost:5173/`: the address to give to a person. */
export function browserUrl(sandboxId: string, port: number, appPort: string): string {
	return `http://${sandboxId}-${port}.localhost:${appPort}/`;
}

export interface Route {
	endpoint: string;
	headers: Record<string, string>;
	expires: number;
}

// A route stays valid until the sandbox is paused and resumed; then
// OpenSandbox hands out a new one. Kept for a short time only.
const routes = new Map<string, Route>();
const ROUTE_TTL_MS = 60_000;
const ROUTE_LOOKUP_MS = 10_000;

/** The gateway address and header for one port of one sandbox. */
export async function routeFor(sandboxId: string, port: number, env: Env, fresh: boolean): Promise<Route> {
	const key = `${sandboxId}:${port}`;
	const cached = routes.get(key);
	if (!fresh && cached && cached.expires > Date.now()) return cached;
	// Asking for a route of a sandbox that is gone can wait a long time: give up early.
	const lookup = (async () => {
		const sandbox = await Sandbox.connect({
			sandboxId,
			connectionConfig: new ConnectionConfig({ domain: env.OPEN_SANDBOX_DOMAIN, apiKey: env.OPEN_SANDBOX_API_KEY, requestTimeoutSeconds: 10 }),
		});
		return sandbox.getEndpoint(port);
	})();
	const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("OpenSandbox gave no route within 10 seconds")), ROUTE_LOOKUP_MS));
	const endpoint = await Promise.race([lookup, timeout]);
	const route = { endpoint: endpoint.endpoint, headers: endpoint.headers ?? {}, expires: Date.now() + ROUTE_TTL_MS };
	routes.set(key, route);
	return route;
}

function explain(status: number, title: string, detail: string): Response {
	return new Response(`${title}\n\n${detail}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/** Handles a request for a sandbox port, or returns null when the request is not one. */
export async function proxySandboxPort(request: Request, env: Env): Promise<Response | null> {
	const url = new URL(request.url);
	const match = HOST.exec(url.hostname);
	if (!match) return null;
	const sandboxId = match[1];
	const port = Number(match[2]);

	// The body can be sent once, and a stale route is tried a second time.
	const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
	const send = async (route: Route) => {
		const headers = new Headers(request.headers);
		headers.delete("host");
		for (const [name, value] of Object.entries(route.headers)) headers.set(name, value);
		// Redirects go back to the browser, which follows them on this origin.
		return fetch(`http://${route.endpoint}${url.pathname}${url.search}`, { method: request.method, headers, body, redirect: "manual" });
	};

	try {
		let response = await send(await routeFor(sandboxId, port, env, false));
		// The gateway refuses a route that is no longer the sandbox's current
		// one (after a pause and resume): ask for the new one, once.
		if (response.status === 401 || response.status === 403) {
			response = await send(await routeFor(sandboxId, port, env, true));
		}
		if (response.status === 502 || response.status === 503) {
			return explain(
				502,
				`Nothing answers on port ${port} of sandbox ${sandboxId}.`,
				"Start a server on that port inside the sandbox, listening on 0.0.0.0, and reload. A paused sandbox does not answer either: resume it first.",
			);
		}
		return response;
	} catch (e) {
		routes.delete(`${sandboxId}:${port}`);
		const message = e instanceof Error ? e.message : String(e);
		return explain(
			502,
			`Cannot reach port ${port} of sandbox ${sandboxId}.`,
			`${message}\n\nCheck that the sandbox exists and runs, and that OpenSandbox is forwarded (mise run opensandbox:forward <cluster>).`,
		);
	}
}
