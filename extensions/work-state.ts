/**
 * torus — work state read/write shared by the entries that surface work.
 *
 * Work state files, the ledger reader, the plan-task parser and frontier, and
 * the model-facing renderers live here so the compact, handoff, and
 * session-title entries never import the work entry (work/index.ts imports
 * this module back for its tools and ledger append path).
 */

import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import path from "node:path";
import { torusContextBlock } from "./context-block.ts";
import { displayPath, projectStateDir, readJson, torusHome, writeJson } from "./fsutil.ts";
import { parseSpec, taskBlockers } from "./specgrammar.ts";

/** Work states and ledgers live under the per-project state dir. */
export function workDir(): string {
	return path.join(projectStateDir(), "work");
}
/**
 * Other projects' work dirs under the state root — explicit-slug addressing is
 * location-transparent, so a slug handed out in a dispatch stays addressable
 * from any project cwd (e.g. a delegated builder in a worktree journaling to
 * work bound in the dispatching project).
 */
function siblingWorkDirs(): string[] {
	const current = workDir();
	const dirs: string[] = [];
	const stateRoot = path.join(torusHome(), "state");
	try {
		for (const entry of readdirSync(stateRoot).sort()) {
			const dir = path.join(stateRoot, entry, "work");
			if (dir !== current && existsSync(dir)) dirs.push(dir);
		}
	} catch {}
	return dirs;
}

function siblingFile(slug: string, kind: "state" | "ledger"): string | null {
	for (const dir of siblingWorkDirs()) {
		const file = path.join(dir, kind === "state" ? `${slug}.json` : `${slug}.ledger.jsonl`);
		if (existsSync(file)) return file;
	}
	return null;
}

