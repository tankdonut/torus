/**
 * torus — spec-execution work state.
 *
 * Binds an active torus spec file to the session so execution survives
 * compaction and restarts: progress is parsed live from the spec's column-zero
 * checkboxes (the spec stays the single source of truth). Decision record:
 * docs/adr/0007-keep-the-plan-file-the-source-of-truth.md. A per-session cache
 * holds the binding between mutations, an append-only JSONL ledger records
 * evidence, and an active-work context block is injected into every turn until
 * work_complete succeeds.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
	type AgentToolResult,
	defineTool,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { torusContextBlock } from "../context-block.ts";
import { displayPath, projectStateDir, torusHome } from "../fsutil.ts";
import { TORUS_MARKER } from "../markers.ts";
import { gateExtension, isEngineChild, type PlatformSupport } from "../platform.ts";
import { currentSessionId } from "../registry.ts";
import { lintSpec } from "../specgrammar.ts";
import { readTodoState } from "../todo-state.ts";
import { resolveTrackerConfig } from "../tracker/config.ts";
import type { TrackerBackend } from "../tracker/core.ts";
import { createGithubBackend } from "../tracker/github.ts";
import type { ResolvedLabels } from "../tracker/labels.ts";
import { createLocalBackend } from "../tracker/local.ts";
import {
	activeWorkCache,
	activeWorkFor,
	FRONTIER_TASK_LINES,
	formatElapsed,
	frontierLines,
	frontierTasks,
	type LedgerEntry,
	ledgerFile,
	listWorkStates,
	parseSpecTasks,
	readLedger,
	readLedgerFull,
	readWorkState,
	SESSION_LEDGER_TAIL,
	SESSION_TASK_STRUCTURE,
	type SessionWorkState,
	safeReaddir,
	type WorkIssue,
	type WorkState,
	workContextBlock,
	workDir,
	writeWorkState,
} from "../work-state.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

/** Plans live under the per-project state dir. */
function plansDir(): string {
	return path.join(projectStateDir(), "plans");
}

/**
 * Column-zero approval marker: plain text by design, so it can never be
 * mistaken for (or collide with) a task checkbox row.
 */
const APPROVAL_RE = /^Approval: (.+)$/;

/**
 * Resolve a user-supplied spec reference: an absolute file path, or a stem
 * (full or unique prefix) under the project's plans dir. Errors carry
 * candidates so the caller can surface a selection instead of guessing.
 */
export function resolveSpec(ref: string): { specPath: string; slug: string } | { error: string } {
	const trimmed = ref.trim();
	if (trimmed.length === 0) return { error: "no spec reference given" };
	if (path.isAbsolute(trimmed)) {
		if (!fileExists(trimmed)) return { error: `spec file not found: ${trimmed}` };
		const misfiled = misfiledSpecError(trimmed);
		if (misfiled !== null) return { error: misfiled };
		return { specPath: trimmed, slug: slugFor(trimmed) };
	}
	const dir = plansDir();
	const stems = safeReaddir(dir)
		.filter((file) => file.endsWith(".md"))
		.sort()
		.map((file) => file.replace(/\.md$/, ""));
	if (stems.length === 0) {
		return {
			error:
				misfiledTwinError(trimmed) ??
				`no specs under ${displayPath(dir)} — pass an absolute spec path`,
		};
	}
	const exact = stems.filter((stem) => stem === trimmed);
	if (exact.length === 1) return specResult(dir, exact[0] ?? trimmed);
	const prefix = stems.filter((stem) => stem.startsWith(trimmed));
	if (prefix.length === 1) return specResult(dir, prefix[0] ?? trimmed);
	if (prefix.length > 1) {
		return { error: `ambiguous spec "${trimmed}" — candidates: ${prefix.join(", ")}` };
	}
	return {
		error:
			misfiledTwinError(trimmed) ??
			`no spec matches "${trimmed}" — available: ${stems.slice(-8).join(", ") || "(none)"}`,
	};
}

/**
 * Guard against hand-derived project keys: a spec sitting under a DIFFERENT
 * state key than this project's is almost certainly misfiled (the classic
 * slip converts dots in the key — github.com → github-com — creating a
 * phantom twin of the real state dir). Binding it would split state: the
 * work json and ledger land under this project's key while the spec lives
 * under the phantom. Refuse and name the canonical location instead.
 */
function misfiledSpecError(file: string): string | null {
	const stateRoot = path.join(torusHome(), "state");
	if (!file.startsWith(`${stateRoot}${path.sep}`)) return null;
	const canonical = plansDir();
	if (file.startsWith(`${canonical}${path.sep}`)) return null;
	return `spec is filed under a different project state key: ${displayPath(file)} — this project's plans dir is ${displayPath(canonical)}. Hand-derived keys misfile specs; move the file (or pass its stem) instead. $TORUS_STATE_DIR expands to the correct root.`;
}

/**
 * Stem resolution misses specs stranded in the classic hand-derived twin of
 * this project's state dir (dots dashed: github.com → github-com) — the twin
 * is invisible to every tool, so the stem looks lost. When the requested stem
 * sits there, name the file and the canonical dir instead of a plain miss so
 * the caller can move it and retry.
 */
function misfiledTwinError(stem: string): string | null {
	const twinPlans = plansDir().replaceAll(".", "-");
	const hits = safeReaddir(twinPlans)
		.filter((file) => file.endsWith(".md"))
		.map((file) => file.replace(/\.md$/, ""))
		.filter((twin) => twin === stem || twin.startsWith(stem))
		.sort();
	if (hits.length === 0) return null;
	const listed = hits.map((hit) => `${hit}.md`).join(", ");
	return `${listed} sits in a phantom twin state dir: ${displayPath(twinPlans)} — move the file under ${displayPath(plansDir())} and retry by stem. Hand-derived keys misfile specs; $TORUS_STATE_DIR expands to the correct root.`;
}

