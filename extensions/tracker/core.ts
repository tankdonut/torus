/**
 * torus tracker — the backend-agnostic core.
 *
 * Every backend (GitHub through `gh`, or local markdown under
 * `<repo>/docs/issues/`) receives the same three things for a plan: a spec,
 * one task issue per wave task, and the edges between them. A roadmap projects
 * the same way, under the decision labels: a spec, one task issue per planned or
 * in-flight item, and the item's `Depends` edges. This module fixes what
 * those are (`SpecInput`, `TicketInput`), what a backend must do with them
 * (`TrackerBackend`), and what every backend agrees on wherever the bytes
 * live: which task issues a dispatcher may hand out next (`computeFrontier`) and
 * the markdown bodies a backend publishes verbatim.
 *
 * Pure module: no imports but types, no I/O, no environment reads.
 */

import type { ParsedSpec, SpecLintViolation, SpecTask } from "../specgrammar.ts";
import { isFTask } from "../specgrammar.ts";
import type { ResolvedLabels } from "./labels.ts";
import type { Roadmap, RoadmapItem } from "./roadmap.ts";

/** A GitHub issue number, the local task-issue file's `NN` as an integer, or `0` for the local spec. */
export type Ref = number;

/** One task issue as a backend lists it: the machine facts the frontier reads, regardless of the store. */
export interface TaskIssue {
	ref: Ref;
	/** Plan stem the task issue belongs to. */
	plan: string;
	/** The plan task's id (`1`, `F2`), as written in the `Task:` header. */
	task: string;
	wave: number | null;
	title: string;
	/** False once closed with `close`; a gap ticket stays open until a human decides. */
	open: boolean;
	/** Closed with a gap (`block`): never on the frontier, never blocking dependents. */
	gap: boolean;
	/** Refs of the tickets this one waits on; an unknown ref never blocks. */
	blockers: Ref[];
	/** Who claimed the ticket, or null. */
	assignee: string | null;
	/** The parent issue's number as GitHub lists it, null when it has none; the local backend reports `0`, its spec ref. */
	parent?: Ref | null;
}

export interface SpecInput {
	/** The plan stem. */
	plan: string;
	title: string;
	/** The spec's markdown body (`specBody`). */
	body: string;
	/**
	 * The label in place of the kind's spec label: a roadmap's spec wears the
	 * decision label, and a rerun finds it by that label and its `Spec:` line.
	 * Absent on a plan's spec.
	 */
	label?: string;
}

export interface TaskIssueInput {
	/** The plan stem. */
	plan: string;
	task: string;
	wave: number | null;
	title: string;
	/** The task issue's markdown body (`taskIssueBody`). */
	body: string;
	/**
	 * The labels of this ticket in place of the kind's ticket label, one per
	 * name: a roadmap item's ticket wears the decision label and, when the
	 * item carries a `Type:` line, its type's label. Absent on a plan's ticket;
	 * an empty list is no override either.
	 */
	labels?: string[];
	/**
	 * The triage state the ticket opens with, named by its role in the
	 * vocabulary (`ready-for-agent`): the backend applies the name its
	 * resolved vocabulary gives that role, as `applyState` would. Absent on
	 * a decision ticket.
	 */
	state?: string;
}

/**
 * One raw issue or PR as `listAttention` reads it, the read model the
 * attention verb buckets: the title, the labels the tracker carries, the
 * state group of those labels named by resolved role, and the facts that
 * decide the buckets. `listTickets` stays plan-tickets-only; this is the
 * raw-issue side of the same store.
 */
export interface AttentionItem {
	ref: Ref;
	title: string;
	/** Every label the item carries, as the tracker names them. */
	labels: string[];
	/**
	 * The state-group roles of `labels`, in vocabulary order: one role when
	 * the item sits in one triage state, two or more only when the one-state
	 * rule is broken (`conflict`), none when it carries no state label. A
	 * label no resolved state name matches contributes nothing.
	 */
	stateRoles: string[];
	/** True when two or more labels of the resolved state group ride along. */
	conflict: boolean;
	/** ISO instant the item was created; the store's stand-in where it keeps none. */
	createdAt: string;
	/** GitHub's `author_association` (`OWNER`, `MEMBER`, `COLLABORATOR`, ...), or null where the store cannot say. */
	authorAssociation: string | null;
	/** True for a pull request. */
	isPr: boolean;
	/**
	 * True when the reporter spoke after the needs-info label went on, the
	 * fact bucket three waits for. Only GitHub can say it: the local store's
	 * comment log carries no authors and its headers no label-applied time,
	 * so the local backend reports false and its bucket stays empty.
	 */
	reporterActivity: boolean;
}

