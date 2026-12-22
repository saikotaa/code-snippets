// End-to-end check of the chat agent against OpenSandbox. It talks to the
// agent the way the page does: it sends chat messages, the model picks the
// tools, and this script prints each tool call with the time it took.
//
//   npm run dev                 (terminal 1; needs opensandbox:forward too)
//   npm run e2e                 (terminal 2)
//   npm run e2e -- docker       only the Docker part
//
// It approves deletions by itself, so it leaves no sandbox behind.
import { AgentClient } from "agents/client";

const host = process.env.AGENT_HOST ?? "localhost:5173";
const only = process.argv[2];
const client = new AgentClient({ agent: "SandboxAgent", name: `e2e-${Date.now().toString(36)}`, host, protocol: "ws" });

let view = { messages: [], approvals: [], running: false, error: null };
client.addEventListener("message", (event) => {
	try {
		const message = JSON.parse(event.data);
		if (message.type === "view") view = message.view;
	} catch {
		// A frame of the Agents protocol, not ours.
	}
});
await client.ready;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const timings = [];
let seen = 0;
/** The last address expose_port returned: { endpoint, headers }. */
let exposed = null;

/** Fetches the exposed address from this machine, the way an outside client would. */
async function checkExposed(step) {
	if (!exposed) return console.log(`\n== ${step}\n  skipped: the agent exposed no port`);
	const started = Date.now();
	try {
		const response = await fetch(`http://${exposed.endpoint}/`, { headers: exposed.headers });
		const body = await response.text();
		const secs = Math.round((Date.now() - started) / 10) / 100;
		timings.push({ step, tool: "(fetch from here)", input: exposed.endpoint, seconds: secs, failed: !response.ok });
		console.log(`\n== ${step}\n  ${response.ok ? "ok    " : "FAILED"} GET http://${exposed.endpoint}/ -> ${response.status}  ${secs} s`);
		console.log(`         ${body.replace(/\s+/g, " ").slice(0, 160)}`);
	} catch (e) {
		timings.push({ step, tool: "(fetch from here)", input: exposed.endpoint, seconds: null, failed: true });
		console.log(`\n== ${step}\n  FAILED GET http://${exposed.endpoint}/: ${e.message}`);
	}
}

/** Sends one message, answers approvals, waits until the agent is done, prints what it did. */
async function say(step, text) {
	console.log(`\n== ${step}\n> ${text}`);
	const started = Date.now();
	await client.stub.send(text);
	// The run starts a moment after the message is accepted.
	for (let i = 0; i < 40 && !view.running; i++) await sleep(100);
	const deadline = Date.now() + 15 * 60_000;
	while (view.running) {
		for (const approval of view.approvals) {
			console.log(`  (approving ${approval.tool} ${JSON.stringify(approval.input)})`);
			await client.stub.answer(approval.id, true).catch(() => undefined);
		}
		if (Date.now() > deadline) throw new Error(`step "${step}" did not finish in 15 minutes`);
		await sleep(250);
	}
	await sleep(300);
	for (const message of view.messages.slice(seen)) {
		if (message.role === "tool") {
			let secs = null;
			let summary = message.text.replace(/\s+/g, " ");
			try {
				const result = JSON.parse(message.text);
				secs = result.seconds ?? null;
				const { seconds: _s, ...rest } = result;
				summary = JSON.stringify(rest);
			} catch {
				// An error result is plain text.
			}
			const input = JSON.stringify(message.tool.input);
			timings.push({ step, tool: message.tool.name, input, seconds: secs, failed: message.tool.isError });
			if (message.tool.name === "expose_port" && !message.tool.isError) {
				try {
					exposed = JSON.parse(message.text);
				} catch {
					// Not JSON: nothing to check.
				}
			}
			console.log(`  ${message.tool.isError ? "FAILED" : "ok    "} ${message.tool.name} ${input.slice(0, 110)}  ${secs === null ? "" : `${secs} s`}`);
			console.log(`         ${summary.slice(0, 420)}`);
		} else if (message.role === "assistant") {
			console.log(`  agent: ${message.text.replace(/\s+/g, " ").slice(0, 300)}`);
		} else if (message.role === "notice") {
			console.log(`  notice: ${message.text.slice(0, 300)}`);
		}
	}
	seen = view.messages.length;
	if (view.error) console.log(`  run error: ${view.error}`);
	console.log(`  (step took ${((Date.now() - started) / 1000).toFixed(1)} s with the model's turns)`);
}

try {
	if (only !== "docker" && only !== "restore") {
		await say("create", "Create a python sandbox.");
		await say("exec", "In that sandbox run this command and show me the output: uname -r; python3 --version; nproc; free -m | sed -n 2p");
		await say(
			"counter",
			"Start this in the background in the sandbox: sh -c 'i=0; while true; do i=$((i+1)); echo $i > /dev/shm/count; sleep 1; done' . Then wait about 5 seconds with a command `sleep 5` and read the file /dev/shm/count.",
		);
		await say("pause", "Pause the sandbox.");
		await sleep(20_000);
		await say("resume", "Resume the sandbox, then read /dev/shm/count again and tell me the number.");
		await say("snapshot", "Take a snapshot of the sandbox, named e2e. Then list snapshots.");
		await say("restore", "Create a new sandbox from that snapshot. In the new sandbox, read /dev/shm/count twice, 3 seconds apart, and tell me both numbers.");
	}
	if (only === "restore") {
		await say("restore", "List snapshots. Create a new sandbox from the snapshot named e2e. In the new sandbox, read /dev/shm/count twice, 3 seconds apart, and tell me both numbers.");
	}
	if (only !== "basic" && only !== "restore") {
		await say("docker-create", "Create a docker sandbox.");
		await say(
			"docker-daemon",
			"In the docker sandbox start the Docker daemon in the background with: dockerd > /var/log/dockerd.log 2>&1 . Then run: sleep 8; docker info --format '{{.ServerVersion}} {{.Driver}} {{.CgroupVersion}}' . If that fails, show me the last 15 lines of /var/log/dockerd.log.",
		);
		await say("docker-run", "In the docker sandbox run: docker run --rm public.ecr.aws/docker/library/hello-world:latest | head -3");
		await say(
			"docker-port",
			"In the docker sandbox run: docker run -d --name web -p 8080:80 public.ecr.aws/docker/library/nginx:alpine . Then run: sleep 3; wget -q -O- http://127.0.0.1:8080 | head -4 . Then expose port 8080 and give me the address.",
		);
		await checkExposed("port-outside");
	}
	await say("cleanup", "List my sandboxes and delete every one of them.");
} finally {
	console.log("\n== timings (seconds, as each tool measured them)");
	for (const t of timings) {
		console.log(`${t.step.padEnd(14)} ${t.tool.padEnd(17)} ${String(t.seconds ?? "-").padStart(7)}  ${t.failed ? "FAILED" : ""} ${t.input.slice(0, 70)}`);
	}
	client.close();
}
process.exit(0);