function specResult(project: string, stem: string): { specPath: string; slug: string } {
	return { specPath: path.join(project, `${stem}.md`), slug: slugFor(stem) };
}

function fileExists(file: string): boolean {
	try {
		readFileSync(file, "utf-8");
		return true;
	} catch {
		return false;
	}
}

/** State-file slug: the spec stem restricted to a filesystem-safe charset. */
function slugFor(stemOrPath: string): string {
	const stem = stemOrPath.endsWith(".md")
		? path.basename(stemOrPath, ".md")
		: path.basename(stemOrPath);
	const slug = stem
		.replace(/[^a-zA-Z0-9._-]/g, "-")
		.replace(/-+/g, "-")
		.slice(0, 120);
	return slug.length > 0 ? slug : "spec";
}

/**
 * Session-entry mirror binding for ledger rows, captured at registration.
 * Null when the engine (or a test fake) exposes no appendEntry.
 */
let mirrorSessionEntry: ((customType: string, data?: unknown) => void) | null = null;

export function appendLedgerEntry(slug: string, entry: LedgerEntry): void {
	// One invalidation rule: any mutation clears the active-work cache.
	activeWorkCache.clear();
	mkdirSync(workDir(), { recursive: true });
	const ledger = ledgerFile(slug);
	// The ledger JSONL file is the source of truth (cross-session by design);
	// it is written first and its failure is the only fatal one.
	appendFileSync(ledger, `${JSON.stringify(entry)}\n`, "utf-8");
	// Mirror-only: the session entry below duplicates the row so replay
	// surfaces (resume, tree, HTML export) show it in this session — the file
	// above remains authoritative. Best-effort: a mirror failure must never
	// break an append that already landed, so it is swallowed silently.
	if (mirrorSessionEntry) {
		try {
			mirrorSessionEntry(TORUS_MARKER.workLedger, entry);
		} catch {}
	}
}

/**
 * Gate for work_complete: null when every task row is closed (checked, or
 * closed with a recorded gap), otherwise the blocking-message string naming
 * what remains.
 */
export function completionBlocker(markdown: string): string | null {
	const { tasks, done } = parseSpecTasks(markdown);
	if (tasks.length === 0) return "spec has no column-zero checkbox tasks to verify";
	if (done < tasks.length) {
		const remaining = tasks
			.filter((t) => !t.checked && !t.blocked)
			.slice(0, 10)
			.map((t) => `- L${t.line}: ${t.title.slice(0, 80)}`);
		const more = tasks.length - done - remaining.length;
		return `spec still has ${tasks.length - done} unchecked task(s):\n${remaining.join("\n")}${
			more > 0 ? `\n- …and ${more} more` : ""
		}`;
	}
	return null;
}

/** The spec's approval marker value (e.g. "tankdonut 2026-10-07"), or null when it carries none. */
export function approvalMarker(markdown: string): string | null {
	for (const line of markdown.split("\n")) {
		const value = APPROVAL_RE.exec(line)?.[1]?.trim();
		if (value) return value;
	}
	return null;
}

/**
 * Gate for work_start: null when the spec carries an approval marker —
 * "Approval: <user/date>" from an accepted spec, or the recorded
 * "Approval: skipped (--yes)" escape — otherwise the blocking-message string.
 */
export function approvalBlocker(markdown: string): string | null {
	return approvalMarker(markdown) === null
		? 'spec lacks an approval marker (add a line "Approval: <user/date>", or "Approval: skipped (--yes)" to bind without review)'
		: null;
}

/**
 * Gate for work_start: null when the spec passes the grammar lint (lintSpec),
 * otherwise a blocking string listing up to five line-addressed violations.
 * Runs unconditionally — assumeApproved does not bypass it.
 */
export function specLintBlocker(markdown: string): string | null {
	const violations = lintSpec(markdown);
	if (violations.length === 0) return null;
	const shown = violations
		.slice(0, 5)
		.map((violation) => `line ${violation.line}: ${violation.message}`);
	const more = violations.length - shown.length;
	return `spec lint: ${shown.join("; ")}${more > 0 ? ` + ${more} more` : ""}`;
}

/**
 * Resolve a slug the way a dispatch text carries it: exact, else a unique
 * substring match (leads paraphrase dated stems — "release-workflow-
 * implementation" for "2026-10-04-release-workflow-implementation").
 * Ambiguity and misses list candidates so one retry fixes it.
 */
export function resolveLedgerSlug(slug: string): { slug: string } | { error: string } {
	const known = [...new Set(listWorkStates().map((state) => state.slug))];
	if (known.includes(slug)) return { slug };
	const matches = known.filter((s) => s.includes(slug));
	if (matches.length === 1) return { slug: matches[0] ?? slug };
	if (matches.length > 1) {
		return { error: `ambiguous work slug "${slug}" — candidates: ${matches.join(", ")}` };
	}
	return {
		error: `no work state for slug "${slug}" — known works: ${
			known.slice(-8).join(", ") || "(none)"
		} (the lead passes the exact slug in the dispatch text)`,
	};
}

/**
 * Validation for cross-session ledger appends (delegated builders writing to
 * a work they were told about by slug): the work must exist and be active.
 */
export function ledgerAppendError(slug: string): string | null {
	const resolved = resolveLedgerSlug(slug);
	if ("error" in resolved) return resolved.error;
	const state = readWorkState(resolved.slug);
	if (!state) return `no work state for slug "${resolved.slug}"`;
	if (state.status !== "active")
		return `work "${resolved.slug}" is ${state.status} — its ledger is closed`;
	return null;
}