export function safeReaddir(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

export type WorkStatus = "active" | "paused" | "complete";

/** One other open task issue of the bound plan, as the bind-time snapshot held it. */
export interface WorkIssueFrontierEntry {
	/** The tracker's ref for the task issue. */
	ref: number;
	/** The plan task's id (`1`, `F2`), as written in the `Task:` header. */
	task: string;
	title: string;
	/** True when the snapshot saw open blockers on the issue. */
	blocked: boolean;
}

/**
 * The tracker task issue a work binding was started from, snapshotted at bind
 * time: the issue body is the contract, and the frontier lists every other
 * open task issue of the same plan stem. Readers branch on which field is
 * present — `issue` for an issue binding, `specPath` for a file binding.
 */
export interface WorkIssue {
	/** The tracker's ref for the bound task issue. */
	ref: number;
	/** The plan stem the task issue belongs to; the work slug keys off it. */
	stem: string;
	/** The plan task's id (`1`, `F2`), as written in the `Task:` header. */
	task: string;
	title: string;
	/** The issue body as the tracker held it at bind time. */
	body: string;
	/** Every other open task issue of the same plan stem, tracker order. */
	frontier: WorkIssueFrontierEntry[];
}

export interface WorkState {
	slug: string;
	/**
	 * File binding: the bound spec file. Absent on an issue binding, which carries
	 * `issue` instead; an explicit null on a session binding.
	 */
	specPath?: string | null;
	/** Issue binding: the bound tracker task issue. Absent on a file binding. */
	issue?: WorkIssue;
	sessionId: string;
	status: WorkStatus;
	createdAt: number;
	startedAt: number;
	lastActiveAt: number;
	completedAt: number | null;
}

export type WorkEvent =
	"start" | "task-done" | "verified" | "blocked" | "wave-gate" | "note" | "converge" | "complete";

export interface LedgerEntry {
	ts: string;
	sessionId: string;
	event: WorkEvent;
	text: string;
	wave?: string;
	task?: string;
	verification?: string;
	evidence?: string;
	verifiedBy?: string;
	/** How the plan was approved at binding: the marker text, or "assumed" (assumeApproved). */
	approval?: string;
	/**
	 * Lens-review typing (verified rows only): the lens that produced the
	 * verdict, the verdict itself, and the review round.
	 */
	lens?: string;
	verdict?: "OKAY" | "REJECT";
	round?: number;
	/** Declined follow-ups (verified and task-done rows): each declined finding with the fix that retired it, semicolon-separated when several. */
	declined?: string;
}

export interface ParsedTask {
	/** 1-based line number of the checkbox row. */
	line: number;
	/** The row's `N.` or `F<n>.` prefix without the dot; "" when the row has none. */
	id: string;
	checked: boolean;
	/** Closed with a recorded gap (`- [~]`): counts as done for the gate, never picked as next. */
	blocked: boolean;
	/** The owning `### Wave N` heading's N; null in the final verification wave and outside every wave heading. */
	wave: number | null;
	/** The task ids the row's `Blocked by:` line names; a row without the line names nothing. */
	blockers: string[];
	title: string;
}

/**
 * Parse a plan's machine-readable task rows: done/total progress + next task.
 * A thin view over the grammar parser (parseSpec): the same column-zero
 * rows, with the title kept as the row's text after the marker (`N. <title>`).
 */
export function parseSpecTasks(markdown: string): { tasks: ParsedTask[]; done: number } {
	const tasks: ParsedTask[] = parseSpec(markdown).tasks.map((task) => ({
		line: task.line,
		id: task.id,
		checked: task.state === "done",
		// `~` closes a task with a recorded gap: it satisfies the gate and the
		// progress totals, but it is never the next task.
		blocked: task.state === "gap",
		wave: task.wave,
		blockers: taskBlockers(task),
		title: task.id === "" ? task.title : `${task.id}. ${task.title}`,
	}));
	return { tasks, done: tasks.filter((t) => t.checked || t.blocked).length };
}

/** Open: neither checked nor closed with a gap. Only an open task can be worked or block. */
function isOpen(t: ParsedTask): boolean {
	return !t.checked && !t.blocked;
}

/** Waves rank by number; the final verification wave and rows outside every wave heading rank behind them all. */
function waveRank(t: ParsedTask): number {
	return t.wave ?? Number.POSITIVE_INFINITY;
}

/**
 * The plan's frontier: the open tasks that can run now, in file order. A task
 * is on it when it is open, sits in the earliest wave that still has an open
 * task, and every id on its `Blocked by:` line names a closed task. Ids match
 * as exact strings and a repeated id resolves to its first row, as the lint
 * resolves them; an id naming no task never blocks.
 */
export function frontierTasks(tasks: ParsedTask[]): ParsedTask[] {
	const open = tasks.filter(isOpen);
	if (open.length === 0) return [];
	const earliest = Math.min(...open.map(waveRank));
	const closedById = new Map<string, boolean>();
	for (const t of tasks) {
		if (t.id !== "" && !closedById.has(t.id)) closedById.set(t.id, !isOpen(t));
	}
	// A closed blocker (true) or an unknown id (undefined) never holds a task back; an open one (false) does.
	return open.filter(
		(t) => waveRank(t) === earliest && t.blockers.every((id) => closedById.get(id) !== false),
	);
}

/** `Frontier:` lines name at most nine tasks; a tenth line counts the rest. */
export const FRONTIER_TASK_LINES = 9;

/**
 * `Next:` naming the first frontier task, then a `Frontier:` line per further
 * task of a numbered wave, titles sliced to `titleWidth` (`Infinity` leaves
 * them whole). Rows of the final verification wave get the one `Next:` line
 * at most: they run in order, never as a choice.
 */
export function frontierLines(frontier: ParsedTask[], titleWidth: number): string[] {
	const [first, ...rest] = frontier;
	if (first === undefined) return [];
	const further = rest.filter((t) => t.wave !== null);
	const shown = further
		.slice(0, FRONTIER_TASK_LINES)
		.map((t) => `Frontier: L${t.line} ${t.title.slice(0, titleWidth)}`);
	const unshown = further.length - shown.length;
	if (unshown > 0) shown.push(`Frontier: …and ${unshown} more`);
	return [`Next: L${first.line} ${first.title.slice(0, titleWidth)}`, ...shown];
}

function stateFile(slug: string): string {
	return path.join(workDir(), `${slug}.json`);
}
export function ledgerFile(slug: string): string {
	return path.join(workDir(), `${slug}.ledger.jsonl`);
}
/** State read: the project dir first, then other projects' dirs. */
export function readWorkState(slug: string): WorkState | null {
	const local = readJson<WorkState | null>(stateFile(slug), null);
	if (local !== null) return local;
	const sibling = siblingFile(slug, "state");
	return sibling === null ? null : readJson<WorkState | null>(sibling, null);
}

/**
 * Session-id → active-work binding cache for the per-model-request context
 * hook. Null results are cached too: most sessions have no active work, and
 * that is the case the hook hits on every turn. Every mutation path funnels
 * through writeWorkState or appendLedgerEntry, and both clear the whole map
 * rather than evicting single keys — the map holds one entry per live session,
 * so a clear is O(live sessions) and no writer can forget to invalidate.
 */
export const activeWorkCache = new Map<string, WorkState | null>();

/** Test-only scan counter; not part of the extension contract. */
const workStats = { listScans: 0 };

export function writeWorkState(state: WorkState): void {
	activeWorkCache.clear();
	writeJson(stateFile(state.slug), state);
}

/** Test-only: cumulative listWorkStates disk scans (cache misses). */
export function _workStats(): { listScans: number } {
	return { ...workStats };
}

/** Ledgers above this size are read as a tail window instead of a whole-file parse. */
const LEDGER_TAIL_BYTES = 64 * 1024;

/**
 * Ranged read of the last LEDGER_TAIL_BYTES bytes. The window can start
 * mid-line, so bytes up to its first newline are discarded; UTF-8 continuation
 * bytes never contain 0x0A, so a split multibyte character can only land inside
 * that discarded fragment.
 */
function readTail(file: string, size: number): string {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(LEDGER_TAIL_BYTES);
		const bytesRead = readSync(fd, buffer, 0, LEDGER_TAIL_BYTES, size - LEDGER_TAIL_BYTES);
		const window = buffer.subarray(0, bytesRead).toString("utf-8");
		const firstNewline = window.indexOf("\n");
		return firstNewline === -1 ? "" : window.slice(firstNewline + 1);
	} finally {
		closeSync(fd);
	}
}

