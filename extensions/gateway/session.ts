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
import net from "node:net";
import path from "node:path";
import { childExtensionArgs, resolveEngineBin } from "../engine-child.ts";
import { repoRoot } from "../registry.ts";

const STDERR_CAP = 64 * 1024;

/**
 * Per-frame byte cap, mirroring the bridge's SIZE_CAP (itself mirrored from
 * the mesh protocol). Framing is mirrored here rather than imported because
 * a manifest entry must not import another entry's directory.
 */
const BRIDGE_FRAME_CAP = 32768;

/** Pause between connect attempts while the child has not bound the socket yet. */
const REPLY_CONNECT_RETRY_MS = 250;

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
	/**
	 * Sink for the reply frames the in-session bridge posts back over the
	 * bridge socket (`{type:"reply", text}` after a settled inject turn).
	 * When set, the spawner holds one client connection to the bridge socket
	 * for the child's lifetime: the connect retries while the child is alive
	 * (the bridge binds at `session_start`, seconds after spawn), NDJSON
	 * reply frames decode with the bridge's framing discipline, and each
	 * reply text invokes `onReply`. Frame and connection faults are retried
	 * or dropped, never fatal to the session.
	 */
	onReply?: (text: string) => void;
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

/**
 * Decode one NDJSON line as the bridge's reply frame: the reply text, or
 * undefined for anything that is not a well-formed reply within the frame
 * cap (the cap check runs before the parse, mirroring the bridge's decode
 * discipline). Only the reply direction exists on this client — it never
 * writes frames back.
 */
export function decodeReplyFrame(line: string): string | undefined {
	const trimmed = line.replace(/\r?\n$/, "");
	if (Buffer.byteLength(trimmed, "utf8") > BRIDGE_FRAME_CAP) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const frame = parsed as Record<string, unknown>;
	if (frame["type"] !== "reply" || typeof frame["text"] !== "string") return undefined;
	return frame["text"];
}

/**
 * The gateway-side client for the bridge socket: retries the connect while
 * the caller keeps it open (the bridge binds seconds after the child
 * spawns), decodes NDJSON reply frames, and hands each reply text to
 * `onReply`. Returns the closer, which tears the client down (wired to the
 * child's exit).
 */
export function connectBridgeReplies(
	socketPath: string,
	onReply: (text: string) => void,
): () => void {
	let closed = false;
	let socket: net.Socket | undefined;
	let retry: NodeJS.Timeout | undefined;

	const attempt = (): void => {
		if (closed) return;
		const next = net.connect(socketPath);
		socket = next;
		let buffer = "";
		next.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			let index = buffer.indexOf("\n");
			while (index !== -1) {
				const text = decodeReplyFrame(buffer.slice(0, index));
				buffer = buffer.slice(index + 1);
				index = buffer.indexOf("\n");
				if (text !== undefined) onReply(text);
			}
			// A pending line already past the cap can never become a frame.
			if (buffer.length > BRIDGE_FRAME_CAP) next.destroy();
		});
		next.on("error", () => {});
		next.on("close", () => {
			if (socket === next) socket = undefined;
			if (!closed) {
				retry = setTimeout(attempt, REPLY_CONNECT_RETRY_MS);
				retry.unref();
			}
		});
	};
	attempt();

	return () => {
		closed = true;
		if (retry !== undefined) clearTimeout(retry);
		socket?.destroy();
	};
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

	// Reply frames: when the caller routes replies, one bridge-socket client
	// rides the child's whole lifetime and is torn down with it.
	const closeReplyClient =
		options.onReply === undefined ? undefined : connectBridgeReplies(socketPath, options.onReply);
	void exited.then(() => closeReplyClient?.());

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