function refreshLastActive(state: WorkState): WorkState {
	return { ...state, lastActiveAt: Date.now() };
}

/** A tracker backend open for work binding, plus the kind that names the claimant. */
interface WorkTracker {
	backend: TrackerBackend;
	kind: "github" | "local";
}

/**
 * Test-only tracker factory override: returns the backend work_start and
 * work_complete open, or null to stand in for a tracker that is off. Null
 * itself restores the real factory (resolveTrackerConfig + the CLI's
 * createGithubBackend / createLocalBackend).
 */
let trackerFactoryOverride: (() => WorkTracker | null) | null = null;
export function _setWorkTrackerFactory(factory: (() => WorkTracker | null) | null): void {
	trackerFactoryOverride = factory;
}

const TRACKER_OFF =
	"the tracker is off or cannot be detected in this repository — bind a spec file instead";

/**
 * The tracker backend for the current repository, resolved the way the tracker
 * CLI resolves it (config + `git remote get-url origin`), or the refusal line
 * when the tracker is off or detection fails. A `stem` scopes the local
 * backend to one plan: reads work stemless, writes (claim, close) need it.
 * Callers dispose the backend.
 */
async function openTracker(stem?: string): Promise<WorkTracker | string> {
	if (trackerFactoryOverride !== null) {
		return trackerFactoryOverride() ?? TRACKER_OFF;
	}
	let kind: "github" | "local";
	let repo: string | null = null;
	let issuesPath: string;
	let labels: ResolvedLabels;
	try {
		const config = await resolveTrackerConfig({ cwd: process.cwd(), stderr: () => {} });
		if (config.kind === "off") return TRACKER_OFF;
		kind = config.kind;
		repo = config.repo;
		issuesPath = config.issuesPath;
		labels = config.labels;
	} catch {
		return TRACKER_OFF;
	}
	if (kind === "github") {
		if (repo === null) return TRACKER_OFF;
		return { backend: createGithubBackend({ repo, labels }), kind };
	}
	return {
		backend: createLocalBackend({
			cwd: process.cwd(),
			stem: stem ?? null,
			labels,
			issuesPath,
		}),
		kind,
	};
}

/** Runs `fn` against an opened tracker backend, disposing it either way; a string is the tracker-off refusal. */
async function withTracker<T>(
	stem: string | undefined,
	fn: (tracker: WorkTracker) => Promise<T>,
): Promise<T | string> {
	const tracker = await openTracker(stem);
	if (typeof tracker === "string") return tracker;
	try {
		return await fn(tracker);
	} finally {
		tracker.backend.dispose();
	}
}

/** Who claims on the local backend: the repository's `git config user.name`, else `$USER`, else `unknown`. */
function localClaimant(cwd: string): string {
	const env = { ...process.env };
	for (const name of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) {
		delete env[name];
	}
	const result = spawnSync("git", ["config", "user.name"], { cwd, env, encoding: "utf8" });
	const configured = result.status === 0 ? result.stdout.trim() : "";
	for (const name of [configured, process.env["USER"]]) {
		if (name !== undefined && name !== "") return name;
	}
	return "unknown";
}

/** Today's local date as `yyyy-mm-dd`, the way the tracker CLI dates its close comments. */
function today(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The uniform tool refusal shape: one text line, isError. */
function refusedResult(text: string): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details: {}, isError: true };
}

/** Names joined for a refusal's `got …` tail: `a`, `a and b`, or `a, b, and c`. */
function listed(names: readonly string[]): string {
	const last = names.at(-1);
	if (last === undefined) return "none";
	const head = names.slice(0, -1);
	return head.length === 0 ? last : `${head.join(", ")}${head.length > 1 ? "," : ""} and ${last}`;
}

/** File binding: the pre-issue work_start body, unchanged. */
async function startSpecBinding(
	sessionId: string,
	specRef: string,
	assumeApproved: boolean,
): Promise<AgentToolResult<unknown>> {
	const resolved = resolveSpec(specRef);
	if ("error" in resolved) {
		return refusedResult(resolved.error);
	}
	let markdown: string;
	try {
		markdown = readFileSync(resolved.specPath, "utf-8");
	} catch {
		return refusedResult(`cannot read spec: ${displayPath(resolved.specPath)}`);
	}
	const lint = specLintBlocker(markdown);
	if (lint) {
		return refusedResult(`REFUSED — ${lint}`);
	}
	const { tasks, done } = parseSpecTasks(markdown);
	if (tasks.length === 0) {
		return refusedResult(
			"spec has no column-zero checkbox tasks (`- [ ]` / `- [x]` / `- [~]` N. title) — nothing to execute",
		);
	}
	const marker = approvalMarker(markdown);
	const blocker = assumeApproved ? null : approvalBlocker(markdown);
	if (blocker) {
		return refusedResult(`REFUSED — ${blocker}`);
	}
	const approval = assumeApproved ? "assumed" : (marker ?? "");
	const now = Date.now();
	const prior = readWorkState(resolved.slug);
	const state: WorkState = {
		slug: resolved.slug,
		specPath: resolved.specPath,
		sessionId,
		status: "active",
		createdAt: prior?.createdAt ?? now,
		startedAt: prior?.startedAt ?? now,
		lastActiveAt: now,
		completedAt: null,
	};
	writeWorkState(state);
	appendLedgerEntry(resolved.slug, {
		ts: new Date().toISOString(),
		sessionId,
		event: "start",
		text: prior ? "work rebound to a new session (resume)" : "work started",
		approval,
	});
	const frontier = frontierTasks(tasks);
	const body = [
		`${prior ? "Resumed" : "Started"}: ${displayPath(resolved.specPath)}`,
		`Progress: ${done}/${tasks.length} tasks checked (${formatElapsed(now - state.startedAt)} elapsed)`,
		...(frontier.length > 0
			? frontierLines(frontier, Infinity)
			: ["All tasks checked — run the final verification wave, then work_complete"]),
	].join("\n");
	return { content: [{ type: "text", text: body }], details: { slug: resolved.slug } };
}

