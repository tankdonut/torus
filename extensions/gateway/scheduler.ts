/**
 * The gateway's automation scheduler: runs the parsed automation jobs on
 * schedule as session-free delegations. A gateway process is never an engine
 * session, so every fire is a headless delegation of the "main" agent — the
 * same argument shape serve's fire path uses (null parent session, no start
 * marker, no result emission) plus the job's resolved `model` and `tools`.
 *
 * Scheduling: croner computes the next run for cron-kind jobs (the instance is
 * a next-run oracle only — no callback is passed, so croner schedules nothing
 * itself); every-kind jobs derive interval timers from `everyMs`. All timers
 * are owned here (setTimeout, unref'd), so `close()` clears them and settles
 * in-flight fires instead of unwinding croner's own scheduler.
 *
 * State: `lastFired` (job name → fire-start timestamp) persists to a state
 * file through the shared readJson/writeJson helpers. On start, a job whose
 * last fire is older than its interval — or whose next cron occurrence after
 * the last fire already passed — catches up with exactly one fire, never one
 * per missed occurrence; catch-up fires are sequential with a pause between
 * them so a restart after a long outage never stampedes.
 *
 * Concurrency: while a job's fire is still in flight, its scheduled ticks
 * skip (the next occurrence is already armed below the skip). `forceFire`
 * is the test seam and the operator's "run it now" — it bypasses the skip.
 *
 * Failure alerts: a fire that rejects or reports a failed outcome pushes a
 * canned per-cause text to the sink (rate_limit, billing, server_error,
 * timeout, unknown — mapped from the error text). Alerting is not delivery:
 * `no-deliver` jobs still alert on failure and stay silent on success, while
 * `announce` jobs push their final text on success.
 *
 * Fail-closed surfaces: an unknown job name throws out of `forceFire`; a
 * state write failure aborts the fire (never an unrecorded run), rejects a
 * `forceFire`, and rejects `close()` if the final flush fails; background
 * paths (scheduled ticks, catch-up) surface the same failure as a named line
 * on stderr.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { Cron } from "croner";
import { runDelegation } from "../delegation.ts";
import { readJson, writeJson } from "../fsutil.ts";
import type { AutomationJob } from "./automations-spec.ts";

/** Why a fire failed; drives the canned alert text. */
export type FailureCause = "rate_limit" | "billing" | "server_error" | "timeout" | "unknown";

/**
 * Where run results and failure alerts go. The log sink is the default; the
 * channel sink (delivery topics) replaces it for deployments with a chat.
 */
export interface DeliverySink {
	announce(text: string, target?: string): void;
	alert(cause: FailureCause, text: string, target?: string): void;
}

/** Spec-level automations values a job inherits when its header omits them. */
export interface SchedulerDefaults {
	model?: string;
	tools?: string[];
}

/** One automation run about to start, with its model/tools resolution applied. */
export interface SchedulerFireRequest {
	job: AutomationJob;
	/** The job's prompt body, ready to run as a delegation task. */
	task: string;
	/** `job.model`, else the defaults' model, else undefined (engine child default). */
	model?: string;
	/** The job's tool list, else the defaults' tools, else undefined (engine child default). */
	tools?: string[];
	/** Working directory the run starts in. */
	cwd?: string;
}

/** What one fire reports back: the outcome's verdict plus its final text or error. */
export interface SchedulerFireResult {
	ok: boolean;
	/** Final text of a successful run. */
	text?: string;
	/** Failure description of a failed run. */
	error?: string;
}

export type FireFn = (request: SchedulerFireRequest) => Promise<SchedulerFireResult>;

export interface StartSchedulerOptions {
	/** Parsed automation jobs, in boot order. */
	jobs: AutomationJob[];
	/** Delivery surface; defaults to the console log sink. */
	sink?: DeliverySink;
	/** The run executor; defaults to the production runDelegation call as the "main" agent. */
	fire?: FireFn;
	/** Wall clock; inject a fake for tests. */
	now?: () => number;
	/**
	 * Persisted lastFired state file; defaults to "scheduler-state.json" under
	 * the process cwd. The gateway boot passes the data dir's path explicitly.
	 */
	statePath?: string;
	/** Values a job inherits when its header omits `model` or `tools`. */
	defaults?: SchedulerDefaults;
	/** Working directory each fired run starts in; the boot passes the data dir. */
	cwd?: string;
	/** Pause between catch-up fires; default 1000ms. */
	catchUpStaggerMs?: number;
	/** How long close() waits for in-flight fires before abandoning them; default 5000ms. */
	closeGraceMs?: number;
}