/**
 * Last `n` ledger rows, newest last; corrupt lines are skipped, not fatal.
 * Ledgers over 64KB are read as a tail window, so results are bounded by the
 * rows that fit in the last 64KB.
 */
function ledgerCandidates(slug: string): string[] {
	const candidates = [ledgerFile(slug)];
	const sibling = siblingFile(slug, "ledger");
	if (sibling !== null) candidates.push(sibling);
	return candidates;
}

/** Ledger rows parsed from raw text; corrupt and malformed lines are skipped, not fatal. */
function parseLedgerRows(raw: string): LedgerEntry[] {
	const rows: LedgerEntry[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			// Hand-written rows (a child without the work_note tool emulating it
			// via bash) can be valid JSON that is not a well-formed entry; every
			// reader slices text/event unguarded, so only objects carrying both
			// as strings are accepted.
			if (
				typeof parsed !== "object" ||
				parsed === null ||
				typeof (parsed as LedgerEntry).text !== "string" ||
				typeof (parsed as LedgerEntry).event !== "string"
			) {
				continue;
			}
			rows.push(parsed as LedgerEntry);
		} catch {
			// skip corrupt line
		}
	}
	return rows;
}

export function readLedger(slug: string, n: number): LedgerEntry[] {
	const file = ledgerCandidates(slug).find((candidate) => existsSync(candidate));
	if (file === undefined) return [];
	let raw: string;
	try {
		const size = statSync(file).size;
		// Only the tail matters (every caller slices the newest rows), so a large
		// ledger is read as a bounded window instead of parsing the whole history.
		raw = size > LEDGER_TAIL_BYTES ? readTail(file, size) : readFileSync(file, "utf-8");
	} catch {
		return [];
	}
	return parseLedgerRows(raw).slice(-n);
}