/**
 * Issue binding: claim the open task issue through the tracker backend and
 * snapshot it. The claim is the approval — no marker gate. The ledger slug
 * keys off the issue's plan stem, exactly as a file binding keys off its
 * spec's stem.
 */
async function startIssueBinding(
	sessionId: string,
	issueRef: number,
): Promise<AgentToolResult<unknown>> {
	const listed = await withTracker(undefined, async ({ backend }) => backend.listTaskIssues());
	if (typeof listed === "string") return refusedResult(`REFUSED — ${listed}`);
	const bound = listed.find((t) => t.ref === issueRef);
	if (bound === undefined) {
		return refusedResult(`REFUSED — no task issue #${issueRef} in the tracker`);
	}
	if (!bound.open) {
		return refusedResult(`REFUSED — task issue #${issueRef} (${bound.title}) is already closed`);
	}
	const started = await withTracker<AgentToolResult<unknown>>(
		bound.plan,
		async ({ backend, kind }) => {
			await backend.claim(bound.ref, kind === "github" ? "@me" : localClaimant(process.cwd()));
			const body = await backend.readBody(bound.ref);
			const frontier = listed
				.filter((t) => t.plan === bound.plan && t.open && t.ref !== bound.ref)
				.map((t) => ({ ref: t.ref, task: t.task, title: t.title, blocked: t.blockers.length > 0 }));
			const slug = slugFor(bound.plan);
			const now = Date.now();
			const prior = readWorkState(slug);
			const state: WorkState = {
				slug,
				issue: {
					ref: bound.ref,
					stem: bound.plan,
					task: bound.task,
					title: bound.title,
					body,
					frontier,
				},
				sessionId,
				status: "active",
				createdAt: prior?.createdAt ?? now,
				startedAt: prior?.startedAt ?? now,
				lastActiveAt: now,
				completedAt: null,
			};
			writeWorkState(state);
			appendLedgerEntry(slug, {
				ts: new Date().toISOString(),
				sessionId,
				event: "start",
				text: prior
					? `work rebound to task issue #${bound.ref} (resume)`
					: `work started on task issue #${bound.ref}`,
				approval: `claim #${bound.ref}`,
			});
			const frontierShown = frontier
				.slice(0, FRONTIER_TASK_LINES)
				.map((t) => `Frontier: ${t.task}. ${t.title} (${t.blocked ? "blocked" : "open"})`);
			const unshown = frontier.length - frontierShown.length;
			if (unshown > 0) frontierShown.push(`Frontier: …and ${unshown} more`);
			const text = [
				`${prior ? "Resumed" : "Started"}: task issue #${bound.ref} — ${bound.title} (${bound.plan})`,
				`Task: ${bound.task}`,
				`Next: ${bound.task}. ${bound.title}`,
				...frontierShown,
			].join("\n");
			return { content: [{ type: "text", text }], details: { slug } };
		},
	);
	if (typeof started === "string") return refusedResult(`REFUSED — ${started}`);
	return started;
}

/**
 * A session binding's persisted state. `specPath` is an explicit null — what
 * tells session work from a spec binding, where an issue binding merely omits
 * the field — and the optional objective rides along for the per-turn block.
 * WorkState types specPath as an optional string, so the shape is asserted at
 * the disk boundary rather than declared there.
 */
/** The session start row's provenance: the in-session directive stands in for an approval marker. */
const SESSION_START_TEXT = "session work started (directive is the approval)";

/** The per-turn pointer at session work's task-structure surface: the block carries no task list of its own. */
/**
 * Session binding: open a dated ledger for the session's own multi-batch
 * program. The name is the work's short name and a fresh slug is today's date
 * plus it; a work whose slug uniquely contains the name resumes instead, so
 * a later session rebinding the same short name keeps one ledger. No approval
 * gate (the in-session directive is the approval) and no spec to parse (the
 * session todo list is the task structure).
 */
function startSessionBinding(
	sessionId: string,
	name: string,
	objective?: string,
): AgentToolResult<unknown> {
	const trimmed = name.trim();
	if (trimmed === "") return refusedResult("REFUSED — session work needs a short name");
	if (objective !== undefined && /\r|\n/.test(objective))
		return refusedResult("REFUSED — the objective must be a single line");
	const short = slugFor(trimmed);
	const resolved = resolveLedgerSlug(short);
	if ("error" in resolved && resolved.error.startsWith("ambiguous"))
		return refusedResult(resolved.error);
	const prior =
		"error" in resolved ? null : (readWorkState(resolved.slug) as SessionWorkState | null);
	if (prior && prior.specPath !== null) {
		const binding = prior.issue ? "task-issue" : "spec";
		const by = prior.issue ? "issue" : "spec";
		return refusedResult(
			`REFUSED — work "${prior.slug}" is a ${binding} binding, not session work — bind it by ${by} or pick another session name`,
		);
	}
	if (prior?.status === "complete")
		return refusedResult(
			`REFUSED — work "${prior.slug}" is complete — session work does not reopen; start a new session work under a different name`,
		);
	const slug = prior?.slug ?? `${today()}-${short}`;
	const goal = objective?.trim() || prior?.objective;
	const now = Date.now();
	const state: SessionWorkState = {
		slug,
		specPath: null,
		sessionId,
		status: "active",
		createdAt: prior?.createdAt ?? now,
		startedAt: prior?.startedAt ?? now,
		lastActiveAt: now,
		completedAt: null,
		...(goal !== undefined && { objective: goal }),
	};
	writeWorkState(state as unknown as WorkState);
	appendLedgerEntry(slug, {
		ts: new Date().toISOString(),
		sessionId,
		event: "start",
		text: SESSION_START_TEXT,
	});
	const body = [
		`${prior ? "Resumed" : "Started"}: ${slug} (session work${prior ? `, ${formatElapsed(now - state.startedAt)} since it began` : ""})`,
		...(goal !== undefined ? [`Objective: ${goal}`] : []),
		SESSION_TASK_STRUCTURE,
	].join("\n");
	return { content: [{ type: "text", text: body }], details: { slug } };
}