/** The state-group reading of one item's carried labels: the roles and the one-state-rule conflict. */
export interface AttentionState {
	/** The resolved state roles of the carried labels, in vocabulary order. */
	roles: string[];
	/** True when two or more labels of the resolved state group ride along. */
	conflict: boolean;
}

/**
 * The state-group reading of the labels an item carries, through the
 * resolved vocabulary: a carried label counts when it is the resolved name
 * of a state role, so a renamed label still maps and a foreign one never
 * does. Roles come back in vocabulary order regardless of label order.
 */
export function attentionState(labels: ResolvedLabels, carried: string[]): AttentionState {
	const roles: string[] = [];
	for (const [role, name] of Object.entries(labels.state)) {
		if (carried.includes(name)) roles.push(role);
	}
	return { roles, conflict: roles.length >= 2 };
}

/**
 * What a tracker backend does for a published plan. `publishSpec` and
 * `publishTicket` return the ref the store assigned, so a resumed publish
 * can restate the edges with `addEdge`; `listTickets` returns every ticket
 * the backend can see, which is all `computeFrontier` needs. A store with
 * one level of nesting never re-parents, so `reparent` is optional.
 */
/**
 * One triage change for `applyState`: the state and/or category to set, each
 * named by its role in the label vocabulary (`needs-info`, `bug`). At least
 * one field must be present — the CLI layer enforces that — and a change
 * with neither is a defined no-op: the backend reads and writes nothing.
 */
export interface TriageChange {
	state?: string;
	category?: string;
}

export interface TrackerBackend {
	ensureLabels(labels: string[]): Promise<void>;
	publishSpec(spec: SpecInput): Promise<Ref>;
	publishTaskIssue(t: TaskIssueInput, blockers: Ref[]): Promise<Ref>;
	addEdge(child: Ref, blocker: Ref): Promise<void>;
	/** Move a ticket under another parent issue. */
	reparent?(child: Ref, parent: Ref): Promise<void>;
	close(ref: Ref, comment: string, evidence?: string): Promise<void>;
	block(ref: Ref, reason: string): Promise<void>;
	/**
	 * Set a ticket's triage state and/or category: the requested labels go
	 * on, every other label of the same resolved group comes off, and labels
	 * outside the two groups stay. Each field of `change` names a role of its
	 * group, and the backend applies the name its resolved vocabulary gives
	 * that role. `onConflict` decides what happens to a different resolved
	 * name of a requested group the ticket already carries: `replace` (the
	 * default) swaps it for the requested one, `refuse` throws a TrackerError
	 * (exit 2) naming the label in the way and writes nothing.
	 */
	applyState(ref: Ref, change: TriageChange, onConflict?: "refuse" | "replace"): Promise<void>;
	/** Post `text` verbatim as a comment on the issue. */
	comment(ref: Ref, text: string): Promise<void>;
	/**
	 * Replaces the body of `ref` with `text` verbatim and returns whether the
	 * body changed: implementations compare first, normalizing \r\n? to \n on
	 * both sides, and skip an identical body, so a rerun on an unchanged body
	 * writes nothing and returns false.
	 */
	updateBody(ref: Ref, body: string): Promise<boolean>;
	/**
	 * The body of `ref` as the store holds it: `gh issue view --json body` on
	 * GitHub, the body block (fact lines included) of the local file otherwise.
	 * The read-side counterpart of `updateBody`.
	 */
	readBody(ref: Ref): Promise<string>;
	listTaskIssues(): Promise<TaskIssue[]>;
	/**
	 * The raw issues and PRs triage reads, each bucket's raw material: the
	 * items oldest first, with `reporterActivity` set only where the store
	 * can derive it. Plan tickets are not raw issues and stay out; the
	 * bucketing and the external-PR filter stay with the caller.
	 */
	listAttention(): Promise<AttentionItem[]>;
	claim(ref: Ref, who: string): Promise<void>;
	dispose(): void;
}

