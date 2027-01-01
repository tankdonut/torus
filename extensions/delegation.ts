/**
 * torus — the delegation engine, promoted out of the roster entry so the team
 * and serve surfaces run delegations without importing a manifest entry.
 *
 * Engine/RPC child runners, the chain-walk runDelegation, the ACP transport
 * path, background firing with wake delivery, orphan reconciliation, and the
 * pre-flight warning helpers live here. The roster entry imports this module
 * back for its tools and re-exports the names its API and tests address.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { type AcpAgentSpec, acpAgents, runAcpAgent } from "./acp/index.ts";
import {
	childExtensionArgs,
	type EngineTally,
	engineChildEnv,
	needsLspClient,
	needsWebAccess,
	parseEngineEvent,
	reduceEngineEvent,
	resolveEngineBin,
	sessionIdFromState,
} from "./engine-child.ts";
import { stripFrontmatter } from "./frontmatter.ts";
import { MARKER, TORUS_MARKER } from "./markers.ts";
import {
	availableModels,
	BUILTIN_PROVIDER_ENV_KEYS,
	fallbackReason,
	invalidModelMessage,
	markModelFailed,
	modelConcurrencyMap,
	resolveModels,
	resolveRequestedModel,
} from "./models/index.ts";
import {
	type AgentDef,
	DELEGATABLE,
	ENV_CONVENTION,
	firstDelegatable,
	INFO_HYGIENE,
	rosterText,
} from "./personas.ts";
import {
	appendAction,
	attachControl,
	attachSessionId,
	type DelegationRecord,
	delegationStopRequest,
	emitTorusCustom,
	finishDelegation,
	listDelegations,
	pidAlive,
	redactSecrets,
	repoRoot,
	type StopActor,
	setDelegationModel,
	startDelegation,
	updateDelegation,
} from "./registry.ts";
import { RpcChild } from "./rpc.ts";
import { findSessionFile } from "./session-files.ts";
import { flattenPreview } from "./theme-kit.ts";
import { deliverWake, torusWake } from "./wake-gate.ts";

/**
 * One chain-walk rejection: a candidate the walk judged no-work, the next
 * candidate it moved to (null when the chain was exhausted), and the attempt's
 * exit code and engine-signaled model error. The error text is provider error
 * output (e.g. a 429 body) — it carries no credentials.
 */
export interface FallbackEvent {
	from: string;
	to: string | null;
	exitCode: number;
	lastError?: string;
	isLast: boolean;
	/** The child's own chain walker moved its session from `from` down to this model before the attempt settled; `to` is what roster tries next. */
	walkedTo?: string;
	/** The child's walker did the falling and the attempt then succeeded on `to`. */
	inSession?: boolean;
}

/** Transcript line for one chain-walk fallback. */
export function formatFallbackNote(event: FallbackEvent): string {
	if (event.inSession) {
		return `↻ ${event.from} produced no work — child fell back to ${event.to} in-session`;
	}
	const reason = fallbackReason(event.exitCode, event.lastError);
	const through =
		event.walkedTo === undefined ? "" : `child fell back through ${event.walkedTo} in-session, `;
	return event.to === null
		? `↻ ${event.from} produced no work (${reason}) — ${through}chain exhausted`
		: `↻ ${event.from} produced no work (${reason}) — ${through}falling back to ${event.to}`;
}

/**
 * The model a planned delegation run would start on: explicit override, else
 * the agent's frontmatter pin when credentialed, else its chain head — the
/**
 * Pre-flight oversubscription warning for planned runs: per model, running
 * delegations (registry snapshot) plus the planned starts are compared with
 * the model's concurrency cap. One actionable paragraph when any model lands
 * over cap, undefined otherwise. `active` replaces the registry snapshot
 * (test seam).
 */
export function concurrencyWarning(
	planned: (string | undefined)[],
	active?: Record<string, number>,
): string | undefined {
	const caps = modelConcurrencyMap();
	const counts: Record<string, number> = {};
	if (active === undefined) {
		for (const record of listDelegations()) {
			if (record.status === "running") counts[record.model] = (counts[record.model] ?? 0) + 1;
		}
	} else {
		for (const [model, count] of Object.entries(active)) counts[model] = count;
	}
	for (const model of planned) {
		if (model !== undefined) counts[model] = (counts[model] ?? 0) + 1;
	}
	const over = Object.entries(counts)
		.filter(([model, count]) => count > (caps[model] ?? Number.POSITIVE_INFINITY))
		.map(([model, count]) => `${model}: ${count} parallel runs vs cap ${caps[model]}`);
	if (over.length === 0) return undefined;
	return (
		`warning: provider concurrency cap exceeded — ${over.join("; ")}. Caps are ` +
		`account-level concurrent-session limits (torus_roster reports them; override per ` +
		`model via the chains config's "concurrency" map): oversubscribed models get ` +
		`HTTP 429 / code 1302 rejections or queue server-side. Shift some runs to another ` +
		`model or stagger them (the lead session's own requests count against the same cap).`
	);
}

/** Prepend a concurrency warning to delegation result text. */
export function withWarning(text: string, warning: string | undefined): string {
	return warning === undefined ? text : `${warning}\n\n${text}`;
}
const STDERR_CAP = 64 * 1024;

interface SpawnResult {
	exitCode: number;
	finalText: string;
	stderr: string;
	sessionId: string | null;
	usage: {
		input: number;
		output: number;
		turns: number;
		cacheRead: number;
		cacheWrite: number;
		/** Engine-computed dollar cost; 0 when the model has no catalog pricing. */
		cost: number;
		/** Trailing assistant turns with no token delta and no text change. */
		noProgressTail: number;
		/** Most recent engine-signaled model-error text, if the run ended in one. */
		lastError?: string;
	};
	/** `provider/id` behind the child's last assistant turn; differs from the requested model once its own chain walker fell back in-session. */
	finalModel?: string;
	seenToolCalls: Set<string>;
	seenToolResults: Set<string>;
}

export interface DelegationSnapshot {
	text: string;
	turns: number;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		/** Engine-computed dollar cost; 0 when the model has no catalog pricing. */
		cost: number;
	};
	/** Registry id of the run; injected by runDelegation before onTurn fires. */
	delegationId?: string;
}