/**
 * The per-turn block for a session-bound work, or null when the session's
 * active work is a spec or issue binding (their renderer stays theirs). The
 * block carries the slug, the objective, the binding status, the ledger tail,
 * and the pointer at the todo list; it parses no checkbox rows and reports
 * no frontier of its own.
 */
export function sessionWorkContextBlock(sessionId: string | null): string | null {
	const state = activeWorkFor(sessionId) as SessionWorkState | null;
	if (!state || state.specPath !== null) return null;
	const tail = readLedger(state.slug, SESSION_LEDGER_TAIL);
	const tailLines =
		tail.length > 0
			? `\nLedger tail:\n${tail.map((e) => `- [${e.event}] ${e.text.slice(0, 120)}`).join("\n")}`
			: "";
	return torusContextBlock(
		"work",
		`Active session work; the in-session directive is the contract and the ledger is the evidence, resume from them, never from memory
Work: ${state.slug} (session binding, ${state.status})
${state.objective === undefined ? "" : `Objective: ${state.objective}\n`}${SESSION_TASK_STRUCTURE}${tailLines}
Record evidence with work_note; only work_complete (which refuses while the todo list holds an open item or the ledger lacks a verified OKAY row) ends execution.`,
	);
}

/**
 * Issue binding completion: the backend runs live — a closed bound issue is a
 * refusal — then the complete ledger row lands and the issue closes with the
 * ledger file as its evidence. State completes only after the ledger row is
 * in, so a close that throws leaves the work active and retryable.
 */
async function completeIssueBinding(
	active: WorkState,
	issue: WorkIssue,
	summary: string,
): Promise<AgentToolResult<unknown>> {
	const done = await withTracker<AgentToolResult<unknown>>(issue.stem, async ({ backend }) => {
		const issues = await backend.listTaskIssues();
		const bound = issues.find((t) => t.ref === issue.ref);
		if (bound === undefined || !bound.open) {
			return refusedResult(
				`REFUSED — task issue #${issue.ref} (${issue.title}) is already closed; nothing to complete`,
			);
		}
		const now = Date.now();
		const state: WorkState = {
			...active,
			status: "complete",
			lastActiveAt: now,
			completedAt: now,
		};
		const ledgerRows = readLedger(state.slug, Number.POSITIVE_INFINITY);
		writeWorkState(state);
		appendLedgerEntry(state.slug, {
			ts: new Date().toISOString(),
			sessionId: currentSessionId() ?? "unknown",
			event: "complete",
			text: summary.slice(0, 500),
		});
		let evidence: string | undefined;
		try {
			evidence = readFileSync(ledgerFile(state.slug), "utf-8");
		} catch {}
		await backend.close(issue.ref, `Done: task ${issue.task} closed ${today()}`, evidence);
		const body = [
			"WORK COMPLETE",
			`ISSUE: #${issue.ref} ${issue.title}`,
			`TASK: ${issue.task}`,
			`ELAPSED: ${formatElapsed(now - state.startedAt)}`,
			`LEDGER ROWS: ${ledgerRows.length}`,
		].join("\n");
		return { content: [{ type: "text", text: body }], details: { complete: true } };
	});
	if (typeof done === "string") return refusedResult(`REFUSED — ${done}`);
	return done;
}

/**
 * Two ledger task strings name the same task: equal, or one is the id
 * prefix of the other (`3` for `3. Add the param`, `F1` for `F1: Verify`).
 */
function sameTask(a: string, b: string): boolean {
	if (a === b) return true;
	const [short, long] = a.length <= b.length ? ([a, b] as const) : ([b, a] as const);
	return long.startsWith(short) && /^[^a-z0-9]/i.test(long.slice(short.length));
}

/**
 * Task rows the ledger names without the done pair closing them, first-named
 * first. Every row carrying a task is a task source, task-done rows included.
 * Done means the evidence closes the work — a task-done row, or a blocked row
 * recording the abandonment — AND a completed todo item carries the
 * structure; either half alone is an open task. With no todo list at all the
 * ledger's own closure is the only record, so a program that never built its
 * list still cannot complete past a task its evidence rows do not close.
 */
function unclosedSessionTasks(
	rows: LedgerEntry[],
	todos: { content: string; status: string }[],
): string[] {
	const evidenceTasks = rows.flatMap((row) =>
		(row.event === "task-done" || row.event === "blocked") && row.task ? [row.task] : [],
	);
	const settled = todos.filter((t) => t.status === "completed").map((t) => t.content);
	const structureCloses =
		todos.length === 0
			? () => true
			: (task: string) => settled.some((content) => sameTask(content, task));
	const open = new Set<string>();
	for (const row of rows) {
		const task = row.task;
		if (!task) continue;
		if (!evidenceTasks.some((done) => sameTask(done, task)) || !structureCloses(task))
			open.add(task);
	}
	return [...open];
}

