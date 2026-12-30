/**
 * torus — shared engine-child plumbing.
 *
 * The delegation path (roster, JSON + RPC modes) and the team supervisor
 * (team-runtime) both spawn the pi engine as a child and consume its event
 * stream; these helpers centralize the duplicated pieces of that protocol.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { knobString } from "./config/knobs.ts";
import { childSessionsRoot } from "./fsutil.ts";
import { repoRoot } from "./registry.ts";

/**
 * How delegated engine children persist their session transcripts.
 *
 * - `separate` (default): children carry PI_CODING_AGENT_SESSION_DIR pointing
 *   at `<state dir>/child-sessions`, so pi's `/resume` — which lists the
 *   default per-cwd session dir — shows only interactive sessions while
 *   child transcripts stay on disk and findable (fleet live tails, session
 *   search treat the child root as an extra lookup root).
 * - `inline`: the historical behavior — children write into the default
 *   per-cwd dir and appear in `/resume`.
 * - `ephemeral`: children run with `--no-session`; no transcript files at
 *   all, so fleet live transcripts and session search lose them.
 */
export type ChildSessionsMode = "separate" | "inline" | "ephemeral";

const CHILD_SESSIONS_MODES: readonly string[] = ["separate", "inline", "ephemeral"];

/** Resolve the child-session mode knob; unrecognized values fall back to separate. */
export function childSessionsMode(): ChildSessionsMode {
	const raw = knobString("TORUS_CHILD_SESSIONS", "roster", "childSessions", "separate");
	return CHILD_SESSIONS_MODES.includes(raw) ? (raw as ChildSessionsMode) : "separate";
}

/**
 * Environment for spawned engine children. Sets TORUS_ENGINE_CHILD so
 * parent-only extensions (worktree lifecycle tools) skip registration in
 * delegation and team-member sessions. When a roster persona name is passed
 * it also carries TORUS_AGENT, so the child knows which persona it serves.
 * When a run-record path is passed it sets TORUS_RUN_LOG, designating the
 * file the child's torus_verdict calls append to (a delegation's own log);
 * when absent the knob is stripped so an inherited value cannot misroute a
 * child's verdicts onto a parent's record.
 * When a mesh kind is passed it sets TORUS_MESH_KIND, the label the child's
 * mesh peer record carries (delegation children default to delegation; team
 * members and serve-fired runs pass their own); when absent the knob is
 * stripped so an inherited value cannot mislabel the child.
 * In `separate` mode it additionally redirects the child's session storage to
 * the state-dir child-sessions root — unless the parent process already
 * carries an explicit PI_CODING_AGENT_SESSION_DIR, which is an operator
 * choice and passes through untouched.
 */
export function engineChildEnv(
	agentName?: string,
	runLog?: string,
	meshKind?: string,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, TORUS_ENGINE_CHILD: "1" };
	if (agentName) env["TORUS_AGENT"] = agentName;
	if (runLog) env["TORUS_RUN_LOG"] = runLog;
	else delete env["TORUS_RUN_LOG"];
	if (meshKind) env["TORUS_MESH_KIND"] = meshKind;
	else delete env["TORUS_MESH_KIND"];
	if (
		childSessionsMode() === "separate" &&
		process.env["PI_CODING_AGENT_SESSION_DIR"] === undefined
	) {
		env["PI_CODING_AGENT_SESSION_DIR"] = childSessionsRoot();
	}
	return env;
}

/** Parse one JSONL event line; non-object or unparseable input yields null. */
export function parseEngineEvent(line: string): Record<string, unknown> | null {
	let event: unknown;
	try {
		event = JSON.parse(line);
	} catch {
		return null;
	}
	if (typeof event !== "object" || event === null) return null;
	return event as Record<string, unknown>;
}

/** Running tally maintained by reduceEngineEvent across an engine session. */
export interface EngineTally {
	turns: number;
	tokensIn: number;
	tokensOut: number;
	/** Prompt-cache tokens read across the session (usage.cacheRead). */
	cacheRead: number;
	/** Prompt-cache tokens written across the session (usage.cacheWrite). */
	cacheWrite: number;
	/** Engine-computed dollar cost; 0 when the model has no catalog pricing. */
	cost: number;
	text: string;
	/**
	 * Consecutive trailing assistant turns that added neither a token delta
	 * nor a text change — the defensive net for dead model connections the
	 * engine never signals explicitly. Failed calls still emit message_end
	 * (and may finalize cleanly). Reset to 0 by any turn that progresses;
	 * optional so pre-existing tallies start at 0.
	 */
	noProgressTail?: number;
	/**
	 * Most recent engine-signaled model-error text: an `error` stream event,
	 * an assistant message_end with stopReason "error" (its errorMessage), or
	 * an exhausted auto-retry (auto_retry_end success:false, its finalError).
	 * Most recent wins; a later healthy assistant turn clears it — the
	 * engine's own auto-retry recovered — so it tracks the run's trailing
	 * failure state, not its history. Optional so pre-existing tallies start
	 * with none.
	 */
	lastError?: string;
	/**
	 * `provider/id` behind the most recent assistant turn. A child whose own
	 * chain walker fell back in-session settles on a different model than the
	 * one it was spawned with; roster's walk resumes after that one instead of
	 * re-spawning the models the child already tried. Optional so pre-existing
	 * tallies start with none.
	 */
	lastModel?: string;
}