async function runEngineRpc(
	args: string[],
	cwd: string,
	task: string,
	onTurn?: (snapshot: DelegationSnapshot) => void,
	onAction?: (line: string) => void,
	onControl?: (control: {
		stop: () => void;
		steer: (text: string) => boolean;
		pid?: number;
	}) => void,
	onSession?: (sessionId: string) => void,
	agentName?: string,
	runLog?: string,
	meshKind?: string,
): Promise<SpawnResult> {
	const engineBin = resolveEngineBin();
	const result: SpawnResult = {
		exitCode: 0,
		finalText: "",
		stderr: "",
		sessionId: null,
		usage: {
			input: 0,
			output: 0,
			turns: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			noProgressTail: 0,
		},
		seenToolCalls: new Set(),
		seenToolResults: new Set(),
	};
	let settleResolve: (() => void) | null = null;
	const settled = new Promise<void>((resolve) => {
		settleResolve = resolve;
	});

	const child = new RpcChild(
		engineBin,
		args,
		cwd,
		{
			onEvent: (event) => {
				const before = result.usage.turns;
				consumeEventLine(event, result, onAction);
				if (onTurn && result.usage.turns > before) {
					onTurn({
						text: result.finalText,
						turns: result.usage.turns,
						usage: { ...result.usage },
					});
				}
			},
			onSettled: () => settleResolve?.(),
			meshKind,
		},
		agentName,
		runLog,
	);
	onControl?.({
		stop: () => child.kill(),
		pid: child.pid,
		steer: (text) => {
			if (!child.steerable) {
				onAction?.("~ steer FAILED child not accepting input");
				return false;
			}
			void child
				.steer(text)
				.then((response) => {
					const ok = response["success"] === true;
					const data = (response["data"] ?? {}) as Record<string, unknown>;
					const disposition =
						typeof data["disposition"] === "string" ? data["disposition"] : "accepted";
					onAction?.(`~ steer ${ok ? disposition : `REJECTED (${disposition})`}`);
				})
				.catch((err) => onAction?.(`~ steer FAILED ${String(err).slice(0, 120)}`));
			return true;
		},
	});

	let settledFirst = false;
	try {
		const sessionId = sessionIdFromState(await child.getState());
		if (sessionId) {
			result.sessionId = sessionId;
			onSession?.(sessionId);
		}

		await child.prompt(task);
		settledFirst = await Promise.race([settled.then(() => true), child.exited.then(() => false)]);
		if (child.stderrText) result.stderr = child.stderrText.slice(0, 2000);
	} finally {
		child.kill();
	}
	let exitTimer: ReturnType<typeof setTimeout> | undefined;
	const exitCode = await Promise.race([
		child.exited,
		new Promise<number>((r) => {
			exitTimer = setTimeout(() => {
				child.kill("SIGKILL");
				r(143);
			}, 2000);
		}),
	]);
	clearTimeout(exitTimer);
	// A settled agent finished its work; the SIGTERM shutdown exit (143) is not a task failure.
	result.exitCode = settledFirst ? 0 : exitCode;
	if (result.exitCode === 0 && !result.finalText && result.usage.turns === 0) result.exitCode = 1;
	return result;
}

