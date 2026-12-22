import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";

// execd's frames (OpenSandbox, components/execd/PTY.md): binary frames start
// with one byte that says what follows; text frames are JSON.
const STDIN = 0x00;
const STDOUT = 0x01;
const STDERR = 0x02;

/** A shell in one sandbox. A new shell starts each time this is mounted. */
export function TerminalView({ sandboxId }: { sandboxId: string }) {
	const box = useRef<HTMLDivElement>(null);
	const [status, setStatus] = useState("connecting…");

	useEffect(() => {
		if (!box.current) return;
		const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
		const term = new Terminal({
			cursorBlink: true,
			fontSize: 13,
			fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
			theme: dark ? { background: "#161615", foreground: "#ecebe7" } : { background: "#ffffff", foreground: "#1c1b19", cursor: "#1c1b19", selectionBackground: "#cfe0f7" },
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(box.current);
		fit.fit();

		const scheme = window.location.protocol === "https:" ? "wss" : "ws";
		const socket = new WebSocket(`${scheme}://${window.location.host}/terminal/${sandboxId}`);
		socket.binaryType = "arraybuffer";
		const encoder = new TextEncoder();
		const resize = () => {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
		};

		socket.addEventListener("open", () => {
			setStatus("connected");
			resize();
			term.focus();
		});
		socket.addEventListener("message", (event) => {
			if (typeof event.data === "string") {
				try {
					const frame = JSON.parse(event.data) as { type?: string; exit_code?: number; error?: string; message?: string };
					if (frame.type === "exit") setStatus(`shell ended (exit code ${frame.exit_code ?? "?"})`);
					else if (frame.type === "error") setStatus(`error: ${frame.error ?? frame.message ?? "unknown"}`);
				} catch {
					// Not JSON: nothing to show.
				}
				return;
			}
			const bytes = new Uint8Array(event.data as ArrayBuffer);
			if (bytes[0] === STDOUT || bytes[0] === STDERR) term.write(bytes.subarray(1));
		});
		socket.addEventListener("close", (event) => {
			setStatus((now) => (now.startsWith("shell ended") || now.startsWith("error") ? now : `disconnected${event.reason ? `: ${event.reason}` : ""}`));
		});
		socket.addEventListener("error", () => setStatus("cannot connect: is the sandbox running, and is OpenSandbox forwarded?"));

		const typed = term.onData((data) => {
			if (socket.readyState !== WebSocket.OPEN) return;
			const body = encoder.encode(data);
			const frame = new Uint8Array(body.length + 1);
			frame[0] = STDIN;
			frame.set(body, 1);
			socket.send(frame);
		});
		const resized = term.onResize(resize);
		const observer = new ResizeObserver(() => fit.fit());
		observer.observe(box.current);

		return () => {
			observer.disconnect();
			typed.dispose();
			resized.dispose();
			socket.close(1000, "terminal closed");
			term.dispose();
		};
	}, [sandboxId]);

	return (
		<div className="terminal">
			<p className="terminal-status">
				<code>{sandboxId}</code> · {status}
			</p>
			<div ref={box} className="terminal-box" />
		</div>
	);
}