/** Add a usage value into a running counter; absent/non-finite values read as 0. */
function sumFinite(current: unknown, delta: unknown): number {
	const base = typeof current === "number" && Number.isFinite(current) ? current : 0;
	const add = typeof delta === "number" && Number.isFinite(delta) ? delta : 0;
	return base + add;
}

/** First non-empty trimmed string among the candidates, or null. */
function errorText(...values: unknown[]): string | null {
	for (const value of values) {
		if (typeof value === "string" && value.trim().length > 0) return value.trim();
	}
	return null;
}

/**
 * Fold a `message_end` assistant event into `tally`: each text block sets
 * `tally.text` and counts a turn (roster semantics — final text wins), and a
 * numeric usage object adds to the token counters, the cache counters, and
 * the engine-computed cost. Non-matching events are ignored. Absent or
 * non-finite usage values accumulate as 0 so the tally can never go NaN.
 *
 * Engine-signaled model errors are consumed in the same fold — the single
 * pipeline: an `error` stream event, a message_update carrying one, an
 * assistant message_end with stopReason "error", or auto_retry_end with
 * success:false all record their text in `tally.lastError` (most recent wins;
 * a later healthy turn clears it). Per-turn progress is measured here too: a
 * turn whose token totals and text are both unchanged made no progress and
 * extends `tally.noProgressTail` — the defensive net for error shapes the
 * engine never signals; any delta (tokens or text) resets it to 0.
 */
export function reduceEngineEvent(record: Record<string, unknown>, tally: EngineTally): void {
	if (record["type"] === "error") {
		tally.lastError = errorText(record["error"], record["reason"]) ?? "provider stream error";
		return;
	}
	if (record["type"] === "auto_retry_end" && record["success"] === false) {
		tally.lastError = errorText(record["finalError"]) ?? "engine auto-retry failed";
		return;
	}
	if (record["type"] === "message_update") {
		const streamEvent = record["assistantMessageEvent"];
		if (
			typeof streamEvent === "object" &&
			streamEvent !== null &&
			(streamEvent as Record<string, unknown>)["type"] === "error"
		) {
			const e = streamEvent as Record<string, unknown>;
			tally.lastError =
				errorText(e["errorMessage"], e["error"], e["reason"]) ?? "provider stream error";
		}
		return;
	}
	if (
		record["type"] !== "message_end" ||
		typeof record["message"] !== "object" ||
		record["message"] === null
	)
		return;
	const message = record["message"] as Record<string, unknown>;
	if (message["role"] !== "assistant") return;
	const stopReason = message["stopReason"];
	// The stopReason gate sits ahead of the content guard so an error signal
	// never depends on the message carrying well-formed content blocks.
	if (stopReason === "error") {
		tally.lastError =
			errorText(message["errorMessage"]) ??
			tally.lastError ??
			"model call failed (stopReason: error)";
	} else if (
		stopReason === "stop" ||
		stopReason === "toolUse" ||
		stopReason === "length" ||
		stopReason === "deferred"
	) {
		tally.lastError = undefined;
	}
	const content = message["content"];
	if (!Array.isArray(content)) return;
	if (typeof message["provider"] === "string" && typeof message["model"] === "string") {
		tally.lastModel = `${message["provider"]}/${message["model"]}`;
	}
	const tokensBefore = tally.tokensIn + tally.tokensOut;
	const textBefore = tally.text;
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const b = block as Record<string, unknown>;
		if (b["type"] === "text" && typeof b["text"] === "string") {
			tally.text = b["text"];
		}
	}
	tally.turns += 1;
	const usage = message["usage"];
	if (typeof usage === "object" && usage !== null) {
		const u = usage as Record<string, unknown>;
		tally.tokensIn += typeof u["input"] === "number" ? u["input"] : 0;
		tally.tokensOut += typeof u["output"] === "number" ? u["output"] : 0;
		tally.cacheRead = sumFinite(tally.cacheRead, u["cacheRead"]);
		tally.cacheWrite = sumFinite(tally.cacheWrite, u["cacheWrite"]);
		const cost = u["cost"];
		const costTotal =
			typeof cost === "object" && cost !== null
				? (cost as Record<string, unknown>)["total"]
				: undefined;
		tally.cost = sumFinite(tally.cost, costTotal);
	}
	const progressed = tally.tokensIn + tally.tokensOut !== tokensBefore || tally.text !== textBefore;
	tally.noProgressTail = progressed ? 0 : (tally.noProgressTail ?? 0) + 1;
}