export interface SchedulerHandle {
	/** Clear all timers, settle in-flight fires (bounded by the grace), flush state. */
	close(): Promise<void>;
	/**
	 * Run the named job now through the same fire path a scheduled tick uses.
	 * Throws naming the job when it is unknown; rejects when the state record
	 * cannot be written (no unrecorded fires).
	 */
	forceFire(name: string): Promise<void>;
	/** Fires still in flight (the skip-while-active set's size). */
	inFlight(): number;
}

interface SchedulerState {
	lastFired: Record<string, number>;
}

interface JobRuntime {
	job: AutomationJob;
	/** Croner next-run oracle for cron-kind jobs; never schedules on its own. */
	schedule?: Cron;
	/** Absolute next-due timestamp (injected-clock domain); undefined = dormant. */
	dueAtMs?: number;
	timer?: NodeJS.Timeout;
	/** True when the armed timer was clamped to the setTimeout cap and may wake early. */
	clamped?: boolean;
}

/** Node rejects delays past the 32-bit timer range; clamp and re-arm on early wake. */
const MAX_TIMEOUT_MS = 2_147_000_000;

const DEFAULT_CATCH_UP_STAGGER_MS = 1_000;
const DEFAULT_CLOSE_GRACE_MS = 5_000;

const CAUSE_PATTERNS: ReadonlyArray<readonly [FailureCause, RegExp]> = [
	["rate_limit", /rate limit|429|too many requests/i],
	["billing", /billing|quota|insufficient (funds|credits?)|payment/i],
	["timeout", /timed? ?out|timeout|deadline exceeded/i],
	["server_error", /server error|internal server error|bad gateway|service unavailable|\b5\d\d\b/i],
];

/** Canned per-cause alert texts, in the spirit of agent-base's failure alerts. */
const FAILURE_TEXTS: Record<FailureCause, (name: string) => string> = {
	rate_limit: (name) =>
		`Automation "${name}" hit the model provider rate limit and did not run. It will retry at its next scheduled time.`,
	billing: (name) =>
		`Automation "${name}" failed: the provider rejected the run for billing or quota reasons. Check the configured provider's credits and billing state.`,
	server_error: (name) =>
		`Automation "${name}" failed: the provider returned a server error. This is usually transient; it will retry at its next scheduled time.`,
	timeout: (name) =>
		`Automation "${name}" failed: the run exceeded its time budget and was stopped. Consider narrowing the task or raising the budget.`,
	unknown: (name) =>
		`Automation "${name}" failed with an unexpected error. Check the gateway logs for details.`,
};

/**
 * Log-line sink: announces on stdout, alerts on stderr. The default when no
 * sink is passed, and the fallback the delivery module's inert handle
 * delegates to when the channel has no credentials.
 */
export const LOG_SINK: DeliverySink = {
	announce: (text, target) => {
		process.stdout.write(`torus gateway: announce${target ? ` to ${target}` : ""}: ${text}\n`);
	},
	alert: (cause, text, target) => {
		process.stderr.write(
			`torus gateway: alert [${cause}]${target ? ` to ${target}` : ""}: ${text}\n`,
		);
	},
};

/**
 * The production fire: a session-free delegation of the "main" agent, the
 * same headless argument shape serve's fire path uses, with the job's
 * resolved model and tools in the options bag.
 */
const productionFire: FireFn = async (request) => {
	const handleTag = `gw-${randomUUID().slice(0, 8)}`;
	const outcome = await runDelegation(
		"main",
		request.task,
		request.cwd,
		undefined,
		null,
		handleTag,
		null,
		false,
		false,
		{ model: request.model ?? null, meshKind: "gateway", tools: request.tools },
	);
	return outcome.ok ? { ok: true, text: outcome.text } : { ok: false, error: outcome.text };
};

function mapFailureCause(message: string | undefined): FailureCause {
	const text = message ?? "";
	for (const [cause, pattern] of CAUSE_PATTERNS) {
		if (pattern.test(text)) return cause;
	}
	return "unknown";
}

/**
 * The announce/alert target: the value of the env var named by the job's
 * `topic-env` header; undefined when unset or empty.
 */
function resolveTarget(job: AutomationJob): string | undefined {
	if (job.topicEnv === undefined) return undefined;
	const value = process.env[job.topicEnv];
	return value !== undefined && value.length > 0 ? value : undefined;
}

/**
 * Load the persisted state; a file that exists but is unreadable, unparsable,
 * or wrongly shaped throws (naming the path) — silently starting from empty
 * would let restart catch-up re-fire recent jobs.
 */