/**
 * Gate for work_complete on a session binding: null when the session todo
 * list is closed, the ledger's task rows are done, and a lens-review OKAY
 * verdict is attributed to this run, otherwise the blocking message naming
 * what remains.
 */
export function sessionCompletionBlocker(sessionId: string, slug: string): string | null {
	// The todo entry's readTodos is this same read, one directory over; an
	// entry may not import another entry's directory, so the shared module
	// is the import.
	const todos = readTodoState(sessionId).todos;
	// Whole history, not the tail window: a task row older than the window
	// still blocks a program that never closed it.
	const rows = readLedgerFull(slug);
	const missing: string[] = [];
	const open = todos.filter((t) => t.status !== "completed");
	if (open.length > 0) {
		const shown = open.slice(0, 10).map((t) => `- ${t.content.slice(0, 120)}`);
		const more = open.length - shown.length;
		missing.push(
			`the session todo list still has ${open.length} open item(s):\n${shown.join("\n")}${more > 0 ? `\n- …and ${more} more` : ""}`,
		);
	}
	const unclosed = unclosedSessionTasks(rows, todos);
	if (unclosed.length > 0) {
		missing.push(
			todos.length === 0
				? `the session todo list is empty and the ledger holds ${unclosed.length} task row(s) no task-done row closes:\n${unclosed.map((task) => `- ${task.slice(0, 120)}`).join("\n")}\nrebuild them as open items, or journal how each closed`
				: `the ledger holds ${unclosed.length} task row(s) that are not done — done means the evidence closes the work (a task-done row, or a blocked row recording the abandonment) AND a completed todo item matches it:\n${unclosed.map((task) => `- ${task.slice(0, 120)}`).join("\n")}\nrebuild them as open items, or journal how each closed`,
		);
	}
	const lastStart = rows.map((row) => row.event === "start").lastIndexOf(true);
	const okay = rows
		.slice(lastStart + 1)
		.some((row) => row.event === "verified" && row.verdict === "OKAY" && row.verifiedBy);
	if (!okay) {
		missing.push(
			"the ledger holds no verified row with verdict OKAY attributed to this run (verifiedBy present, appended after the latest start row) — the lens-review final verification journals one",
		);
	}
	return missing.length === 0 ? null : missing.join("\n");
}

/** The completion summary's retro nudge: blocked rows or repeated rejections give a retro material. */
function retroHint(ledgerRows: LedgerEntry[]): string {
	return ledgerRows.some((row) => row.event === "blocked") ||
		ledgerRows.filter((row) => row.event === "verified" && row.verdict === "REJECT").length >= 2
		? "\nThis ledger holds blocked rows or repeated rejections; a retro has material — consider running the retro skill."
		: "";
}

/**
 * Session binding completion: the gate is sessionCompletionBlocker (the
 * todo list and the ledger are the whole record), then the state completes
 * and the complete ledger row lands, as a file binding's does.
 */
function completeSessionBinding(active: WorkState, summary: string): AgentToolResult<unknown> {
	const now = Date.now();
	const state: WorkState = { ...active, status: "complete", lastActiveAt: now, completedAt: now };
	const ledgerRows = readLedger(state.slug, Number.POSITIVE_INFINITY);
	writeWorkState(state);
	appendLedgerEntry(state.slug, {
		ts: new Date().toISOString(),
		sessionId: currentSessionId() ?? "unknown",
		event: "complete",
		text: summary.slice(0, 500),
	});
	const body = [
		"WORK COMPLETE",
		`WORK: ${state.slug} (session work)`,
		`ELAPSED: ${formatElapsed(now - state.startedAt)}`,
		`LEDGER ROWS: ${ledgerRows.length}`,
	].join("\n");
	return {
		content: [{ type: "text", text: `${body}${retroHint(ledgerRows)}` }],
		details: { complete: true },
	};
}