/**
 * Every ledger row, newest last — no tail window. The completion gate reads
 * whole history: a task row older than the readLedger window must still
 * block a program that never closed it.
 */
export function readLedgerFull(slug: string): LedgerEntry[] {
	const file = ledgerCandidates(slug).find((candidate) => existsSync(candidate));
	if (file === undefined) return [];
	try {
		return parseLedgerRows(readFileSync(file, "utf-8"));
	} catch {
		return [];
	}
}

/**
 * All work states on disk, newest lastActiveAt last: the project dir, then
 * other projects' dirs filling slug gaps — the project's own state wins any
 * slug collision.
 */
export function listWorkStates(): WorkState[] {
	workStats.listScans += 1;
	const local = safeReaddir(workDir()).filter((file) => file.endsWith(".json"));
	const siblings = siblingWorkDirs().flatMap((dir) => {
		try {
			return readdirSync(dir).filter((file) => file.endsWith(".json"));
		} catch {
			return [];
		}
	});
	const states: WorkState[] = [];
	const seen = new Set<string>();
	for (const file of [...local, ...siblings]) {
		const slug = file.replace(/\.json$/, "");
		if (seen.has(slug)) continue;
		const state = readWorkState(slug);
		if (state !== null) {
			seen.add(slug);
			states.push(state);
		}
	}
	return states.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
}

/** The work this session should advance: newest active binding, if any. */
export function activeWorkFor(sessionId: string | null): WorkState | null {
	if (!sessionId) return null;
	const cached = activeWorkCache.get(sessionId);
	if (cached !== undefined) return cached;
	const resolved =
		listWorkStates().findLast(
			(state) => state.sessionId === sessionId && state.status === "active",
		) ?? null;
	activeWorkCache.set(sessionId, resolved);
	return resolved;
}

export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * A session binding's state as the renderers read it: `specPath` is an
 * explicit null — a spec binding carries a path, an issue binding omits the
 * field — and the optional objective rides along for the block. The objective
 * is not part of WorkState, so the shape is asserted where the null is read.
 */
export type SessionWorkState = Omit<WorkState, "specPath"> & { specPath: null; objective?: string };

/**
 * The pointer at session work's task-structure surface: the block carries no
 * task list of its own. The single source for both rendering surfaces (the
 * fold block here and the work entry's per-turn block, which imports it);
 * tests/work.test.mjs holds them byte-equal.
 */
export const SESSION_TASK_STRUCTURE =
	"task structure: the session todo list — rebuild open items from this ledger's task rows on rebind";

/**
 * Ledger rows a session binding's block carries. Wider than the other
 * bindings' two: the ledger is session work's only evidence surface.
 */
export const SESSION_LEDGER_TAIL = 5;

/**
 * The per-turn active-work block. The plan and ledger tail are re-read from
 * disk every turn — that is what makes execution survive compaction and
 * session restarts; only the session→work binding is cached (see
 * activeWorkCache), and any mutation clears it. `Next:` and `Frontier:` name
 * the plan's frontier (frontierTasks); when open tasks all wait on open
 * blockers, a `Blocked:` line stands in for them. An issue binding renders
 * the snapshot instead: the issue body is the contract, and the frontier is
 * the bind-time snapshot of the plan's other open task issues. A session
 * binding renders the text the work entry injects per turn: the slug, the
 * objective, the ledger tail, and the pointer at the session todo list.
 */
