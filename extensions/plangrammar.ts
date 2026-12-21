/**
 * torus — plan grammar: the one parser for the plan file grammar.
 *
 * The plan skill (skills/torus-plan/SKILL.md) defines the grammar: wave
 * headings, one column-zero checkbox task row per task with indented detail
 * lines beneath it, a final verification wave of F-tasks, and a Stopping
 * condition section. `parsePlan` reads a plan's markdown into that shape
 * (title, sections, waves, and tasks with their detail lines); the `work`
 * tools project the same rows (extensions/work/index.ts parsePlanTasks) for
 * progress and the completion gate, and `lintPlan` is the machine check over
 * the same parse: line-addressed violations a CLI or test can assert on.
 *
 * Pure module: no imports, no environment reads. F-task rows are exempt
 * from the Acceptance-detail check — the grammar gives them their own
 * detail lines (review delegation, QA capture, ideal-state fidelity), so
 * the Acceptance requirement scopes to wave tasks.
 *
 * A task row's `Blocked by: <id>, <id>` detail line names the task rows it
 * waits on (`taskBlockers` reads the ids); the lowercase `blocked by:` of a
 * gap row is its recorded reason, a different key. Two lint checks ride on
 * the ids of every task row, F-task rows included: a repeated id is a
 * violation at each later row carrying it, and a Blocked by line must name
 * rows that exist and sit before its own.
 */

export interface PlanLintViolation {
	/** 1-based line number of the offending row; 0 for file-level absence. */
	line: number;
	message: string;
}

/** ` ` is open, `x`/`X` is done, `~` is closed with a recorded gap. */
export type PlanTaskState = "open" | "done" | "gap";

export interface PlanTask {
	/** The row's `N.` or `F<n>.` prefix without the dot; "" when the row has none. */
	id: string;
	/** 1-based line number of the checkbox row. */
	line: number;
	/** The owning `### Wave N` heading's N; null in the final verification wave and outside every wave heading. */
	wave: number | null;
	/** The row text after the marker, without the id prefix. */
	title: string;
	state: PlanTaskState;
	/** The `Key: value` lines of the task's indented block, keyed exactly as written (the gap reason is the lowercase `blocked by:` key). */
	detail: Record<string, string>;
}

export interface PlanWave {
	id: number;
	tasks: PlanTask[];
}

export interface ParsedPlan {
	/** The first H1 with the `Plan — ` prefix removed; "" when there is no H1. */
	title: string;
	/** Each `## ` heading's text (trimmed) to its body (trimmed). */
	sections: Map<string, string>;
	/** The numbered waves in file order, each with its rows in file order. */
	waves: PlanWave[];
	/** 1-based line of `### Final verification wave`; null when absent. */
	finalWaveLine: number | null;
	/** Rows inside the final verification wave, in file order (wave: null). */
	finalTasks: PlanTask[];
	/** Every column-zero task row in file order, whatever heading it sits under. */
	tasks: PlanTask[];
}

/** Column-zero checkbox rows only — indented rows are detail, not tasks. */
const TASK_RE = /^- \[( |x|X|~)\] (.*)$/;

/** Task titles in the final verification wave are `F<n>. <title>`. */
const F_TASK_RE = /^F\d+\./;

/** The `N.` or `F<n>.` prefix opening a task row's text. */
const TASK_ID_RE = /^(F\d+|\d+)\.\s*(.*)$/;

/** `### Wave N — <outcome>`; the em dash is grammar. */
const NUMBERED_WAVE_HEADING_RE = /^### Wave (\d+) — /;
const FINAL_WAVE_HEADING_RE = /^### Final verification wave$/;
const H3_HEADING_RE = /^### /;
const H2_HEADING_RE = /^## /;
const H1_HEADING_RE = /^# /;

/** `## Stopping condition`: the section key, so trailing whitespace on the heading never matters. */
const STOPPING_CONDITION_SECTION = "Stopping condition";

/** The detail key of a task row's `Blocked by: 1, 3` line, naming the task rows it waits on; the lowercase `blocked by` is a gap row's reason, another key. */
const BLOCKED_BY_KEY = "Blocked by";

/** Indented `Key: value` detail line of a task's block. */
const DETAIL_RE = /^\s+([^:]+):\s*(.*)$/;

const STATE_BY_MARKER: Record<string, PlanTaskState> = {
	" ": "open",
	x: "done",
	X: "done",
	"~": "gap",
};

/**
 * Parse a plan's markdown into the grammar's shape: the title, the `##`
 * sections, the numbered waves with their task rows, the final verification
 * wave, and every task's indented `Key: value` detail lines. Lines are
 * 1-indexed; a leading BOM and CRLF/CR line endings are normalized first.
 *
 * A task row is a column-zero checkbox row with non-empty text; an indented
 * checkbox row is never a task. `wave` is the owning `### Wave N — <outcome>`
 * heading's N; inside `### Final verification wave` (and outside every wave
 * heading) it is null. Any other `###` heading ends the current wave or
 * final-wave context; a `##` heading does not, matching the lint's rule.
 */