function readState(file: string): SchedulerState {
	if (!existsSync(file)) return { lastFired: {} };
	const parsed = readJson<unknown>(file, null);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`scheduler state file "${file}" is not a JSON object`);
	}
	const rawLastFired = (parsed as { lastFired?: unknown }).lastFired;
	if (rawLastFired === undefined) return { lastFired: {} };
	if (typeof rawLastFired !== "object" || rawLastFired === null || Array.isArray(rawLastFired)) {
		throw new Error(`scheduler state file "${file}": "lastFired" must be an object`);
	}
	const lastFired: Record<string, number> = {};
	for (const [name, value] of Object.entries(rawLastFired as Record<string, unknown>)) {
		if (typeof value !== "number" || !Number.isFinite(value)) {
			throw new Error(
				`scheduler state file "${file}": lastFired["${name}"] must be a finite timestamp`,
			);
		}
		lastFired[name] = value;
	}
	return { lastFired };
}

/** An unref'd sleep so a pause never holds the process open. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		if (ms <= 0) {
			resolve();
			return;
		}
		const timer = setTimeout(resolve, ms);
		timer.unref();
	});
}

/**
 * Start the automation scheduler. Runs synchronously (no await before the
 * handle): the armed timers and the catch-up sequence start in the
 * background, and `close()` settles what is still in flight.
 */