/**
 * The tickets a dispatcher may hand out next: open, not a gap, unassigned,
 * and with every blocker satisfied. A blocker is satisfied unless the SAME
 * list carries a ticket with that ref, in this ticket's plan, that is open
 * and not a gap; so a ref the list lacks, one from another plan, a closed
 * one, or a gap never blocks (the rule `blockedTasks` in extensions/team
 * applies to task dependencies: an unknown dependency must not become a
 * permanent lock). A stem restricts the answer to that plan; null spans
 * every plan in the list.
 *
 * Order: by plan, then wave ascending with null last, then numeric task id
 * ascending with the non-numeric ids after them, sorted by string.
 */
export function computeFrontier(tickets: TaskIssue[], stem: string | null): TaskIssue[] {
	const pending = new Set(tickets.filter(isPending).map((ticket) => key(ticket.plan, ticket.ref)));
	return tickets
		.filter(
			(ticket) =>
				isPending(ticket) && ticket.assignee === null && (stem === null || ticket.plan === stem),
		)
		.filter((ticket) => ticket.blockers.every((ref) => !pending.has(key(ticket.plan, ref))))
		.sort(compareTaskIssues);
}

function isPending(ticket: TaskIssue): boolean {
	return ticket.open && !ticket.gap;
}

function key(plan: string, ref: Ref): string {
	return JSON.stringify([plan, ref]);
}

function compareTaskIssues(a: TaskIssue, b: TaskIssue): number {
	if (a.plan !== b.plan) return byString(a.plan, b.plan);
	if (a.wave !== b.wave) {
		if (a.wave === null) return 1;
		if (b.wave === null) return -1;
		return a.wave - b.wave;
	}
	const aId = numericId(a.task);
	const bId = numericId(b.task);
	if (aId !== null && bId !== null) return aId - bId || byString(a.task, b.task);
	if (aId === null && bId === null) return byString(a.task, b.task);
	return aId === null ? 1 : -1;
}

/** The task id as a number when it is all digits, else null. */
function numericId(task: string): number | null {
	return /^\d+$/.test(task) ? Number(task) : null;
}

