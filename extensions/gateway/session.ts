/**
 * Gateway-side session spawner: starts one deployed agent's persistent
 * engine session with the gateway bridge loaded. The child is the pinned pi
 * engine in RPC mode with the canonical child extension set plus
 * `extensions/gateway-agent/index.ts`; its env carries `PI_CODING_AGENT_DIR`
 * at `{data}/agent` (prepared at gateway boot) and `GATEWAY_BRIDGE_SOCKET`
 * naming the bridge socket the extension binds. The engine persists its own
 * JSONL session (a persistent session, never `--no-session`); wiring session
 * resume across gateway restarts is a later step, so `specPath` rides the
 * handle unused for now.
 *
 * Child lifetime rules inherited from the delegation/team spawn paths:
 * RPC-mode engine children EXIT when stdin EOFs, so the child's stdin stays
 * open for its whole lifetime; `stop()` ends it through stdin.end, then
 * SIGTERM, then SIGKILL, each stage racing the exit with a plain delayed
 * promise — never `Atomics.wait`, which starves the `child_process` event
 * stream and would deadlock the ladder.
 *
 * Socket discipline: `socketPath` is handed to the child verbatim. Unix
 * domain sun_path is 108 bytes including the NUL terminator, so callers
 * (gateway boot, tests) keep the path short; the socket binds mode 0600
 * inside a 0700 parent dir (created here), which is the bridge's access
 * gate — there is no frame-level auth.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { childExtensionArgs, resolveEngineBin } from "../engine-child.ts";
import { repoRoot } from "../registry.ts";

const STDERR_CAP = 64 * 1024;

/** Options for `spawnGatewaySession`; `data`, `specPath`, and `socketPath` are required. */
export interface GatewaySessionOptions {
	/** Gateway data root: the child's cwd, with its agent dir at `{data}/agent`. */
	data: string;
	/** Agent spec path; carried on the handle for the later resume wiring. */
	specPath: string;
	/** Bridge socket path passed to the child as `GATEWAY_BRIDGE_SOCKET` (keep it under 108 bytes). */
	socketPath: string;
	/**
	 * Optional `--model` override. Production leaves it unset (the engine
	 * resolves the agent dir's default); tests pin a fake provider model.
	 */
	model?: string;
	/** Per-stage grace window for `stop()` (default 5 seconds; tests shorten it). */
	graceMs?: number;
}

/** A live gateway session: the child, its paths, the exit signal, and `stop()`. */
export interface GatewaySessionHandle {
	child: ChildProcess;
	socketPath: string;
	agentDir: string;
	specPath: string;
	/** Resolves with the child's exit code (1 when the spawn itself failed). */
	exited: Promise<number>;
	/** Child stderr so far (capped tail) — spawn, boot, and bind diagnostics. */
	stderrText: () => string;
	stop: () => Promise<void>;
}

export function spawnGatewaySession(options: GatewaySessionOptions): GatewaySessionHandle {
	const { data, specPath, socketPath, model, graceMs = 5_000 } = options;
	const agentDir = path.join(data, "agent");
	// Gateway boot prepares the agent dir; the mkdir stays so a spawner call
	// outside boot still materializes it (idempotent, recursive).
	mkdirSync(agentDir, { recursive: true });
	// The 0700 parent dir plus the extension's 0600 socket chmod form the
	// access gate; recursive on an existing dir changes nothing.
	mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });

	const root = repoRoot();
	const args = [
		"--mode",
		"rpc",
		...(model === undefined ? [] : ["--model", model]),
		...childExtensionArgs(root),
		"--extension",
		path.join(root, "extensions", "gateway-agent", "index.ts"),
	];
	const child = spawn(resolveEngineBin(), args, {
		cwd: data,
		shell: false,
		stdio: ["pipe", "pipe", "pipe"],
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: agentDir,
			GATEWAY_BRIDGE_SOCKET: socketPath,
		},
	});

	const exited = new Promise<number>((resolve) => {
		child.on("error", () => resolve(1));
		child.on("close", (code) => resolve(code ?? 0));
	});

	// The child's stdout is the RPC event stream this task does not consume
	// (the bridge socket is the transport); it must be drained or a full pipe
	// buffer backpressures the engine mid-turn. Stderr is kept, capped, for
	// diagnostics (same cap as rpc.ts's child).
	child.stdout?.resume();
	let stderrText = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderrText = (stderrText + chunk.toString("utf8")).slice(-STDERR_CAP);
	});

	const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
	const exitWithin = (ms: number): Promise<boolean> =>
		Promise.race([exited.then(() => true), delay(ms).then(() => false)]);

	async function stop(): Promise<void> {
		if (child.exitCode !== null || child.signalCode !== null) {
			await exited;
			return;
		}
		// stdin EOF: the RPC-mode engine exits on its own when stdin closes.
		child.stdin?.end();
		if (await exitWithin(graceMs)) return;
		try {
			child.kill("SIGTERM");
		} catch {}
		if (await exitWithin(graceMs)) return;
		try {
			child.kill("SIGKILL");
		} catch {}
		await exitWithin(graceMs);
	}

	return { child, socketPath, agentDir, specPath, exited, stderrText: () => stderrText, stop };
}