/**
 * Whether the settled tail of a tally is dead work: a trailing model error,
 * or trailing turns that produced neither tokens nor text. The engine
 * settles just as cleanly after its auto-retry exhausts on a provider
 * 429/5xx storm as after a real answer, and a failed turn still counts as a
 * turn, so "settled with turns" proves nothing — the same judgment the
 * delegation walk applies before falling back. Runs the team supervisor's
 * bootstrap and mail legs through this so a member never idles on a model
 * that can only answer with errors.
 */
export function tallyHasDeadTail(tally: EngineTally): boolean {
	return tally.lastError !== undefined || (tally.noProgressTail ?? 0) > 0;
}

/**
 * The canonical `--extension` argument list every torus child engine gets.
 * The mesh extension rides along so every child registers in the project
 * registry and is addressable as a peer (its kind comes from TORUS_MESH_KIND).
 * The two external packs are opt-in: a child loads pi-web-access only when
 * `webAccess` is set and pi-lsp-client only when `lspClient` is, and the
 * spawners derive both from the persona's `tools:` whitelist, since the packs
 * are a large share of a spawn's loader time. In `ephemeral` child-session
 * mode the list grows `--no-session`: children keep no transcript files at all.
 */
export interface ChildExtensionOptions {
	webAccess?: boolean;
	lspClient?: boolean;
}

/** Tools pi-web-access registers; a child needs the pack only if its whitelist names one. */
export const WEB_ACCESS_TOOLS = [
	"web_search",
	"fetch_content",
	"get_search_content",
	"source_check",
] as const;

/** Whether a child with `tools` as its whitelist (absent or empty: every tool) can reach pi-web-access. */
export function needsWebAccess(tools: string[] | undefined): boolean {
	return (
		!tools?.length || tools.some((tool) => (WEB_ACCESS_TOOLS as readonly string[]).includes(tool))
	);
}

/** Whether a child with `tools` as its whitelist (absent or empty: every tool) can reach an `lsp_*` tool or the bare `lsp_*` grant. */
export function needsLspClient(tools: string[] | undefined): boolean {
	return !tools?.length || tools.some((tool) => tool.startsWith("lsp_"));
}
export function childExtensionArgs(root: string, options: ChildExtensionOptions = {}): string[] {
	const args = [
		"--extension",
		path.join(root, "extensions", "mcp", "index.ts"),
		"--extension",
		path.join(root, "extensions", "comment-checker", "index.ts"),
		"--extension",
		path.join(root, "extensions", "hashline", "index.ts"),
		"--extension",
		path.join(root, "extensions", "pathmask", "index.ts"),
		"--extension",
		path.join(root, "extensions", "toolchain", "index.ts"),
		"--extension",
		path.join(root, "extensions", "vision", "index.ts"),
		"--extension",
		path.join(root, "extensions", "guards", "index.ts"),
		"--extension",
		path.join(root, "extensions", "astgrep", "index.ts"),
		"--extension",
		path.join(root, "extensions", "sessions", "index.ts"),
		"--extension",
		path.join(root, "extensions", "work", "index.ts"),
		"--extension",
		path.join(root, "extensions", "verdict", "index.ts"),
		"--extension",
		path.join(root, "extensions", "model-fallback", "index.ts"),
		"--extension",
		path.join(root, "extensions", "mesh", "index.ts"),
		"--extension",
		path.join(root, "node_modules", "cc-safety-net", "dist", "pi", "index.js"),
	];
	if (options.webAccess) {
		args.push("--extension", path.join(root, "node_modules", "pi-web-access", "dist"));
	}
	if (options.lspClient) {
		args.push("--extension", path.join(root, "node_modules", "pi-lsp-client", "src", "index.ts"));
	}
	if (childSessionsMode() === "ephemeral") args.push("--no-session");
	return args;
}

/**
 * Resolve the engine binary: TORUS_ENGINE_BIN wins, then the repo-local
 * node_modules/.bin/pi, then whatever is on PATH.
 */
export function resolveEngineBin(): string {
	const fromEnv = process.env["TORUS_ENGINE_BIN"];
	if (fromEnv) return fromEnv;
	const local = path.join(repoRoot(), "node_modules", ".bin", "pi");
	if (existsSync(local)) return local;
	return "pi";
}

/** Extract data.sessionId from a get_state RPC response, if present. */
export function sessionIdFromState(state: Record<string, unknown>): string | null {
	const data = state["data"];
	if (typeof data !== "object" || data === null) return null;
	const sessionId = (data as Record<string, unknown>)["sessionId"];
	return typeof sessionId === "string" ? sessionId : null;
}