export function startScheduler(options: StartSchedulerOptions): SchedulerHandle {
	const jobs = options.jobs;
	const sink = options.sink ?? LOG_SINK;
	const fire = options.fire ?? productionFire;
	const clock = options.now ?? Date.now;
	const statePath = options.statePath ?? "scheduler-state.json";
	const defaults = options.defaults ?? {};
	const cwd = options.cwd;
	const staggerMs = options.catchUpStaggerMs ?? DEFAULT_CATCH_UP_STAGGER_MS;
	const closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;

	const jobsByName = new Map<string, AutomationJob>();
	for (const job of jobs) {
		if (jobsByName.has(job.name)) {
			throw new Error(`duplicate automation job name "${job.name}"`);
		}
		jobsByName.set(job.name, job);
	}

	const state = readState(statePath);
	const runtimes = new Map<string, JobRuntime>();
	const activeCounts = new Map<string, number>();
	const activeFires = new Set<Promise<void>>();
	let dirty = false;
	let closing = false;

	function buildRequest(job: AutomationJob): SchedulerFireRequest {
		const model = job.model ?? defaults.model;
		const tools =
			job.tools.length > 0
				? [...job.tools]
				: defaults.tools !== undefined && defaults.tools.length > 0
					? [...defaults.tools]
					: undefined;
		return { job, task: job.body, model, tools, cwd };
	}

	/** Persist one fire-start timestamp; a write failure throws (never an unrecorded fire). */
	function record(name: string): void {
		dirty = true;
		state.lastFired[name] = clock();
		writeJson(statePath, { lastFired: state.lastFired });
		dirty = false;
	}

	/**
	 * Run one job end to end: record first (fail-closed against stampedes),
	 * then fire; a failed outcome or a rejected fire alerts, a successful
	 * announce-delivery pushes the final text. Rejects only when the state
	 * record cannot be written — that failure must surface, not alert.
	 */
	async function runJob(job: AutomationJob): Promise<void> {
		activeCounts.set(job.name, (activeCounts.get(job.name) ?? 0) + 1);
		const attempt = (async () => {
			record(job.name);
			try {
				const outcome = await fire(buildRequest(job));
				if (!outcome.ok) {
					const cause = mapFailureCause(outcome.error);
					sink.alert(cause, FAILURE_TEXTS[cause](job.name), resolveTarget(job));
					return;
				}
				if (job.deliver === "announce") {
					sink.announce(outcome.text ?? "", resolveTarget(job));
				}
			} catch (error) {
				const cause = mapFailureCause(error instanceof Error ? error.message : String(error));
				sink.alert(cause, FAILURE_TEXTS[cause](job.name), resolveTarget(job));
			}
		})();
		activeFires.add(attempt);
		try {
			await attempt;
		} finally {
			activeFires.delete(attempt);
			const stillRunning = (activeCounts.get(job.name) ?? 1) - 1;
			if (stillRunning <= 0) activeCounts.delete(job.name);
			else activeCounts.set(job.name, stillRunning);
		}
	}

	/** Background fire path: a state-record failure surfaces as a named stderr line. */
	function fireDetached(job: AutomationJob): void {
		runJob(job).catch((error: unknown) => {
			const detail = error instanceof Error ? error.message : String(error);
			process.stderr.write(
				`torus gateway: scheduler: automation "${job.name}" state record failed: ${detail}\n`,
			);
		});
	}

	function arm(rt: JobRuntime): void {
		if (rt.timer !== undefined) {
			clearTimeout(rt.timer);
			rt.timer = undefined;
		}
		const due = rt.dueAtMs;
		if (due === undefined) return;
		const delay = Math.max(0, due - clock());
		rt.clamped = delay > MAX_TIMEOUT_MS;
		const timer = setTimeout(() => tick(rt), Math.min(delay, MAX_TIMEOUT_MS));
		timer.unref();
		rt.timer = timer;
	}

	function tick(rt: JobRuntime): void {
		rt.timer = undefined;
		if (rt.clamped && rt.dueAtMs !== undefined && clock() < rt.dueAtMs) {
			arm(rt); // the setTimeout cap woke us early — still not due
			return;
		}
		rt.clamped = false;
		if ((activeCounts.get(rt.job.name) ?? 0) > 0) {
			// Skip while a previous run of the same job is still in flight;
			// the next occurrence is armed below either way.
		} else {
			fireDetached(rt.job);
		}
		const schedule = rt.job.schedule;
		if (schedule.kind === "every") {
			rt.dueAtMs = (rt.dueAtMs ?? clock()) + schedule.everyMs;
		} else {
			rt.dueAtMs = rt.schedule?.nextRun(new Date(clock()))?.getTime();
		}
		arm(rt);
	}

	function isMissed(rt: JobRuntime, last: number): boolean {
		const nowMs = clock();
		const schedule = rt.job.schedule;
		if (schedule.kind === "every") return nowMs - last > schedule.everyMs;
		const nextAfterLast = rt.schedule?.nextRun(new Date(last))?.getTime();
		return nextAfterLast !== undefined && nextAfterLast <= nowMs;
	}

	// Build one runtime per job and arm its scheduled loop. A cron job keeps a
	// croner instance as a pure next-run oracle (no callback — croner schedules
	// nothing); an every-kind job anchors its next due on the last fire when
	// that fire is still within the interval, so a restart never shifts cadence.
	const missedJobs: AutomationJob[] = [];
	for (const job of jobs) {
		const rt: JobRuntime = { job };
		const schedule = job.schedule;
		if (schedule.kind === "cron") {
			rt.schedule = new Cron(schedule.cron, { catch: false });
			rt.dueAtMs = rt.schedule.nextRun(new Date(clock()))?.getTime();
		} else {
			const last = state.lastFired[job.name];
			if (last !== undefined && clock() - last <= schedule.everyMs) {
				rt.dueAtMs = last + schedule.everyMs;
			} else {
				// Fresh job: first occurrence one interval out. A missed job
				// catches up immediately below; its anchor moves to now.
				rt.dueAtMs = clock() + schedule.everyMs;
			}
		}
		runtimes.set(job.name, rt);
		const last = state.lastFired[job.name];
		if (last !== undefined && isMissed(rt, last)) missedJobs.push(job);
		arm(rt);
	}

	// Restart catch-up: exactly one fire per missed job, sequential with a
	// pause between fires — never one per missed occurrence, never parallel.
	void (async () => {
		for (const [index, job] of missedJobs.entries()) {
			if (index > 0) {
				await sleep(staggerMs);
				if (closing) return;
			}
			await runJob(job).catch((error: unknown) => {
				const detail = error instanceof Error ? error.message : String(error);
				process.stderr.write(
					`torus gateway: scheduler: automation "${job.name}" catch-up state record failed: ${detail}\n`,
				);
			});
			if (closing) return;
		}
	})();

	return {
		async close(): Promise<void> {
			closing = true;
			for (const rt of runtimes.values()) {
				if (rt.timer !== undefined) {
					clearTimeout(rt.timer);
					rt.timer = undefined;
				}
				rt.schedule?.stop();
			}
			if (activeFires.size > 0) {
				await Promise.race([Promise.allSettled([...activeFires]), sleep(closeGraceMs)]);
			}
			if (dirty) {
				writeJson(statePath, { lastFired: state.lastFired });
				dirty = false;
			}
		},
		forceFire(name: string): Promise<void> {
			const job = jobsByName.get(name);
			if (job === undefined) throw new Error(`unknown automation job "${name}"`);
			return runJob(job);
		},
		inFlight: () => activeFires.size,
	};
}