export function parsePlan(markdown: string): ParsedPlan {
	const lines = normalizeLines(markdown);
	const waves: PlanWave[] = [];
	const finalTasks: PlanTask[] = [];
	const tasks: PlanTask[] = [];
	let finalWaveLine: number | null = null;
	let wave: PlanWave | null = null;
	let inFinalWave = false;

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		if (FINAL_WAVE_HEADING_RE.test(line)) {
			finalWaveLine = i + 1;
			inFinalWave = true;
			wave = null;
			continue;
		}
		if (H3_HEADING_RE.test(line)) {
			inFinalWave = false;
			wave = null;
			const numbered = NUMBERED_WAVE_HEADING_RE.exec(line);
			if (numbered) {
				wave = { id: Number(numbered[1]), tasks: [] };
				waves.push(wave);
			}
			continue;
		}
		if (H2_HEADING_RE.test(line)) continue;
		const row = TASK_RE.exec(line);
		if (!row) continue;
		const text = (row[2] ?? "").trim();
		if (text.length === 0) continue;
		const task = parseTask(lines, i, row[1] ?? " ", text, inFinalWave ? null : wave);
		tasks.push(task);
		if (inFinalWave) finalTasks.push(task);
		else if (wave !== null) wave.tasks.push(task);
	}

	return {
		title: parseTitle(lines),
		sections: parseSections(lines),
		waves,
		finalWaveLine,
		finalTasks,
		tasks,
	};
}

/**
 * Lint a plan's markdown against the plan grammar: wave headings, task
 * rows with Acceptance: detail lines, a final verification wave with
 * F-task rows, a Stopping condition section, task ids carried by one row
 * each, and `Blocked by` lines naming rows that exist and sit before their
 * own. Violations are 1-indexed by source line (0 for file-level absence),
 * sorted by line, deduplicated.
 */
export function lintPlan(markdown: string): PlanLintViolation[] {
	const violations: PlanLintViolation[] = [];
	const add = (line: number, message: string) => violations.push({ line, message });
	const plan = parsePlan(markdown);

	if (plan.waves.length === 0 && plan.finalWaveLine === null) add(0, "no wave heading");
	if (plan.tasks.length === 0) add(0, "no column-zero task row");

	for (const task of plan.tasks) {
		if (isFTask(task)) continue;
		if (task.detail["Acceptance"] === undefined) {
			add(task.line, "task row has no Acceptance: detail line");
		}
	}

	// Ids are matched as exact strings, and a Blocked by id resolves to the
	// first row carrying it; the later rows carrying it are the repeats
	// reported here. Every task row is checked, F rows included.
	const firstLineById = new Map<string, number>();
	for (const task of plan.tasks) {
		if (task.id === "") continue;
		if (firstLineById.has(task.id)) add(task.line, `task id appears more than once: ${task.id}`);
		else firstLineById.set(task.id, task.line);
	}

	for (const task of plan.tasks) {
		const blockers = taskBlockers(task);
		// The lowercase key is a gap row's recorded reason; on any other row it
		// silently drops the order the author meant to add.
		if (task.detail["blocked by"] !== undefined && task.state !== "gap") {
			add(
				task.line,
				"blocked by is the reason of a row closed with a gap; a task's order uses Blocked by",
			);
		}
		if (task.detail[BLOCKED_BY_KEY] !== undefined && blockers.length === 0) {
			add(task.line, "Blocked by is empty");
		}
		for (const id of blockers) {
			const line = firstLineById.get(id);
			if (line === undefined) add(task.line, `Blocked by names no task row: ${id}`);
			else if (line >= task.line) {
				add(task.line, `Blocked by names a task row at or after its own: ${id}`);
			}
		}
	}

	if (plan.finalWaveLine === null) {
		add(0, "no final verification wave section");
	} else if (!plan.finalTasks.some(isFTask)) {
		add(plan.finalWaveLine, "final verification wave has no F-task row");
	}

	if (!plan.sections.has(STOPPING_CONDITION_SECTION)) add(0, "no Stopping condition section");

	return dedupeByLine(violations).sort((a, b) => a.line - b.line);
}

function normalizeLines(markdown: string): string[] {
	return markdown
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.split("\n");
}

/** One task row: id and title split off its text, state off its marker, then the detail block beneath it. */
function parseTask(
	lines: string[],
	rowIndex: number,
	marker: string,
	text: string,
	wave: PlanWave | null,
): PlanTask {
	const idMatch = TASK_ID_RE.exec(text);
	const id = idMatch?.[1] ?? "";
	const title = idMatch === null ? text : (idMatch[2] ?? "").trim();
	return {
		id,
		line: rowIndex + 1,
		wave: wave?.id ?? null,
		title,
		state: STATE_BY_MARKER[marker] ?? "open",
		detail: parseDetail(lines, rowIndex),
	};
}