/** Plain string comparison (`<`/`>`), never locale order. */
function byString(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Section headings of the spec body, in render order. */
const SPEC_SECTIONS = [
	"Destination",
	"Affected user & ideal state",
	"Constraints",
	"Stopping condition",
];

/**
 * The spec's markdown body: `Spec: <stem>`, then each of the four plan
 * sections that exists (`## <heading>`, a blank line, the section body
 * verbatim), then `## Tasks` with one open checkbox row per wave task in
 * wave-then-file order. Final verification (F) tasks are verification of the
 * plan, not work it delegates, so they stay out. Blocks are separated by one
 * blank line; the body ends with a single newline.
 */
export function specBody(plan: ParsedSpec, stem: string): string {
	const blocks: string[] = [`Spec: ${stem}`];
	for (const heading of SPEC_SECTIONS) {
		const section = plan.sections.get(heading);
		if (section !== undefined) blocks.push(`## ${heading}\n\n${section}`);
	}
	const rows = plan.waves.flatMap((wave) => wave.tasks.map(taskRow));
	blocks.push(rows.length === 0 ? "## Tasks" : `## Tasks\n\n${rows.join("\n")}`);
	return `${blocks.join("\n\n")}\n`;
}

function taskRow(task: SpecTask): string {
	return task.id === "" ? `- [ ] ${task.title}` : `- [ ] ${task.id}. ${task.title}`;
}

/**
 * The backend's own fact lines, never a body section (`listTickets` reads
 * them back): `Gap` comes from the backend only, and a plan row's `Blocked
 * by` becomes the ticket's edges when the plan is published, the backend
 * writing its line from them. Every other detail key publishes, so a
 * session that picks a task issue up without the plan file still reads
 * where the work happens (`Files`), what to read (`References`), and who
 * does it (`Executor`).
 */
const UNPUBLISHED_KEYS = new Set(["Gap", "Blocked by"]);

/**
 * A detail key as `parsePlan` wrote it, with every leading bullet marker
 * taken off: the loop strips a dash and the whitespace run after it until
 * the key no longer starts with one, so a nested-bullet detail line
 * (`  - Files: x`) keys as `- Files`, and this is `Files`, and a doubly
 * nested one (`- - Files`) or one written with a wider gap (`-  Files`)
 * keys as `Files` too. A dash with no whitespace run after it is never a
 * marker, so `-`, `-- Files`, `-Files`, and ` - Files` stay as written.
 */
export function detailKey(key: string): string {
	let current = key;
	while (current.startsWith("-")) {
		const next = current.replace(/^-[\t ]+/, "");
		if (next === current) break;
		current = next;
	}
	return current;
}

/**
 * A ticket's markdown body. Three bare lines open it, `Spec:`, `Task:`, and
 * `Wave:` (empty for the final verification wave), which markdown folds into
 * one line and every backend reads back by their prefix (`lineValue`). Then
 * `Delivers: <title>` as a paragraph of its own, `Part of #<spec>` when the
 * spec is an issue (the local store keeps a plan's spec beside its tickets,
 * so there the line is left out), a rule, and one `## <Key>` section per
 * detail key of the plan row in written order, each key normalized through
 * `detailKey` (a nested-bullet `- QA` publishes as `QA`; a key written both
 * ways renders once, where it first appeared, with the later value, as a
 * duplicate key does in `parsePlan`), minus Gap and Blocked by
 * (`UNPUBLISHED_KEYS`, matched after the normalization). A
 * value is verbatim, continuation lines included, except that path tokens
 * lose their `:line` suffixes (`redactPathLines`), the title included.
 * Blocks are separated by one blank line; the body ends with a single
 * newline.
 */
export function taskIssueBody(task: SpecTask, stem: string, spec?: Ref): string {
	const blocks = [
		`Spec: ${stem}\nTask: ${task.id}\nWave: ${task.wave ?? ""}`,
		`Delivers: ${redactPathLines(task.title)}`,
	];
	if (spec !== undefined) blocks.push(`Part of #${spec}`);
	blocks.push("---");
	for (const [key, value] of publishedDetails(task)) blocks.push(`## ${key}\n\n${value}`);
	return `${blocks.join("\n\n").trimEnd()}\n`;
}

/**
 * The detail keys a ticket publishes, in written order, each normalized
 * through `detailKey` and its value through `redactPathLines`: the
 * backend's own fact lines stay out, and a key written both ways keeps its
 * first position with the later value.
 */
function publishedDetails(task: SpecTask): Map<string, string> {
	const published = new Map<string, string>();
	for (const [raw, value] of Object.entries(task.detail)) {
		const key = detailKey(raw);
		if (UNPUBLISHED_KEYS.has(key)) continue;
		// References is the pointer home: its path:line tokens are load-bearing, so redaction leaves them intact.
		published.set(key, key === "References" ? value : redactPathLines(value));
	}
	return published;
}

/**
 * What a published detail key may not name: the plan file. The tracker
 * publishes no plan, so a ticket that points into one (a bare line number,
 * a final-verification task, a plan section, the state directory, the plan
 * itself) cannot be picked up cold; the text rides the key or the pointer
 * moves to References. Each entry is the pattern and what it names, for the
 * message. `References` is the sanctioned home for repo-relative `path:line`
 * pointers, so its values skip the bare-line-number leg only (a `path:line`
 * there is a pointer into the named file, not into the plan); every other
 * leg still refuses on every published key.
 */
const BARE_LINE_POINTER = /(^|[^\w./-]):\d+(?:-\d+)?\b/;

const PLAN_POINTERS: Array<[RegExp, string]> = [
	[BARE_LINE_POINTER, "a bare line number (`:539`)"],
	[/\bF[1-9]\d*\b/, "a final-verification task (`F2`)"],
	[/\b(?:under|in|see|per|from|by|inside|below|above)\s+`?##\s/, "a plan section (`## Edit text`)"],
	[/\$TORUS_STATE_DIR/, "the state directory (`$TORUS_STATE_DIR`)"],
	[/\bthis plan(?:'s)?\b/, "the plan itself (`this plan`)"],
];

/**
 * The ticket-bound violations of a plan: one per published detail key whose
 * value names the plan file (`PLAN_POINTERS`) or reads as a prose wall
 * (`proseWall`), reported at the task's row with the key and the offense
 * named (the first pointer in the text). Every published key is read,
 * Files, References, and Executor included; the F-tasks, which never
 * publish, are not read. `References` skips the bare-line-number leg alone
 * (`PLAN_POINTERS`). Unlike `lintPlan` this is a publish gate, not the
 * plan grammar: a plan may carry the pointers while it is worked, and the
 * tracker refuses to publish it.
 */
/** The tilde state spellings a published text may not carry: the authoring machine's state lives under these. */
const TILDE_STATE = /~\/\.(?:torus|pi|config|agents)\b/;

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * What published text may not name: a path on the authoring machine. The
 * tracker is public, so a spec section, a published key, or a title that
 * carries the authoring home's directory layout publishes private system
 * detail. Standard container paths (`/etc/passwd`, `/tmp/torus-home`,
 * `/usr/local/bin`) are not machine detail and publish. The check names the
 * leak for the message and returns the matched text, so a section violation
 * maps back to its plan line; a text carrying several leaks reports the
 * first, as the pointer rule does.
 */
export function privatePathNames(
	text: string,
	home: string,
): { names: string; match: string } | undefined {
	const found: Array<{ names: string; match: string; index: number }> = [];
	if (home !== "") {
		const homePrefix = new RegExp(`(^|[^\\w.])${escapeRegExp(home)}(?:/|\\b)`);
		const match = homePrefix.exec(text);
		if (match !== null) {
			const leaked = match[0].slice((match[1] ?? "").length).replace(/\/$/, "");
			found.push({
				names: `a path under the authoring home (\`${leaked}\`)`,
				match: leaked,
				index: match.index,
			});
		}
	}
	const tilde = TILDE_STATE.exec(text);
	if (tilde !== null) {
		found.push({
			names: `a state directory under the home (\`${tilde[0]}\`)`,
			match: tilde[0],
			index: tilde.index,
		});
	}
	const state = /\$TORUS_STATE_DIR/.exec(text);
	if (state !== null) {
		found.push({
			names: "the state directory (`$TORUS_STATE_DIR`)",
			match: state[0],
			index: state.index,
		});
	}
	if (found.length === 0) return undefined;
	const first = found.reduce((best, entry) => (entry.index < best.index ? entry : best));
	return { names: first.names, match: first.match };
}

/** The message a privacy leak carries, wherever in the published text it sits. */
const PRIVATE_REFUSAL = "; the tracker is public, so write the reference repository-relative";

/**
 * The word budget one logical item of a published value keeps to: a bullet
 * with its continuation lines, or one blank-line-delimited paragraph. A
 * longer item is a prose wall — a sentence run-on a reader cannot scan —
 * and `taskLint` refuses it.
 */
export const PROSE_WALL_WORDS = 60;

/**
 * The first prose wall in a published value: a logical item (one bullet with
 * its continuation lines, or one paragraph between blank lines) longer than
 * `PROSE_WALL_WORDS` words. Fenced blocks are commands, not prose, and never
 * count. Returns the item's word count and whether it is a bullet, for the
 * message; undefined when every item keeps to the budget.
 */
export function proseWall(value: string): { words: number; bullet: boolean } | undefined {
	const count = (text: string) =>
		text
			.trim()
			.replace(/^(?:[-*+]|\d+[.)])\s+/, "")
			.split(/\s+/)
			.filter(Boolean).length;
	let fence = false;
	let words = 0;
	let bullet = false;
	let open = false;
	const flush = () => {
		if (open && words > PROSE_WALL_WORDS) return { words, bullet };
		return undefined;
	};
	for (const raw of value.split("\n")) {
		if (/^\s*(```|~~~)/.test(raw)) {
			const wall = flush();
			if (wall !== undefined) return wall;
			fence = !fence;
			open = false;
			words = 0;
			continue;
		}
		if (fence) continue;
		if (raw.trim() === "") {
			const wall = flush();
			if (wall !== undefined) return wall;
			open = false;
			words = 0;
			continue;
		}
		const starts = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/.test(raw);
		if (starts || !open) {
			const wall = flush();
			if (wall !== undefined) return wall;
			open = true;
			bullet = starts;
			words = count(raw);
		} else {
			words += count(raw);
		}
	}
	return flush();
}

export function taskLint(plan: ParsedSpec, home = ""): SpecLintViolation[] {
	const violations: SpecLintViolation[] = [];
	for (const task of plan.waves.flatMap((wave) => wave.tasks)) {
		if (isFTask(task)) continue;
		const title = privatePathNames(task.title, home);
		if (title !== undefined) {
			violations.push({
				line: task.line,
				message: `Delivers carries ${title.names}${PRIVATE_REFUSAL}`,
			});
		}
		for (const [key, value] of publishedDetails(task)) {
			const leak = privatePathNames(value, home);
			if (leak !== undefined) {
				violations.push({
					line: task.line,
					message: `${key} carries ${leak.names}${PRIVATE_REFUSAL}`,
				});
				continue;
			}
			let first: { index: number; names: string } | undefined;
			for (const [pattern, names] of PLAN_POINTERS) {
				if (key === "References" && pattern === BARE_LINE_POINTER) continue;
				const match = pattern.exec(value);
				if (match !== null && (first === undefined || match.index < first.index)) {
					first = { index: match.index, names };
				}
			}
			if (first !== undefined) {
				violations.push({
					line: task.line,
					message: `${key} names ${first.names}; the tracker publishes no plan file, so carry the text in the key or move the pointer to References`,
				});
				continue;
			}
			const wall = proseWall(value);
			if (wall !== undefined) {
				violations.push({
					line: task.line,
					message: `${key} reads as a prose wall (${wall.words} words in one ${wall.bullet ? "bullet" : "paragraph"}); write the value as bullets, one claim per bullet`,
				});
			}
		}
	}
	return violations;
}

/**
 * The spec-body half of the publish gate: each section the spec body
 * carries verbatim is scanned for a private filesystem path
 * (`privatePathNames`), reported at the plan line the leak sits on (the
 * section text is verbatim, so the matched text locates it in the source;
 * a match the source cannot locate reports at the top and names itself in
 * the message). The published keys and titles are `taskLint`'s half.
 */
export function specLint(plan: ParsedSpec, source: string, home = ""): SpecLintViolation[] {
	const violations: SpecLintViolation[] = [];
	for (const heading of SPEC_SECTIONS) {
		const section = plan.sections.get(heading);
		if (section === undefined) continue;
		const leak = privatePathNames(section, home);
		if (leak === undefined) continue;
		const at = source.indexOf(leak.match);
		const line = at < 0 ? 1 : source.slice(0, at).split("\n").length;
		violations.push({
			line,
			message: `${heading} carries ${leak.names}${PRIVATE_REFUSAL}`,
		});
	}
	return violations;
}

/**
 * A roadmap's spec body: `Spec: <stem>`, the line a rerun finds the spec by
 * and every ticket of the projection names, then `Initiative: <stem>`, then
 * the roadmap's gist as the parser read it, one `## Now` / `## Next` / `## Later`
 * section per lane listing `- R<n>. <title> — <status>` in lane order (a
 * lane with nothing lists `- none`), one `## Decisions so far` section
 * listing `- D<n> (<date>): <text>` in file order (`- none` when the log is
 * empty), and one sentence naming the file the body is a snapshot of. The
 * body is a map, not the truth: the tickets mirror the statuses as open or
 * closed, so a rerun rewrites the body when the roadmap moves. An empty gist
 * renders nothing; blocks are separated by one blank line and the body ends
 * with a single newline.
 */
export function decisionSpecBody(roadmap: Roadmap, stem: string): string {
	const blocks = [`Spec: ${stem}\nInitiative: ${stem}`];
	if (roadmap.gist !== "") blocks.push(roadmap.gist);
	const byId = new Map(roadmap.items.map((item) => [item.id, item] as const));
	for (const lane of ["Now", "Next", "Later"] as const) {
		const rows = roadmap.lanes[lane].flatMap((id) => {
			const item = byId.get(id);
			return item === undefined ? [] : [`- ${item.id}. ${item.title} — ${item.status}`];
		});
		blocks.push([`## ${lane}`, ...(rows.length > 0 ? rows : ["- none"])].join("\n"));
	}
	blocks.push(
		[
			"## Decisions so far",
			...(roadmap.decisions.length > 0
				? roadmap.decisions.map((row) => `- ${row.id} (${row.date}): ${row.text}`)
				: ["- none"]),
		].join("\n"),
	);
	blocks.push(
		`Lanes, item statuses, and the decision log live in ${stem}.md; an item's ticket is open or closed as its status says, so the lanes are not repeated here.`,
	);
	return `${blocks.join("\n\n")}\n`;
}

/**
 * A roadmap item's ticket body, shaped like `taskIssueBody`: `Spec:` and `Task:`
 * (the item's `R<n>`) on the opening lines, then `Delivers: <title>` (the line
 * every backend reads a ticket's title from), `Roadmap status:`, one `Note:`
 * paragraph per note row of the item, `Part of #<spec>` when the spec is an
 * issue, and, after a rule, the item's free prose, each as the roadmap wrote
 * them. As in `taskIssueBody`, path tokens lose their `:line` suffixes. Ends
 * with a single newline.
 */
export function decisionTicketBody(item: RoadmapItem, stem: string, spec?: Ref): string {
	const blocks = [
		`Spec: ${stem}\nTask: ${item.id}`,
		`Delivers: ${redactPathLines(item.title)}`,
		`Roadmap status: ${item.status}`,
	];
	const notes = item.note === undefined ? [] : item.note.split("\n");
	for (const note of notes) blocks.push(`Note: ${redactPathLines(note)}`);
	if (spec !== undefined) blocks.push(`Part of #${spec}`);
	const prose = redactPathLines(item.prose);
	if (prose !== "") blocks.push("---", prose);
	return `${blocks.join("\n\n")}\n`;
}

/**
 * The reason a gap row records: its `blocked by` value, plain or as a
 * nested bullet wrote it (`- blocked by`), else a line saying none was
 * recorded, so a gap never reaches the tracker without a reason.
 */
export function gapReason(task: SpecTask): string {
	const plain = task.detail["blocked by"];
	if (plain) return plain;
	const bulleted = task.detail["- blocked by"];
	if (bulleted) return bulleted;
	return "gap closed, no reason recorded";
}

/**
 * A position suffix on a path token: the leading colon-free stretch of a
 * whitespace-delimited word (a backtick, parenthesis, or quote in front of it
 * included), then `:<line>`, an optional `-<line>`, and an optional `:<col>`,
 * closed by a boundary: the end of the text, whitespace, one of
 * `, ; ) ] } \ " ' ` | >`, or a period not followed by a digit. The suffix must
 * reach a boundary, so `foo.ts:12abc` and `torus:1.2` are not tokens.
 */
const PATH_TOKEN_RE = /(^|\s)([^\s:]+)(:\d+(?:-\d+)?(?::\d+)?)(?=$|\s|[,;)\]}"'`|>]|\.(?!\d))/g;

/**
 * File extensions that make a colon-free stretch a path with no `/` in it,
 * compared case-insensitively. Only extensions code and config are written
 * in: `com` and `io` (hosts), `Makefile`, and `.editorconfig` stay out, so
 * `staging.example.com:8443` keeps its port.
 */
const SOURCE_EXTENSIONS = new Set(
	"ts tsx js jsx mjs cjs json jsonc json5 md mdx yaml yml toml ini cfg conf env txt go rs py pyi rb php java kt kts swift c ccc cpp h hpp cs fs scala sh bash zsh fish ps1 psm1 astro html htm css scss sass less vue svelte sql graphql gql proto tf xml svg snap map tsbuildinfo".split(
		" ",
	),
);

/** A colon-free stretch that looks like a path: a `/` inside, or a `.` and a known file extension at the end. */
function isPathLike(run: string): boolean {
	if (run.includes("/")) return true;
	const dot = run.lastIndexOf(".");
	return dot !== -1 && SOURCE_EXTENSIONS.has(run.slice(dot + 1).toLowerCase());
}

/**
 * Drop `:<line>`, `:<line>-<line>`, and `:<line>:<col>` suffixes from path
 * tokens in `text`: a plan's detail lines cite code by position (Biome and
 * tsc write `file:line:col`), and the positions go stale with the first edit
 * while the paths stay useful. The suffix goes only when the token's stretch
 * is path-like (`isPathLike`); everything else stays exactly as written, so
 * hostnames and ports (`staging.example.com:8443`), image versions
 * (`ghcr.io/tankdonut/torus:1.2`), and times (`10:30`) survive.
 */
export function redactPathLines(text: string): string {
	return text.replace(PATH_TOKEN_RE, (token: string, lead: string, run: string) =>
		isPathLike(run) ? `${lead}${run}` : token,
	);
}
