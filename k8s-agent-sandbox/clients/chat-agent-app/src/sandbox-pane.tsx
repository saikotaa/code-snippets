import { useCallback, useEffect, useState } from "react";
import { TerminalView } from "./terminal-view";
import type { SandboxDetails, SandboxRow } from "./view";

interface Props {
	/** Reads the sandboxes straight from OpenSandbox, through the agent. */
	load: () => Promise<SandboxRow[]>;
	/** Reads one sandbox in full, with the pod and node it runs on. */
	describe: (id: string) => Promise<SandboxDetails>;
	connected: boolean;
	/** Changes whenever the agent did something: the list is read again then. */
	activity: unknown;
}

const REFRESH_MS = 5000;

function age(iso: string, now: number): string {
	const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
	if (seconds < 90) return `${seconds} s`;
	if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
	return `${Math.round(seconds / 3600)} h`;
}

function left(iso: string | null, now: number): string {
	if (!iso) return "never";
	const seconds = Math.round((Date.parse(iso) - now) / 1000);
	if (seconds <= 0) return "now";
	return seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/**
 * The right-hand pane, top to bottom: every sandbox in a table, the details
 * of the one that is selected, and a shell in it once "Open shell" is pressed.
 */
export function SandboxPane({ load, describe, connected, activity }: Props) {
	const [rows, setRows] = useState<SandboxRow[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [selected, setSelected] = useState<string | null>(null);
	const [details, setDetails] = useState<SandboxDetails | null>(null);
	const [detailsError, setDetailsError] = useState<string | null>(null);
	const [shell, setShell] = useState(false);
	const [now, setNow] = useState(Date.now());

	const refresh = useCallback(() => {
		if (!connected) return;
		load().then(
			(list) => {
				setRows(list.sort((a, b) => b.created.localeCompare(a.created)));
				setError(null);
				setNow(Date.now());
			},
			(e: unknown) => setError(e instanceof Error ? e.message : String(e)),
		);
	}, [load, connected]);

	useEffect(() => {
		refresh();
		const timer = setInterval(refresh, REFRESH_MS);
		return () => clearInterval(timer);
	}, [refresh]);
	// Right after the agent created, paused or deleted something.
	useEffect(refresh, [activity, refresh]);

	const current = rows?.find((row) => row.id === selected);
	const running = current?.state === "Running";

	// The selected sandbox is gone: nothing to show any more.
	useEffect(() => {
		if (selected && rows && !current) setSelected(null);
	}, [selected, rows, current]);
	// It stopped running (paused, failed): its shell cannot go on.
	useEffect(() => {
		if (shell && rows && !running) setShell(false);
	}, [shell, rows, running]);

	// Details are read when a row is picked and again whenever its state
	// changes: a pause takes the sandbox off its pod, a resume may move it.
	const state = current?.state;
	useEffect(() => {
		if (!selected) {
			setDetails(null);
			setDetailsError(null);
			return;
		}
		let stale = false;
		describe(selected).then(
			(d) => {
				if (stale) return;
				setDetails(d);
				setDetailsError(null);
			},
			(e: unknown) => {
				if (!stale) setDetailsError(e instanceof Error ? e.message : String(e));
			},
		);
		return () => {
			stale = true;
		};
	}, [selected, state, describe]);

	const pick = (id: string) => {
		setShell(false);
		setSelected(id === selected ? null : id);
	};

	return (
		<aside className="sandboxes">
			<header>
				<h2>Sandboxes</h2>
				<span className="status">{rows === null ? "loading…" : `${rows.length} in OpenSandbox`}</span>
				<button type="button" className="quiet" onClick={refresh}>
					Refresh
				</button>
			</header>

			{error && <p className="notice error">Cannot read the sandboxes: {error}</p>}

			<div className="table-scroll">
				<table>
					<thead>
						<tr>
							<th>Sandbox</th>
							<th>State</th>
							<th>Age</th>
							<th>Expires in</th>
						</tr>
					</thead>
					<tbody>
						{rows?.length === 0 && (
							<tr>
								<td colSpan={4} className="none">
									No sandboxes. Ask the agent to create one.
								</td>
							</tr>
						)}
						{rows?.map((row) => (
							<tr key={row.id} className={row.id === selected ? "selected" : undefined} onClick={() => pick(row.id)}>
								<td>
									{/* The button makes the row reachable by keyboard; the whole row takes the click. */}
									<button
										type="button"
										className="row-pick"
										aria-pressed={row.id === selected}
										title={`Show details of ${row.id}`}
										onClick={(event) => {
											event.stopPropagation();
											pick(row.id);
										}}
									>
										<code>{row.id.slice(0, 12)}…</code>
									</button>
									{!row.mine && <span className="tag">not this agent's</span>}
								</td>
								<td>
									<span className={`state ${row.state.toLowerCase()}`}>{row.state}</span>
								</td>
								<td>{age(row.created, now)}</td>
								<td>{left(row.expires, now)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>

			{!selected && <p className="hint">Click a sandbox to see where it runs and to open a shell in it.</p>}

			{selected && (
				<section className="details" aria-label={`Details of ${selected}`}>
					<header>
						<h3>
							<code>{selected}</code>
						</h3>
						<button
							type="button"
							className={shell ? "quiet" : undefined}
							disabled={!running}
							title={running ? undefined : "A shell needs a running sandbox"}
							onClick={() => setShell(!shell)}
						>
							{shell ? "Close shell" : "Open shell"}
						</button>
					</header>
					{detailsError && <p className="notice error">Cannot read this sandbox: {detailsError}</p>}
					{!details && !detailsError && <p className="notice">Reading…</p>}
					{details && <Details details={details} />}
				</section>
			)}

			{/* key: a new shell when another sandbox is picked. */}
			{selected && shell && <TerminalView key={selected} sandboxId={selected} />}
		</aside>
	);
}

function Details({ details }: { details: SandboxDetails }) {
	const p = details.placement;
	const node = p.node ? [p.instanceType, p.zone, p.capacity].filter(Boolean).join(", ") : "";
	const rows: [string, string | undefined][] = [
		["State", details.message ? `${details.state}: ${details.message}` : details.state],
		["Started from", p.image],
		["Pool", p.pool],
		["Pod", p.pod && (p.podIp ? `${p.pod} (${p.podIp})` : p.pod)],
		["Node", p.node && (node ? `${p.node} (${node})` : p.node)],
		["Node group", p.nodeGroup],
		["Node system", p.nodeOs],
		["MicroVM", p.runtime && (p.routeGeneration ? `${p.runtime}, route generation ${p.routeGeneration}` : p.runtime)],
		["Created", `${clock(details.created)} (${details.created})`],
		["Expires", details.expires ? `${clock(details.expires)} (${details.expires})` : "never"],
		["Labels", Object.entries(details.metadata).map(([key, value]) => `${key}=${value}`).join(", ") || undefined],
	];
	return (
		<>
			<dl>
				{rows
					.filter(([, value]) => value)
					.map(([name, value]) => (
						<div key={name}>
							<dt>{name}</dt>
							<dd>{value}</dd>
						</div>
					))}
			</dl>
			{p.note && <p className="notice">{p.note}</p>}
		</>
	);
}