/**
 * The task's detail block: the lines after its row, down to the next
 * column-zero checkbox row, the next `##`/`###` heading, or EOF. Every
 * indented `Key: value` line lands in the map keyed as written (a later
 * duplicate overwrites). A line indented deeper than its key's own line that
 * no key claims (a sub-bullet, a sentence, a fenced block) continues that
 * key's value: the continuation joins the value after a newline, dedented to
 * its shallowest indent, blank lines inside kept and the ones at either end
 * dropped. Between a fence's own lines (``` at the start of a line to the
 * next one) nothing is read as a key, a row, or a heading. Prose at or above
 * the key's indent is skipped, as before, and ends the continuation.
 */
function parseDetail(lines: string[], rowIndex: number): Record<string, string> {
	const detail: Record<string, string> = {};
	const continued = new Map<string, string[]>();
	let key: string | null = null;
	let indent = 0;
	let pendingBlanks = 0;
	let fenced = false;
	for (const line of lines.slice(rowIndex + 1)) {
		if (!fenced && (TASK_RE.test(line) || H2_HEADING_RE.test(line) || H3_HEADING_RE.test(line))) {
			break;
		}
		const width = line.length - line.trimStart().length;
		const match = fenced ? null : DETAIL_RE.exec(line);
		const name = (match?.[1] ?? "").trim();
		if (match !== null && name.length > 0) {
			key = name;
			indent = width;
			pendingBlanks = 0;
			detail[name] = (match[2] ?? "").trim();
			continued.set(name, []);
			continue;
		}
		if (fenced) {
			appendContinuation(continued, key, line, pendingBlanks);
			pendingBlanks = 0;
			if (line.trimStart().startsWith("```")) fenced = false;
			continue;
		}
		if (line.trim() === "") {
			if (key !== null) pendingBlanks += 1;
			continue;
		}
		if (key === null || width <= indent) {
			key = null;
			pendingBlanks = 0;
			continue;
		}
		appendContinuation(continued, key, line, pendingBlanks);
		pendingBlanks = 0;
		if (line.trimStart().startsWith("```")) fenced = true;
	}
	for (const [name, extra] of continued) {
		const block = dedent(extra);
		if (block === "") continue;
		const head = detail[name] ?? "";
		detail[name] = head === "" ? block.replace(/^\n+/, "") : `${head}\n${block}`;
	}
	return detail;
}

/** One continuation line under `key`, after the blank lines that preceded it; a block with no key yet is dropped. */
function appendContinuation(
	continued: Map<string, string[]>,
	key: string | null,
	line: string,
	pendingBlanks: number,
): void {
	if (key === null) return;
	const block = continued.get(key);
	if (block === undefined) return;
	for (let i = 0; i < pendingBlanks; i += 1) block.push("");
	block.push(line);
}

/** The lines with their shallowest indent taken off every line, trailing blank lines dropped, joined with newlines; "" when nothing is left. */
function dedent(lines: string[]): string {
	const widths = lines
		.filter((line) => line.trim() !== "")
		.map((line) => line.length - line.trimStart().length);
	const shallowest = widths.length === 0 ? 0 : Math.min(...widths);
	const stripped = lines.map((line) => (line.trim() === "" ? "" : line.slice(shallowest)));
	while (stripped.at(-1) === "") stripped.pop();
	return stripped.join("\n");
}

/** Each `## ` heading's text (trimmed) to its body up to the next `## ` heading or EOF, trimmed; `###` sub-headings stay in the body. */
function parseSections(lines: string[]): Map<string, string> {
	const sections = new Map<string, string>();
	let heading: string | null = null;
	let start = 0;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		if (!H2_HEADING_RE.test(line)) continue;
		if (heading !== null) sections.set(heading, lines.slice(start, i).join("\n").trim());
		heading = line.replace(/^## /, "").trim();
		start = i + 1;
	}
	if (heading !== null) sections.set(heading, lines.slice(start).join("\n").trim());
	return sections;
}

/** The first `# ` heading's text with the `Plan — ` prefix removed. */
function parseTitle(lines: string[]): string {
	for (const line of lines) {
		if (!H1_HEADING_RE.test(line)) continue;
		return line
			.replace(/^# /, "")
			.replace(/^(?:# )?Plan — /, "")
			.trim();
	}
	return "";
}

/** F-task rows (`F<n>. <title>`) carry their own detail lines, so no Acceptance: line is required of them; the tracker never publishes them. */
export function isFTask(task: PlanTask): boolean {
	return F_TASK_RE.test(task.id === "" ? task.title : `${task.id}. ${task.title}`);
}

/**
 * The ids a task row's `Blocked by: 1, 3` line names, in written order: the
 * value split on commas, each item trimmed, empty items dropped. A row
 * without the line names nothing.
 */
export function taskBlockers(task: PlanTask): string[] {
	return (task.detail[BLOCKED_BY_KEY] ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item !== "");
}

function dedupeByLine(violations: PlanLintViolation[]): PlanLintViolation[] {
	const seen = new Set<string>();
	const unique: PlanLintViolation[] = [];
	for (const violation of violations) {
		const key = `${violation.line}\u0000${violation.message}`;
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(violation);
	}
	return unique;
}