export function workContextBlock(sessionId: string | null): string {
	const state = activeWorkFor(sessionId);
	if (!state) return "";
	const session = state.specPath === null ? (state as SessionWorkState) : null;
	const tail = readLedger(state.slug, session ? SESSION_LEDGER_TAIL : 2);
	const tailLines =
		tail.length > 0
			? `\nLedger tail:\n${tail.map((e) => `- [${e.event}] ${e.text.slice(0, 120)}`).join("\n")}`
			: "";
	if (session) {
		return torusContextBlock(
			"work",
			`Active session work; the in-session directive is the contract and the ledger is the evidence, resume from them, never from memory
Work: ${session.slug} (session binding, ${session.status})
${session.objective === undefined ? "" : `Objective: ${session.objective}\n`}${SESSION_TASK_STRUCTURE}${tailLines}
Record evidence with work_note; only work_complete (which refuses while the todo list holds an open item or the ledger lacks a verified OKAY row) ends execution.`,
		);
	}
	if (state.issue) {
		const issue = state.issue;
		const shown = issue.frontier
			.slice(0, FRONTIER_TASK_LINES)
			.map((t) => `Frontier: ${t.task}. ${t.title} (${t.blocked ? "blocked" : "open"})`);
		const unshown = issue.frontier.length - shown.length;
		if (unshown > 0) shown.push(`Frontier: …and ${unshown} more`);
		const lines = [`Next: ${issue.task}. ${issue.title}`, ...shown];
		return torusContextBlock(
			"work",
			`Active task-issue execution; the issue body is the contract, resume from it and the ledger, never from memory
Task issue: #${issue.ref} — ${issue.title}
${lines.join("\n")}${tailLines}
Record evidence with work_note; only work_complete (which refuses while any task is open) ends execution.`,
		);
	}
	const specPath = state.specPath ?? "";
	let markdown = "";
	try {
		markdown = readFileSync(specPath, "utf-8");
	} catch {
		return torusContextBlock(
			"work",
			`Active plan execution.
Plan MISSING at ${displayPath(specPath)} — surface this to the user before doing anything else.`,
		);
	}
	const { tasks, done } = parseSpecTasks(markdown);
	const gaps = tasks.filter((t) => t.blocked).length;
	const frontier = frontierTasks(tasks);
	const open = tasks.filter(isOpen).length;
	const elapsed = formatElapsed(Date.now() - state.startedAt);
	const progress =
		gaps > 0
			? `${done}/${tasks.length} tasks checked (${gaps} closed with gaps, ${elapsed})`
			: `${done}/${tasks.length} tasks checked (${elapsed})`;
	const pick =
		frontier.length > 0
			? frontierLines(frontier, 100)
			: [
					open > 0
						? `Blocked: ${open} open task(s) wait on open blockers; check the plan's Blocked by lines`
						: "All tasks checked — run the spec's final verification wave, then work_complete",
				];
	return torusContextBlock(
		"work",
		`Active spec execution; the spec file is the contract, resume from it and the ledger, never from memory
Spec: ${displayPath(specPath)} — ${progress}
${pick.join("\n")}${tailLines}
Record evidence with work_note; only work_complete (which refuses while any task is open) ends execution.`,
	);
}

/**
 * One-line spec-execution status for session titling: spec subject and task
 * progress, data only. A missing plan file yields an empty line — titling
 * must never inherit the context block's plan-missing alarm. A session
 * binding is named by its slug alone: it parses no checkboxes.
 */
export function workTitleLine(sessionId: string | null): string {
	if (!sessionId) return "";
	const state = activeWorkFor(sessionId);
	if (!state) return "";
	// Session binding: the slug is the whole line — there is no progress to count.
	if (state.specPath === null) return `session work ${state.slug}`;
	// Issue binding: data-only title from the bind-time snapshot — the frontier
	// carries no done count, so the bound task reads as open.
	if (state.issue) {
		const subject = state.issue.stem.replace(/^\d{4}-\d{2}-\d{2}-/, "");
		return `spec ${subject}: task ${state.issue.task} open`;
	}
	const specPath = state.specPath ?? "";
	let markdown = "";
	try {
		markdown = readFileSync(specPath, "utf-8");
	} catch {
		return "";
	}
	const { tasks, done } = parseSpecTasks(markdown);
	const subject = state.slug.replace(/^\d{4}-\d{2}-\d{2}-/, "");
	return `spec ${subject}: ${done}/${tasks.length} tasks done`;
}