export function registerWork(pi: ExtensionAPI): void {
	// Bind the session-entry mirror (see appendLedgerEntry); guarded because
	// test fakes and older engines may not expose appendEntry.
	mirrorSessionEntry = typeof pi.appendEntry === "function" ? pi.appendEntry.bind(pi) : null;
	const requireActive = (): { state: WorkState } | { error: string } => {
		const sessionId = currentSessionId();
		const state = activeWorkFor(sessionId);
		if (!state) {
			return {
				error:
					"no active work bound to this session — pass the work slug (delegated builders) or call work_start (lead) first",
			};
		}
		return { state: refreshLastActive(state) };
	};

	// Delegated child sessions get exactly one surface: work_note with an
	// explicit slug. Binding, resuming, and completing stay with the parent.
	const isChild = isEngineChild();

	if (!isChild) {
		pi.registerTool(
			defineTool({
				name: "work_start",
				label: "Work Start",
				description:
					'Bind a torus spec file (spec), a tracker task issue (issue), or this session\'s own work (session) as active work — exactly one of the three. Spec binding: approval gate refuses unless the spec carries a column-zero "Approval: <user/date>" line (or the recorded escape "Approval: skipped (--yes)"); assumeApproved binds without one and is journaled. Issue binding: claims the open task issue through the tracker backend (refuses when the tracker is off, the number is unknown, or the issue is closed) and snapshots its body and the plan\'s other open task issues as the frontier — the claim is the approval. Session binding: opens a dated work ledger for this session\'s own authorized multi-batch program — the in-session directive is the approval, the session todo list is the task structure, and the ledger is the evidence. All bindings inject a work block into every turn until work_complete. Rebinding an existing work resumes it (elapsed time spans runs). Parent sessions only — delegated children never rebind work.',
				parameters: Type.Object({
					spec: Type.Optional(
						Type.String({
							description:
								"Spec reference: absolute path, or the file stem (full or unique prefix) under $TORUS_STATE_DIR/plans",
						}),
					),
					issue: Type.Optional(
						Type.Number({
							description: "Tracker task issue number to bind as active work",
						}),
					),
					session: Type.Optional(
						Type.String({
							description:
								"Session binding: a short name for this session's own work (no spec file, no task issue). The work slug is today's date plus the name",
						}),
					),
					objective: Type.Optional(
						Type.String({
							description:
								"Session binding only: one line stating what the work must achieve, carried into the work block",
						}),
					),
					assumeApproved: Type.Optional(
						Type.Boolean({
							description:
								'Bind without an approval marker because the user explicitly directed skipping review; recorded as approval: "assumed" in the start ledger row',
						}),
					),
				}),
				async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
					const sessionId = currentSessionId();
					if (!sessionId) {
						return {
							content: [{ type: "text", text: "work: no session id available" }],
							details: {},
							isError: true,
						};
					}
					const spec = params.spec;
					const issue = params.issue;
					const session = params.session;
					const given = [
						...(spec === undefined ? [] : ["spec"]),
						...(issue === undefined ? [] : ["issue"]),
						...(session === undefined ? [] : ["session"]),
					];
					if (given.length !== 1) {
						return refusedResult(
							`REFUSED — pass exactly one of spec, issue, or session work: got ${
								given.length === 0 ? "none" : listed(given)
							}`,
						);
					}
					if (issue !== undefined) {
						return await startIssueBinding(sessionId, issue);
					}
					if (session !== undefined) {
						return startSessionBinding(sessionId, session, params.objective);
					}
					return await startSpecBinding(sessionId, spec ?? "", params.assumeApproved ?? false);
				},
			}),
		);
	}

	pi.registerTool(
		defineTool({
			name: "work_note",
			label: "Work Note",
			description:
				"Append a typed evidence row to a work ledger ($TORUS_STATE_DIR/work/<slug>.ledger.jsonl). Without slug: the session's active work. With slug: that work — how delegated builders journal gotchas and decisions (the ledger is the spec's shared notepad; rows carry the writer's session id). Events: task-done (verification + evidence), verified (verifiedBy: lead|reviewer; declined lists each declined finding with the fix that retired it; lens verdict rows may also carry lens, verdict, round), blocked (blocker), wave-gate (command + exit code), note (anything durable), converge (cross-wave synthesis). Returns the tail for confirmation.",
			parameters: Type.Object({
				event: Type.Union(
					[
						Type.Literal("task-done"),
						Type.Literal("verified"),
						Type.Literal("blocked"),
						Type.Literal("wave-gate"),
						Type.Literal("note"),
						Type.Literal("converge"),
					],
					{ description: "Ledger row type" },
				),
				text: Type.String({ description: "One-line summary of what happened" }),
				wave: Type.Optional(Type.String({ description: "Wave id/name" })),
				task: Type.Optional(Type.String({ description: "Task id/title" })),
				verification: Type.Optional(
					Type.String({ description: "Command run + exit code or assertion result" }),
				),
				evidence: Type.Optional(Type.String({ description: "Artifact path" })),
				verifiedBy: Type.Optional(
					Type.String({ description: "lead or reviewer (the verifying context)" }),
				),
				lens: Type.Optional(
					Type.String({ description: "Which lens produced the verdict (verified rows only)" }),
				),
				verdict: Type.Optional(Type.String({ description: "OKAY or REJECT (verified rows only)" })),
				round: Type.Optional(
					Type.Integer({ description: "Review round number (verified rows only)" }),
				),
				declined: Type.Optional(
					Type.String({
						description:
							"Each declined finding with the fix that retired it — free text, semicolon-separated when several (verified and task-done rows)",
					}),
				),
				slug: Type.Optional(
					Type.String({
						description:
							"Explicit work slug — append to that work's ledger from any session (the lead passes it in the dispatch text)",
					}),
				),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
				let verdict: "OKAY" | "REJECT" | undefined;
				if (params.verdict !== undefined) {
					if (params.verdict !== "OKAY" && params.verdict !== "REJECT") {
						return {
							content: [
								{ type: "text", text: `invalid verdict: ${params.verdict} (OKAY or REJECT)` },
							],
							details: {},
							isError: true,
						};
					}
					verdict = params.verdict;
				}
				if (
					params.lens !== undefined &&
					(params.lens.length === 0 || params.lens.includes("\n") || params.lens.includes("\r"))
				) {
					return {
						content: [
							{ type: "text", text: "invalid lens: must be a non-empty single-line string" },
						],
						details: {},
						isError: true,
					};
				}
				if (params.round !== undefined && (!Number.isInteger(params.round) || params.round < 1)) {
					return {
						content: [{ type: "text", text: "invalid round: must be a positive integer" }],
						details: {},
						isError: true,
					};
				}
				if (
					(params.lens !== undefined ||
						params.verdict !== undefined ||
						params.round !== undefined) &&
					params.event !== "verified"
				) {
					return {
						content: [
							{
								type: "text",
								text: `REFUSED — lens, verdict, and round may only ride the verified event (got ${params.event})`,
							},
						],
						details: {},
						isError: true,
					};
				}
				if (
					params.declined !== undefined &&
					params.event !== "verified" &&
					params.event !== "task-done"
				) {
					return {
						content: [
							{
								type: "text",
								text: `REFUSED — declined may only ride the verified and task-done events (got ${params.event})`,
							},
						],
						details: {},
						isError: true,
					};
				}
				const sessionId = currentSessionId() ?? "unknown";
				let slug: string;
				let touch: WorkState | null = null;
				if (params.slug !== undefined) {
					const resolved = resolveLedgerSlug(params.slug);
					if ("error" in resolved) {
						return {
							content: [{ type: "text", text: resolved.error }],
							details: {},
							isError: true,
						};
					}
					const error = ledgerAppendError(resolved.slug);
					if (error) {
						return { content: [{ type: "text", text: error }], details: {}, isError: true };
					}
					slug = resolved.slug;
				} else {
					const active = requireActive();
					if ("error" in active) {
						return {
							content: [{ type: "text", text: active.error }],
							details: {},
							isError: true,
						};
					}
					slug = active.state.slug;
					touch = active.state;
				}
				const entry: LedgerEntry = {
					ts: new Date().toISOString(),
					sessionId,
					event: params.event,
					text: params.text,
					...(params.wave !== undefined && { wave: params.wave }),
					...(params.task !== undefined && { task: params.task }),
					...(params.verification !== undefined && { verification: params.verification }),
					...(params.evidence !== undefined && { evidence: params.evidence }),
					...(params.verifiedBy !== undefined && { verifiedBy: params.verifiedBy }),
					...(params.lens !== undefined && { lens: params.lens }),
					...(verdict !== undefined && { verdict }),
					...(params.round !== undefined && { round: params.round }),
					...(params.declined !== undefined && { declined: params.declined }),
				};
				appendLedgerEntry(slug, entry);
				if (touch) writeWorkState(touch);
				const tail = readLedger(slug, 3)
					.map((e) => `[${e.event}] ${e.text.slice(0, 120)}`)
					.join("\n");
				return { content: [{ type: "text", text: `ledger appended:\n${tail}` }], details: {} };
			},
		}),
	);

	if (!isChild) {
		pi.registerTool(
			defineTool({
				name: "work_complete",
				label: "Work Complete",
				description:
					"Parent sessions only. Mark the session's active work complete. A spec-file binding is gated machine-side: refuses while ANY column-zero checkbox in the spec is open (`- [ ]`; `- [x]` and `- [~]` both close a task, `~` with a recorded gap) or the spec is missing, listing what remains. An issue binding runs the tracker live: refuses when the bound task issue is already closed, otherwise appends the complete ledger row and closes the issue with the session's ledger file as evidence. A session binding is gated on the record it keeps: refuses while the session todo list holds an open item (a session with no todo state counts as closed only when the ledger holds no task row a task-done row fails to close) or the ledger holds no `verified` row with verdict `OKAY`, naming what is missing. On success records elapsed time, appends the complete ledger row, lists gap-closed tasks, and stops the per-turn work block.",
				parameters: Type.Object({
					summary: Type.String({
						description:
							"Evidence of completion: waves shipped, verification summary, residual risks",
					}),
				}),
				async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
					const active = requireActive();
					if ("error" in active) {
						return {
							content: [{ type: "text", text: active.error }],
							details: {},
							isError: true,
						};
					}
					const issue = active.state.issue;
					if (issue) {
						return await completeIssueBinding(active.state, issue, params.summary);
					}
					if (active.state.specPath === null) {
						const blocker = sessionCompletionBlocker(active.state.sessionId, active.state.slug);
						if (blocker) {
							return refusedResult(`REFUSED — ${blocker}`);
						}
						return completeSessionBinding(active.state, params.summary);
					}
					const specPath = active.state.specPath ?? "";
					let markdown: string;
					try {
						markdown = readFileSync(specPath, "utf-8");
					} catch {
						return {
							content: [
								{
									type: "text",
									text: `spec MISSING at ${displayPath(specPath)} — resolve the spec before completing`,
								},
							],
							details: {},
							isError: true,
						};
					}
					const blocker = completionBlocker(markdown);
					if (blocker) {
						return {
							content: [{ type: "text", text: `REFUSED — ${blocker}` }],
							details: {},
							isError: true,
						};
					}
					const now = Date.now();
					const state: WorkState = {
						...active.state,
						status: "complete",
						lastActiveAt: now,
						completedAt: now,
					};
					writeWorkState(state);
					const { tasks } = parseSpecTasks(markdown);
					const ledgerRows = readLedger(state.slug, Number.POSITIVE_INFINITY);
					appendLedgerEntry(state.slug, {
						ts: new Date().toISOString(),
						sessionId: currentSessionId() ?? "unknown",
						event: "complete",
						text: params.summary.slice(0, 500),
					});
					// gap-closed rows satisfy the gate; the report names them so a completion never silently swallows skipped work
					const gapRows = tasks.filter((t) => t.blocked);
					const body = [
						"WORK COMPLETE",
						`PLAN: ${state.specPath}`,
						`TASKS: ${tasks.length}/${tasks.length}`,
						`ELAPSED: ${formatElapsed(now - state.startedAt)}`,
						`LEDGER ROWS: ${ledgerRows.length}`,
						...(gapRows.length > 0
							? ["GAPS:", ...gapRows.map((t) => `- L${t.line}: ${t.title.slice(0, 80)}`)]
							: []),
					];
					return {
						content: [{ type: "text", text: `${body.join("\n")}${retroHint(ledgerRows)}` }],
						details: { complete: true },
					};
				},
			}),
		);
	}

	pi.on("context", (event) => {
		const sessionId = currentSessionId();
		const block = sessionWorkContextBlock(sessionId) ?? workContextBlock(sessionId);
		if (!block) return undefined;
		event.messages.push({
			role: "user",
			content: [{ type: "text", text: block }],
			timestamp: Date.now(),
		});
		return { messages: event.messages };
	});
}

export default function workExtension(pi: ExtensionAPI): void {
	if (!gateExtension("work", PLATFORM_SUPPORT)) return;
	registerWork(pi);
}