async function runEngineJson(
	args: string[],
	cwd: string,
	signal: AbortSignal | undefined,
	onTurn?: (snapshot: DelegationSnapshot) => void,
	onAction?: (line: string) => void,
	onSpawned?: (stop: () => void, pid: number | undefined) => void,
	onSession?: (sessionId: string) => void,
	agentName?: string,
	runLog?: string,
): Promise<SpawnResult> {
	const engineBin = resolveEngineBin();
	// A stop that aborted the signal before this fallback spawned (an operator
	// stop during the RPC handshake) must not run the task in JSON mode after
	// the cancellation — an already-aborted signal never fires its listener.
	if (signal?.aborted) {
		return {
			exitCode: 143,
			finalText: "",
			stderr: "stopped before the fallback engine spawned",
			sessionId: null,
			usage: {
				input: 0,
				output: 0,
				turns: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0,
				noProgressTail: 0,
			},
			seenToolCalls: new Set(),
			seenToolResults: new Set(),
		};
	}
	const result: SpawnResult = {
		exitCode: 0,
		finalText: "",
		stderr: "",
		sessionId: null,
		usage: {
			input: 0,
			output: 0,
			turns: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			noProgressTail: 0,
		},
		seenToolCalls: new Set(),
		seenToolResults: new Set(),
	};
	let sessionReported = false;
	const reportSession = (): void => {
		if (sessionReported || !result.sessionId) return;
		sessionReported = true;
		onSession?.(result.sessionId);
	};

	await new Promise<void>((resolve) => {
		const child = spawn(engineBin, args, {
			cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			env: engineChildEnv(agentName, runLog),
		});
		onSpawned?.(() => child.kill("SIGTERM"), child.pid);
		let buffer = "";
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		const abort = () => child.kill("SIGTERM");
		signal?.addEventListener("abort", abort, { once: true });

		child.stdout.on("data", (chunk: Buffer) => {
			buffer += stdoutDecoder.write(chunk);
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const record = parseEngineEvent(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
				if (record) {
					const before = result.usage.turns;
					consumeEventLine(record, result, onAction);
					if (result.sessionId) reportSession();
					if (onTurn && result.usage.turns > before) {
						onTurn({
							text: result.finalText,
							turns: result.usage.turns,
							usage: { ...result.usage },
						});
					}
				}
				newline = buffer.indexOf("\n");
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (result.stderr.length >= STDERR_CAP) return;
			result.stderr += stderrDecoder.write(chunk).slice(0, STDERR_CAP - result.stderr.length);
		});
		child.on("error", (err) => {
			result.stderr += String(err);
			result.exitCode = 1;
		});
		child.on("close", (code) => {
			signal?.removeEventListener("abort", abort);
			buffer += stdoutDecoder.end();
			result.stderr += stderrDecoder.end().slice(0, STDERR_CAP - result.stderr.length);
			const tailRecord = parseEngineEvent(buffer);
			if (tailRecord) consumeEventLine(tailRecord, result);
			result.exitCode = code ?? result.exitCode;
			resolve();
		});
	});

	return result;
}

export function consumeEventLine(
	record: Record<string, unknown>,
	result: SpawnResult,
	onAction?: (line: string) => void,
): void {
	if (record["type"] === "session" && typeof record["id"] === "string") {
		result.sessionId = record["id"];
		return;
	}
	if (onAction) emitToolActions(record, result, onAction);
	if (onAction) emitLifecycleActions(record, onAction);
	const tally: EngineTally = {
		turns: result.usage.turns,
		tokensIn: result.usage.input,
		tokensOut: result.usage.output,
		cacheRead: result.usage.cacheRead,
		cacheWrite: result.usage.cacheWrite,
		cost: result.usage.cost,
		text: result.finalText,
		noProgressTail: result.usage.noProgressTail ?? 0,
		lastError: result.usage.lastError,
	};
	reduceEngineEvent(record, tally);
	result.usage.turns = tally.turns;
	result.usage.input = tally.tokensIn;
	result.usage.output = tally.tokensOut;
	result.usage.cacheRead = tally.cacheRead;
	result.usage.cacheWrite = tally.cacheWrite;
	result.usage.cost = tally.cost;
	result.usage.noProgressTail = tally.noProgressTail ?? 0;
	result.usage.lastError = tally.lastError;
	result.finalText = tally.text;
	result.finalModel = tally.lastModel;
}

/**
 * The engine's own retries and stream errors, and a child's fallback notes
 * (its chain walker notifies through the extension UI channel): the events
 * the action log otherwise drops. Error text is redacted and flattened like
 * a steer line.
 */
function emitLifecycleActions(
	record: Record<string, unknown>,
	onAction: (line: string) => void,
): void {
	const flat = (value: unknown) =>
		typeof value === "string" && value.trim() ? flattenPreview(redactSecrets(value), 160) : "";
	if (record["type"] === "error") {
		onAction(
			`! error ${flat(record["error"]) || flat(record["reason"]) || "provider stream error"}`,
		);
		return;
	}
	if (record["type"] === "auto_retry_start") {
		const detail = flat(record["errorMessage"]);
		onAction(
			`~ retry ${String(record["attempt"] ?? "?")}/${String(record["maxAttempts"] ?? "?")} in ${String(record["delayMs"] ?? "?")}ms${detail ? `: ${detail}` : ""}`,
		);
		return;
	}
	if (record["type"] === "auto_retry_end") {
		if (record["success"] === true) {
			onAction(`~ retry ${String(record["attempt"] ?? "?")} recovered`);
			return;
		}
		const detail = flat(record["finalError"]);
		onAction(`~ retry ${String(record["attempt"] ?? "?")} gave up${detail ? `: ${detail}` : ""}`);
		return;
	}
	if (
		record["type"] === "extension_ui_request" &&
		record["method"] === "notify" &&
		typeof record["message"] === "string" &&
		record["message"].trim()
	) {
		onAction(`~ ${flattenPreview(record["message"] as string, 200)}`);
	}
}

function summarizeToolCall(name: unknown, args: unknown): string {
	const tool = typeof name === "string" && name.length > 0 ? name : "tool";
	if (typeof args === "object" && args !== null) {
		const argMap = args as Record<string, unknown>;
		for (const key of ["path", "file_path", "command", "pattern", "url", "query"]) {
			const value = argMap[key];
			if (typeof value === "string" && value.length > 0) {
				return redactSecrets(`${tool} ${key}=${flattenPreview(value, 60)}`);
			}
		}
	}
	return tool;
}

function summarizeToolResult(isError: boolean): string {
	return isError ? "result (error)" : "result";
}

const callId = (value: unknown): string | null =>
	typeof value === "string" && value.length > 0 ? value : null;

/**
 * Tool-call action lines for the delegation log. The engine reports tool
 * activity twice — dedicated tool_execution_* events (RPC mode only) and
 * camelCase toolCall blocks / toolResult-role messages inside message_end
 * (both modes) — so each direction is deduped per toolCallId.
 */
function emitToolActions(
	record: Record<string, unknown>,
	result: SpawnResult,
	onAction: (line: string) => void,
): void {
	if (record["type"] === "tool_execution_start") {
		const id = callId(record["toolCallId"]);
		if (id) {
			if (result.seenToolCalls.has(id)) return;
			result.seenToolCalls.add(id);
		}
		onAction(`→ ${summarizeToolCall(record["toolName"], record["args"])}`);
		return;
	}
	if (record["type"] === "tool_execution_end") {
		const id = callId(record["toolCallId"]);
		if (id) {
			if (result.seenToolResults.has(id)) return;
			result.seenToolResults.add(id);
		}
		onAction(`← ${summarizeToolResult(record["isError"] === true)}`);
		return;
	}
	if (
		record["type"] !== "message_end" ||
		typeof record["message"] !== "object" ||
		record["message"] === null
	)
		return;
	const message = record["message"] as Record<string, unknown>;
	if (message["role"] === "assistant" && Array.isArray(message["content"])) {
		for (const block of message["content"]) {
			if (typeof block !== "object" || block === null) continue;
			const b = block as Record<string, unknown>;
			if (b["type"] !== "toolCall") continue;
			const id = callId(b["id"]);
			if (id) {
				if (result.seenToolCalls.has(id)) continue;
				result.seenToolCalls.add(id);
			}
			onAction(`→ ${summarizeToolCall(b["name"], b["arguments"])}`);
		}
		return;
	}
	if (message["role"] === "toolResult") {
		const id = callId(message["toolCallId"]);
		if (id) {
			if (result.seenToolResults.has(id)) return;
			result.seenToolResults.add(id);
		}
		onAction(`← ${summarizeToolResult(message["isError"] === true)}`);
	}
}

export interface DelegationOutcome {
	ok: boolean;
	text: string;
	details: Record<string, unknown>;
	/** Registry id of this run; null on pre-flight rejections (no run started). */
	delegationId: string | null;
	/**
	 * Verdict the run recorded through torus_verdict on its own record; the
	 * last marker on the log wins. Undefined when the run recorded none (the
	 * child never called the tool, or its session had no run record).
	 */
	outcomeVerdict?: string;
}

/** One background run: enough context to label and time its completion wake. */
export interface BackgroundRunDescriptor {
	agent: string;
	handle: string | null;
	/** Starts the run; MUST invoke runDelegation with emitResult=false — the wake gate is the only delivery path for background results. */
	start: () => Promise<DelegationOutcome>;
}

/**
 * Delegation ids this module instance is driving, filled at spawn. A /reload
 * replaces the roster module instance, and with it every run's driving
 * closure — from the new instance's view all running records are undriven,
 * which is what the reconciler below keys on. Finished records never consult
 * the set (their status already excludes them), so ids need no removal.
 */
const drivenDelegations = new Set<string>();

/** Test accessor for the driven set. */
export function _drivenDelegationsForTesting(): Set<string> {
	return drivenDelegations;
}

/**
 * Session ids a record's log names, in leg order — one <torus:session> tag per
 * chain-walk leg (same-id re-attach writes no duplicate tag). Falls back to the
 * record's live session id when the log is unreadable or tag-free.
 */
function recordLegSessions(record: DelegationRecord): string[] {
	let raw: string;
	try {
		raw = readFileSync(record.logFile, "utf8");
	} catch {
		return record.sessionId === null ? [] : [record.sessionId];
	}
	const sessions = [
		...new Set([...raw.matchAll(/^<torus:session id="([^"]*)"[^>]*\/>/gm)].map((m) => m[1] ?? "")),
	];
	if (sessions.length === 0 && record.sessionId !== null) sessions.push(record.sessionId);
	return sessions;
}

/**
 * Fold every leg's transcript into one tally through the shared engine
 * reducer: the record counts the whole walk, so reconciliation against only
 * the latest leg would regress a fallback's already-folded spend. Leg order
 * comes from the log's session tags; legs whose transcript is missing (or
 * never named a session) contribute nothing, and the text is the last leg's.
 */
function recordTranscriptTally(record: DelegationRecord): EngineTally | null {
	let folded: EngineTally | null = null;
	for (const sessionId of recordLegSessions(record)) {
		const leg = childTranscriptTally(sessionId);
		if (leg === null) continue;
		if (folded === null) {
			folded = leg;
			continue;
		}
		folded.turns += leg.turns;
		folded.tokensIn += leg.tokensIn;
		folded.tokensOut += leg.tokensOut;
		folded.cacheRead += leg.cacheRead;
		folded.cacheWrite += leg.cacheWrite;
		folded.cost += leg.cost;
		folded.text = leg.text;
	}
	return folded;
}

/**
 * Fold one child session transcript into a tally through the shared engine
 * reducer. Returns null when the transcript is missing or unreadable.
 */
function childTranscriptTally(sessionId: string): EngineTally | null {
	const file = findSessionFile(sessionId);
	if (file === null) return null;
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return null;
	}
	const tally: EngineTally = {
		turns: 0,
		tokensIn: 0,
		tokensOut: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		text: "",
	};
	for (const line of raw.split("\n")) {
		if (line === "") continue;
		let entry: { type?: string; message?: unknown };
		try {
			entry = JSON.parse(line) as { type?: string; message?: unknown };
		} catch {
			continue;
		}
		if (entry.type !== "message") continue;
		reduceEngineEvent({ type: "message_end", message: entry.message }, tally);
	}
	return tally;
}

/**
 * Reconcile running records this instance does not drive — after a /reload
 * their spawn-time closure is gone, so nothing updates them and their spend
 * would never fold. Reparses each child's session transcript (the
 * authoritative usage record) and pushes an absolute snapshot through
 * updateDelegation; snapshots are absolute, so the fold is idempotent, and a
 * no-change pass skips updateDelegation entirely to keep duplicate turn
 * lines out of the delegation log. Runs at session_start and turn_start: an
 * idle background run's final cost lands on the next interaction boundary.
 *
 * A record whose child pid is recorded and dead can make no progress: it is
 * terminalized from its transcript (failed, spend folded, end tag written)
 * so the fleet stops rendering orphaned runs as live. A live child keeps the
 * record running — either a closure in another module instance drives it or
 * it is a crash orphan still at work.
 */
export async function reconcileOrphanedDelegations(): Promise<void> {
	for (const record of listDelegations()) {
		if (record.status !== "running" || drivenDelegations.has(record.id)) continue;
		if (record.sessionId === null) continue;
		const tally = recordTranscriptTally(record);
		if (tally === null) continue;
		const dead = record.childPid !== undefined && !pidAlive(record.childPid);
		if (
			!dead &&
			record.turns === tally.turns &&
			record.tokensIn === tally.tokensIn &&
			record.tokensOut === tally.tokensOut &&
			record.cost === tally.cost
		)
			continue;
		if (
			record.turns !== tally.turns ||
			record.tokensIn !== tally.tokensIn ||
			record.tokensOut !== tally.tokensOut ||
			record.cost !== tally.cost
		) {
			updateDelegation(record.id, {
				text: tally.text,
				turns: tally.turns,
				usage: {
					input: tally.tokensIn,
					output: tally.tokensOut,
					cacheRead: tally.cacheRead,
					cacheWrite: tally.cacheWrite,
					cost: tally.cost,
				},
			});
		}
		if (!dead) continue;
		await finishDelegation(
			record.id,
			false,
			`${tally.text}${tally.text ? "\n" : ""}[orphaned: the driving session ended and child pid ${record.childPid} is gone; finalized from its transcript]`,
			record.sessionId,
			{ toast: false },
		);
	}
}

/** Summary cap for a completion wake: the marker is context, torus_results carries the full tail. */
const BACKGROUND_SUMMARY_CAP = 4000;

/**
 * Fire delegation runs without awaiting them; each completion queues ONE
 * wake-gate entry (customType torus.delegation-result carrying the result
 * summary): an idle session gets it immediately, a busy one gets every
 * pending completion batched into a single turn at settle. Returns each
 * run's settled promise so tests may await them; callers in the tool path
 * must not.
 */
export function fireDelegationsBackground(
	runs: BackgroundRunDescriptor[],
): Array<Promise<DelegationOutcome>> {
	return runs.map((run) => {
		const startedAt = Date.now();
		const settled = run.start().catch(
			(error): DelegationOutcome => ({
				ok: false,
				text: `background delegation crashed: ${String(error).slice(0, 300)}`,
				details: { error: "background-crash", agent: run.agent },
				delegationId: null,
			}),
		);
		return settled.then((outcome) => {
			try {
				const record = outcome.delegationId
					? listDelegations().find((r) => r.id === outcome.delegationId)
					: undefined;
				const summary =
					outcome.text.length > BACKGROUND_SUMMARY_CAP
						? `${outcome.text.slice(0, BACKGROUND_SUMMARY_CAP)}…`
						: outcome.text;
				deliverWake({
					customType: MARKER.delegationResult,
					origin: { label: run.handle ?? run.agent },
					// Registry's notifyDelegation stays the delegation-lifecycle toast owner.
					toast: false,
					summary: torusWake(
						"delegation",
						run.handle ?? run.agent,
						outcome.ok ? "finished" : "failed",
						{
							tail: `Full result:\n\n${summary}`,
							hint: `Full output: run torus_results${outcome.delegationId ? ` with id ${outcome.delegationId}` : " and pick this run"}.${record ? ` Log: ${record.logFile}` : ""}`,
						},
					),
					detail: {
						agent: run.agent,
						handle: run.handle,
						ok: outcome.ok,
						background: true,
						...(outcome.delegationId ? { delegationId: outcome.delegationId } : {}),
						durationMs: Date.now() - startedAt,
						...(typeof outcome.details["exitCode"] === "number"
							? { exitCode: outcome.details["exitCode"] }
							: {}),
						...(typeof outcome.details["error"] === "string"
							? { error: outcome.details["error"] }
							: {}),
						...(outcome.details["noProgress"] !== undefined
							? { noProgress: outcome.details["noProgress"] }
							: {}),
						...(record?.outcomeVerdict !== undefined
							? { outcomeVerdict: record.outcomeVerdict }
							: {}),
					},
				});
			} catch {
				// Delivery is best-effort; the registry record and log keep the result.
			}
			return outcome;
		});
	});
}

/**
 * Content for a delegation's start marker: null suppresses it, true previews
 * the task text, and a caller-supplied string is used verbatim so background
 * runs can announce themselves without leaking dreamer-directed task text
 * into the parent model's context.
 */
export function announceText(announce: boolean | string, task: string): string | null {
	if (announce === false) return null;
	return (typeof announce === "string" ? announce : task).slice(0, 400);
}

/**
 * ACP delegation: an external agent from acp.json run through the AcpChild
 * transport. No engine spawn, no model chain, no skills — the agent brings
 * its own model, so usage/cost are best-effort zeros and the registry model
 * label is an `acp/<name>` marker rather than a resolved id.
 */
async function runAcpDelegation(
	agentName: string,
	spec: AcpAgentSpec,
	task: string,
	cwd: string | undefined,
	onTurn: ((snapshot: DelegationSnapshot) => void) | undefined,
	parentSession: string | null,
	handle: string | null,
	skills: string[] | null,
	announce: boolean | string,
	emitResult: boolean,
): Promise<DelegationOutcome> {
	if (skills && skills.length > 0) {
		return {
			ok: false,
			text: `Agent "${agentName}" runs as an external ACP process — skills apply only to engine agents. Pass the needed context in the task text.`,
			details: { error: "acp-skills-unsupported", agent: agentName },
			delegationId: null,
		};
	}
	const workingDir = cwd ?? process.cwd();
	const startedAt = Date.now();
	const delegationId = randomUUID();
	const modelLabel = `acp/${agentName}`;
	await startDelegation(delegationId, agentName, modelLabel, parentSession, handle);
	drivenDelegations.add(delegationId);
	const announcement = announceText(announce, task);
	if (announcement !== null) {
		emitTorusCustom(
			{
				customType: TORUS_MARKER.delegationStart,
				content: [{ type: "text", text: announcement }],
				display: true,
				details: { agent: agentName, delegationId, handle },
			},
			{ triggerTurn: false },
		);
	}
	const onActionWrapped = (actionLine: string) => appendAction(delegationId, actionLine);
	try {
		const run = await runAcpAgent(agentName, spec, workingDir, task, {
			onAction: onActionWrapped,
			onSession: (sessionId) => attachSessionId(delegationId, sessionId),
			onControl: (control) =>
				attachControl(delegationId, {
					stop: control.stop,
					steer: () => false,
					...(control.pid !== undefined ? { pid: control.pid } : {}),
				}),
		});
		const text = run.ok
			? run.finalText
			: `${run.finalText}${run.finalText ? "\n" : ""}[acp failure: ${run.stopReason}]${
					run.stderr ? `\n${run.stderr.slice(0, 2000)}` : ""
				}`;
		if (run.turns > 0) {
			updateDelegation(delegationId, {
				text: run.finalText,
				turns: run.turns,
				usage: { input: 0, output: 0 },
			});
			onTurn?.({
				text: run.finalText,
				turns: run.turns,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
				delegationId,
			});
		}
		await finishDelegation(delegationId, run.ok, text, run.sessionId, {
			verdict: { exitCode: run.ok ? 0 : 1 },
		});
		if (emitResult) {
			emitTorusCustom(
				{
					customType: TORUS_MARKER.delegationResult,
					content: [
						{
							type: "text",
							text: `${agentName} ${run.ok ? "finished" : "failed"}`,
						},
					],
					display: true,
					details: {
						agent: agentName,
						ok: run.ok,
						delegationId,
						sessionId: run.sessionId,
						handle,
						durationMs: Date.now() - startedAt,
						turns: run.turns,
						stopReason: run.stopReason,
					},
				},
				{ triggerTurn: false },
			);
		}
		return {
			ok: run.ok,
			text,
			delegationId,
			details: {
				agent: agentName,
				model: modelLabel,
				exitCode: run.ok ? 0 : 1,
				sessionId: run.sessionId,
				delegationId,
				turns: run.turns,
				stopReason: run.stopReason,
				usage: {
					input: 0,
					output: 0,
					turns: run.turns,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
				},
			},
		};
	} catch (runError) {
		// Crash path mirrors the engine branch: finish best-effort so a start
		// marker is never stranded without a failure marker, then rethrow.
		try {
			await finishDelegation(
				delegationId,
				false,
				`acp delegation crashed: ${String(runError)}`,
				null,
				{
					verdict: { error: String(runError) },
				},
			);
		} catch {
			// registry finish failed (e.g. log unwritable); the marker below still goes out
		}
		if (emitResult) {
			emitTorusCustom(
				{
					customType: TORUS_MARKER.delegationResult,
					content: [{ type: "text", text: `${agentName} failed` }],
					display: true,
					details: {
						agent: agentName,
						ok: false,
						delegationId,
						handle,
						durationMs: Date.now() - startedAt,
						error: String(runError),
					},
				},
				{ triggerTurn: false },
			);
		}
		throw runError;
	}
}

export async function runDelegation(
	agentName: string,
	task: string,
	cwd?: string,
	onTurn?: (snapshot: DelegationSnapshot) => void,
	parentSession: string | null = null,
	handle: string | null = null,
	skills: string[] | null = null,
	/**
	 * Start-marker policy: true previews the task text, false emits no start
	 * marker, and a string is used verbatim — background runs (dream, idle or
	 * turn-triggered reflection) pass neutral text because custom messages
	 * reach the parent model's context as user messages, where a dreamer-
	 * directed task ("You are reflecting…") reads as an instruction.
	 */
	announce: boolean | string = true,
	emitResult = true,
	/**
	 * Per-run overrides. `model` starts the chain walk at a specific model:
	 * "primary"/"fast" (chain shorthands) or an exact available id — validated
	 * before any spawn, invalid values reject pre-flight. `onFallback` fires for
	 * every rejected candidate just before the walk moves on (also after the
	 * last one), so tool surfaces can show the fallback live and durably.
	 * `meshKind` labels the engine child's mesh peer record (team members pass
	 * "member", serve-fired runs "serve"); when absent the child defaults to
	 * "delegation". `tools` is a per-job allowlist: when present it replaces
	 * the agent's own `tools` for this run — the engine's `--tools` whitelist
	 * and the pack selection derived from it — so a job can grant a tool (an
	 * `mcp__server__*` glob, `web_search`, an `lsp_*` grant) the roster agent
	 * doesn't carry. Older call sites (memory background runs) pass announce
	 * positionally, so the bag trails.
	 */
	options?: {
		model?: string | null;
		onFallback?: (event: FallbackEvent) => void;
		meshKind?: string;
		tools?: string[];
	},
): Promise<DelegationOutcome> {
	// ACP agents from acp.json run their own models and win over same-named
	// roster agents; the engine path below is untouched when acp.json is absent.
	const acpSpec = acpAgents()[agentName];
	if (acpSpec) {
		return runAcpDelegation(
			agentName,
			acpSpec,
			task,
			cwd,
			onTurn,
			parentSession,
			handle,
			skills,
			announce,
			emitResult,
		);
	}
	const agent = firstDelegatable(agentName);
	if (!agent) {
		return {
			ok: false,
			text: `Unknown agent "${agentName}". ${rosterText()}`,
			details: { error: "unknown-agent" },
			delegationId: null,
		};
	}
	const chainModels = resolveModels(agent.chain);
	const chainHead = chainModels[0];
	if (!chainHead) {
		return {
			ok: false,
			text: `No available model in chain. Every entry must name a declared provider: the engine built-ins (${Object.keys(BUILTIN_PROVIDER_ENV_KEYS).join(", ")}) or a providers entry in the config's chains section.`,
			details: { error: "no-model" },
			delegationId: null,
		};
	}
	const requestedModel = options?.model?.trim() || null;
	const meshKind = options?.meshKind || "delegation";
	// Per-job allowlist: options.tools replaces agent.tools for this run at
	// both consumption sites below (pack selection and the --tools push).
	// Malformed lists throw here, before any spawn or delegation record.
	const jobTools = options?.tools;
	if (
		jobTools !== undefined &&
		(!Array.isArray(jobTools) ||
			jobTools.length === 0 ||
			jobTools.some((tool) => typeof tool !== "string" || tool.length === 0))
	) {
		throw new Error(
			`options.tools must be a non-empty array of non-empty tool name strings, got ${JSON.stringify(jobTools)}`,
		);
	}
	const effectiveTools = jobTools ?? agent.tools;
	let firstModel = chainHead;
	if (requestedModel) {
		const resolved = resolveRequestedModel(requestedModel);
		if (!resolved) {
			return {
				ok: false,
				text: invalidModelMessage(requestedModel),
				details: { error: "invalid-model", model: requestedModel },
				delegationId: null,
			};
		}
		// Shorthands resolve here so the registry record carries a real id.
		firstModel = resolved;
	} else if (agent.model && availableModels().includes(agent.model)) {
		// Frontmatter pin; a pin whose provider is unavailable defers to the chain head.
		firstModel = agent.model;
	}
	const attemptModels =
		firstModel === chainHead
			? chainModels
			: [firstModel, ...chainModels.filter((m) => m !== firstModel)];
	const workingDir = cwd ?? process.cwd();
	const resolvedSkills = resolveSkillPaths(skills ?? [], workingDir);
	if (resolvedSkills.rejected.length > 0) {
		return {
			ok: false,
			text: `Skill path outside allowed roots: ${resolvedSkills.rejected.map((s) => `"${s}"`).join(", ")}. Skills must resolve under a skill root (.pi/skills, ~/.pi/agent/skills, .agents/skills, torus package pi.skills, or a discovered skill directory) — pass other content via the task text.`,
			details: { error: "skill-path-outside-roots", skills: resolvedSkills.rejected },
			delegationId: null,
		};
	}
	if (resolvedSkills.missing.length > 0) {
		const names = availableSkillNames(workingDir);
		return {
			ok: false,
			text: `Unknown skill ${resolvedSkills.missing.map((s) => `"${s}"`).join(", ")}. ${names.length > 0 ? `Available: ${names.join(", ")}` : "No skills found"} — or pass a file/directory path.`,
			details: { error: "unknown-skill", skills: resolvedSkills.missing },
			delegationId: null,
		};
	}

	const startedAt = Date.now();
	const root = repoRoot();
	const commonArgs: string[] = [
		...childExtensionArgs(root, {
			webAccess: needsWebAccess(effectiveTools),
			lspClient: needsLspClient(effectiveTools),
		}),
	];
	if (effectiveTools?.length) commonArgs.push("--tools", effectiveTools.join(","));
	for (const skillPath of resolvedSkills.paths) commonArgs.push("--skill", skillPath);

	const promptBody = systemPromptFor(agent);
	const dir = await mkdtemp(path.join(tmpdir(), `torus-${agent.name}-`));
	const delegationId = randomUUID();
	// The child's run record: the delegation's own log, designated at spawn so
	// the child's torus_verdict calls append to it (the verdict channel).
	const delegationRecord = await startDelegation(
		delegationId,
		agent.name,
		firstModel,
		parentSession,
		handle,
		workingDir,
	);
	const runLog = delegationRecord.logFile;
	drivenDelegations.add(delegationId);
	// Batch callers (fan-out, teams) pass announce=false and emit one combined
	// marker instead of N per-run events staggering across turn boundaries.
	const announcement = announceText(announce, task);
	if (announcement !== null) {
		emitTorusCustom(
			{
				customType: TORUS_MARKER.delegationStart,
				content: [{ type: "text", text: announcement }],
				display: true,
				details: { agent: agent.name, delegationId, handle },
			},
			{ triggerTurn: false },
		);
	}
	if (resolvedSkills.paths.length > 0) {
		appendAction(
			delegationId,
			`→ skills: ${resolvedSkills.paths.map((p) => path.basename(p.replace(/\/SKILL\.md$/, ""), ".md")).join(" · ")}`,
		);
	}
	try {
		const file = path.join(dir, `${delegationId}.md`);
		await writeFile(file, promptBody, "utf8");
		commonArgs.push("--append-system-prompt", file);

		// Spend carried across walk legs: each child counts its own turns from 1,
		// so the strip, the record, and the final details offset every snapshot by
		// what the earlier legs already spent — a fallback resets the model, never
		// the visible counter.
		const carried = { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		const onTurnWrapped = (snapshot: DelegationSnapshot) => {
			const folded: DelegationSnapshot = {
				...snapshot,
				turns: carried.turns + snapshot.turns,
				usage: {
					input: carried.input + snapshot.usage.input,
					output: carried.output + snapshot.usage.output,
					cacheRead: carried.cacheRead + snapshot.usage.cacheRead,
					cacheWrite: carried.cacheWrite + snapshot.usage.cacheWrite,
					cost: carried.cost + snapshot.usage.cost,
				},
			};
			updateDelegation(delegationId, folded);
			onTurn?.({ ...folded, delegationId });
		};
		const onActionWrapped = (actionLine: string) => appendAction(delegationId, actionLine);

		let result: SpawnResult | null = null;
		let usedModel = firstModel;
		// One event per rejected candidate; appended to the final text below and
		// mirrored to options.onFallback for the live tool surface.
		const fallbackEvents: FallbackEvent[] = [];
		// The delegation's stop signal: stopDelegation aborts it, which kills a
		// JSON-mode fallback child via its abort listener (rpc children are
		// stopped directly through their control).
		const stopController = new AbortController();
		// A stop (fleet view or torus_stop) can land between startDelegation and the
		// first child's control attach; this placeholder keeps the abort reachable
		// so an early stop is never lost to that race (the real control replaces it).
		attachControl(delegationId, { stop: () => stopController.abort(), steer: () => false });
		for (let attemptIndex = 0; attemptIndex < attemptModels.length; attemptIndex += 1) {
			const candidate = attemptModels[attemptIndex];
			if (candidate === undefined) break;
			usedModel = candidate;
			if (candidate !== firstModel) {
				setDelegationModel(delegationId, candidate);
				appendAction(delegationId, `! falling back to ${candidate}`);
			}
			const attemptArgs = ["--model", candidate, ...commonArgs];
			const attempt: SpawnResult = await (async () => {
				try {
					return await runEngineRpc(
						["--mode", "rpc", ...attemptArgs],
						workingDir,
						`Task: ${task}`,
						onTurnWrapped,
						onActionWrapped,
						(control) => attachControl(delegationId, control),
						(sessionId) => attachSessionId(delegationId, sessionId),
						agent.name,
						runLog,
						meshKind,
					);
				} catch (rpcError) {
					appendAction(
						delegationId,
						`rpc unavailable (${String(rpcError)}) — falling back to json mode`,
					);
					return await runEngineJson(
						["--mode", "json", "-p", ...attemptArgs, `Task: ${task}`],
						workingDir,
						stopController.signal,
						onTurnWrapped,
						onActionWrapped,
						(_stop, pid) =>
							attachControl(delegationId, {
								stop: () => stopController.abort(),
								steer: () => false,
								...(pid !== undefined ? { pid } : {}),
							}),
						(sessionId) => attachSessionId(delegationId, sessionId),
						agent.name,
						runLog,
					);
				}
			})();
			result = attempt;
			carried.turns += attempt.usage.turns;
			carried.input += attempt.usage.input;
			carried.output += attempt.usage.output;
			carried.cacheRead += attempt.usage.cacheRead;
			carried.cacheWrite += attempt.usage.cacheWrite;
			carried.cost += attempt.usage.cost;
			// A requested stop ends the walk: retrying a cancelled run down-chain
			// would respawn it on the next model.
			if (delegationStopRequest(delegationId) !== undefined) break;
			// A clean tail vouches for an attempt: engine-signaled model errors
			// (the engine already auto-retried and gave up) and a trailing run of
			// no-progress turns are both dead work. Settling alone proves nothing —
			// the engine settles just as cleanly after auto-retry exhaustion (a
			// provider 429/5xx storm) — so a zero exit with a dead tail advances
			// the walk down-chain too; only a healthy tail accepts, and the
			// outcome gate below still turns any residual doubt red.
			// A child that fell back in-session walked the chain in order from the
			// candidate down to the model it settled on, so every entry before that
			// one produced no work: each joins the no-work cooldown, and a rejected
			// attempt resumes after that one instead of respawning the models the
			// child already tried.
			const walkedTo =
				attempt.finalModel !== undefined && attempt.finalModel !== candidate
					? attempt.finalModel
					: undefined;
			const walkedIndex = walkedTo === undefined ? -1 : attemptModels.indexOf(walkedTo);
			const walkedEnd = walkedIndex < 0 ? attemptIndex : walkedIndex;
			if (
				attempt.usage.noProgressTail === 0 &&
				!attempt.usage.lastError &&
				(attempt.exitCode === 0 || attempt.usage.turns > 0)
			) {
				if (walkedTo !== undefined) {
					markModelFailed(candidate);
					for (const m of attemptModels.slice(attemptIndex + 1, walkedEnd)) markModelFailed(m);
					usedModel = walkedTo;
					setDelegationModel(delegationId, walkedTo);
					const event: FallbackEvent = {
						from: candidate,
						to: walkedTo,
						exitCode: attempt.exitCode,
						isLast: false,
						inSession: true,
					};
					fallbackEvents.push(event);
					options?.onFallback?.(event);
				}
				break;
			}
			// Rejected: every candidate including the last enters the session's
			// no-work cooldown, so the next delegation starts below it instead of
			// paying the same failed attempt again.
			markModelFailed(candidate);
			if (walkedTo !== undefined) {
				for (const m of attemptModels.slice(attemptIndex + 1, walkedEnd + 1)) markModelFailed(m);
				appendAction(
					delegationId,
					`! child fell back through ${walkedTo} in-session before settling`,
				);
			}
			const nextIndex =
				walkedTo === undefined
					? attemptIndex + 1
					: walkedIndex < 0
						? attemptModels.length
						: walkedIndex + 1;
			const nextCandidate = attemptModels[nextIndex] ?? null;
			const event: FallbackEvent = {
				from: candidate,
				to: nextCandidate,
				exitCode: attempt.exitCode,
				...(attempt.usage.lastError ? { lastError: attempt.usage.lastError } : {}),
				isLast: nextCandidate === null,
				...(walkedTo !== undefined ? { walkedTo } : {}),
			};
			fallbackEvents.push(event);
			options?.onFallback?.(event);
			if (nextCandidate !== null) {
				appendAction(
					delegationId,
					`! ${candidate} produced no work (exit ${attempt.exitCode}) — retrying down-chain`,
				);
				attemptIndex = nextIndex - 1;
			}
		}
		const finalResult: SpawnResult = result ?? {
			exitCode: 1,
			finalText: "",
			stderr: "no chain model attempted",
			sessionId: null,
			usage: {
				input: 0,
				output: 0,
				turns: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0,
				noProgressTail: 0,
			},
			seenToolCalls: new Set(),
			seenToolResults: new Set(),
		};
		const noProgressTail = finalResult.usage.noProgressTail;
		const lastError = finalResult.usage.lastError;
		const stopRequest = delegationStopRequest(delegationId);
		const stopped = stopRequest !== undefined;
		// Engine-signaled model errors are the primary failure signal: an error
		// event, a stopReason:"error" turn, or an exhausted auto-retry. The
		// no-progress tail is the defensive net for dead connections the engine
		// never signals. Either one fails the run even on a clean exit — the
		// partial text below is still delivered, it may hold useful work — but
		// the run must render red, never green.
		const ok = !stopped && finalResult.exitCode === 0 && !lastError && noProgressTail === 0;
		const walked = stopped
			? finalResult.finalText
				? `${finalResult.finalText}\n\n(interrupted — ${stopNote(stopRequest)}; partial output above)`
				: `(interrupted — ${stopNote(stopRequest)} before any model output)`
			: finalResult.finalText ||
				`(no text output; exit=${finalResult.exitCode})\n${finalResult.stderr.slice(0, 2000)}`;
		// Durable fallback record, both outcomes: here so the registry text,
		// wake markers, and every tool result built from the outcome carry it.
		const text =
			fallbackEvents.length > 0
				? `${walked}\n\n${fallbackEvents.map(formatFallbackNote).join("\n")}`
				: walked;
		const settledRecord = await finishDelegation(delegationId, ok, text, finalResult.sessionId, {
			verdict: {
				exitCode: finalResult.exitCode,
				...(lastError ? { error: lastError } : {}),
				...(noProgressTail > 0 ? { noProgress: true } : {}),
			},
		});
		const outcomeVerdict = settledRecord?.outcomeVerdict;
		if (emitResult) {
			emitTorusCustom(
				{
					customType: TORUS_MARKER.delegationResult,
					content: [
						{
							type: "text",
							text: `${agent.name} ${stopped ? "stopped" : ok ? "finished" : "failed"}`,
						},
					],
					display: true,
					details: {
						agent: agent.name,
						ok,
						delegationId,
						sessionId: finalResult.sessionId,
						handle,
						durationMs: Date.now() - startedAt,
						turns: carried.turns,
						exitCode: finalResult.exitCode,
						...(stopped ? { stopped: true } : {}),
						...(lastError ? { error: lastError } : {}),
						...(noProgressTail > 0 ? { noProgress: true } : {}),
						...(noProgressTail > 0 ? { noProgressTail } : {}),
					},
				},
				{ triggerTurn: false },
			);
		}
		return {
			ok,
			text,
			delegationId,
			...(outcomeVerdict !== undefined ? { outcomeVerdict } : {}),
			details: {
				agent: agent.name,
				model: usedModel,
				exitCode: finalResult.exitCode,
				sessionId: finalResult.sessionId,
				delegationId,
				turns: carried.turns,
				usage: {
					input: carried.input,
					output: carried.output,
					turns: carried.turns,
					cacheRead: carried.cacheRead,
					cacheWrite: carried.cacheWrite,
					cost: carried.cost,
					noProgressTail: finalResult.usage.noProgressTail,
					...(finalResult.usage.lastError ? { lastError: finalResult.usage.lastError } : {}),
				},
				noProgressTail,
				...(stopped ? { stopped: true } : {}),
				...(lastError ? { error: lastError } : {}),
				...(fallbackEvents.length > 0 ? { fallbacks: fallbackEvents } : {}),
				...(noProgressTail > 0
					? {
							noProgress: `delegated run ended without model progress (${noProgressTail} turn(s) with no progress — connection or model failure)`,
						}
					: {}),
			},
		};
	} catch (runError) {
		// Crash path: the success branch above leaves a result marker in the
		// transcript, so a rethrow must not strand a start marker with no
		// failure marker. finishDelegation is best-effort — an unwritable log
		// must not suppress the marker or mask the original error.
		try {
			await finishDelegation(delegationId, false, `delegation crashed: ${String(runError)}`, null, {
				verdict: { error: String(runError) },
			});
		} catch {
			// registry finish failed (e.g. log unwritable); the marker below still goes out
		}
		if (emitResult) {
			emitTorusCustom(
				{
					customType: TORUS_MARKER.delegationResult,
					content: [{ type: "text", text: `${agent.name} failed` }],
					display: true,
					details: {
						agent: agent.name,
						ok: false,
						delegationId,
						handle,
						durationMs: Date.now() - startedAt,
						error: String(runError),
					},
				},
				{ triggerTurn: false },
			);
		}
		throw runError;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

function piAgentDir(): string {
	return process.env["PI_CODING_AGENT_DIR"] ?? path.join(homedir(), ".pi", "agent");
}

function agentsSkillDirs(cwd: string): string[] {
	return [path.resolve(cwd, ".agents", "skills"), path.join(homedir(), ".agents", "skills")];
}

/**
 * Skill dirs the torus package manifest declares (payload package.json →
 * pi.skills), resolved against repoRoot(). The launcher starts the main window
 * as `pi --extension <payload-root>` and pi loads a package's full manifest —
 * extensions AND skills — so this is exactly the skill set the main window has.
 * Delegation children are spawned with bare extension files (no manifest), and
 * a delegation-cwd package.json is one the main window never loaded — resolving
 * from either would break parity in both directions.
 */
function payloadSkillPaths(): string[] {
	const root = repoRoot();
	try {
		const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
			pi?: { skills?: unknown };
		};
		const skills = pkg.pi?.skills;
		if (!Array.isArray(skills)) return [];
		return skills
			.filter((entry): entry is string => typeof entry === "string")
			.map((entry) => path.resolve(root, entry));
	} catch {
		return [];
	}
}

function discoveredSkillMap(cwd: string): Map<string, string> {
	const discovered = new Map<string, string>();
	for (const skill of loadSkills({
		cwd,
		agentDir: piAgentDir(),
		skillPaths: payloadSkillPaths(),
		includeDefaults: true,
	}).skills) {
		discovered.set(skill.name, skill.filePath);
	}
	return discovered;
}

/**
 * Skill roots a delegated child may load from: pi's discovered skill dirs
 * plus the explicit .pi/.agents locations. A path that merely exists on disk
 * is not automatically a skill — containment keeps the child's --skill
 * loader from being pointed at arbitrary directories.
 */
function skillRoots(cwd: string, discovered: Map<string, string>): string[] {
	const roots = [
		path.join(piAgentDir(), "skills"),
		path.resolve(cwd, ".pi", "skills"),
		...agentsSkillDirs(cwd),
	];
	for (const filePath of discovered.values()) roots.push(path.dirname(filePath));
	return roots;
}

function isUnder(childPath: string, roots: string[]): boolean {
	for (const root of roots) {
		const rel = path.relative(root, childPath);
		if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return true;
	}
	return false;
}

export function resolveSkillPaths(
	entries: string[],
	cwd: string,
): { paths: string[]; missing: string[]; rejected: string[] } {
	const paths: string[] = [];
	const missing: string[] = [];
	const rejected: string[] = [];
	const discovered = discoveredSkillMap(cwd);
	const roots = skillRoots(cwd, discovered);
	for (const entry of entries) {
		const raw = entry.trim();
		if (raw.length === 0) continue;
		const direct = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
		if (existsSync(direct)) {
			if (isUnder(direct, roots)) paths.push(direct);
			else rejected.push(raw);
			continue;
		}
		const discoveredPath = discovered.get(raw);
		if (discoveredPath) {
			paths.push(discoveredPath);
			continue;
		}
		const fromAgentsDirs = agentsSkillDirs(cwd)
			.flatMap((dir) => [
				path.join(dir, raw),
				path.join(dir, raw, "SKILL.md"),
				`${path.join(dir, raw)}.md`,
			])
			.find((candidate) => existsSync(candidate));
		if (fromAgentsDirs) paths.push(fromAgentsDirs);
		else missing.push(raw);
	}
	return { paths, missing, rejected };
}

function availableSkillNames(cwd: string): string[] {
	const names = new Set<string>();
	for (const skill of loadSkills({
		cwd,
		agentDir: piAgentDir(),
		skillPaths: payloadSkillPaths(),
		includeDefaults: true,
	}).skills) {
		names.add(skill.name);
	}
	for (const dir of agentsSkillDirs(cwd)) {
		try {
			for (const entry of readdirSync(dir)) names.add(entry.replace(/\.md$/, ""));
		} catch {
			// missing skills dir is fine
		}
	}
	return [...names].sort();
}
function systemPromptFor(agent: AgentDef): string {
	const body = agent.promptBody;
	if (!body) {
		return `TORUS AGENT: ${agent.name}\nROLE: ${agent.description}\n\n${ENV_CONVENTION}\n\n${INFO_HYGIENE}`;
	}
	return `${substituteMarkers(stripFrontmatter(body))}\n\n${ENV_CONVENTION}\n\n${INFO_HYGIENE}`;
}

function substituteMarkers(prompt: string): string {
	const rosterBlock = DELEGATABLE.map((a) => `- ${a.name} — ${a.description}`).join("\n");
	return prompt
		.replaceAll("{{AGENTS}}", `Available agents:\n${rosterBlock}`)
		.replaceAll("{{DELEGATION}}", `Delegation table:\n${rosterBlock}`)
		.replaceAll("{{TOOLS}}", "")
		.replaceAll("{{SKILLS}}", "")
		.replaceAll("{{DYNAMIC}}", "");
}
/** The interrupted outcome's stop clause: the fleet view for an operator stop, the lead (with its reason) for torus_stop. */
function stopNote(request: { by: StopActor; reason?: string }): string {
	if (request.by !== "lead") return "stopped from the fleet view";
	const reason = request.reason ? `: ${flattenPreview(redactSecrets(request.reason), 200)}` : "";
	return `stopped by the lead${reason}`;
}
