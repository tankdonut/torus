/**
 * torus tracker — the backend-agnostic core.
 *
 * Every backend (GitHub through `gh`, or local markdown under
 * `<repo>/.torus/issues/`) receives the same three things for a plan: a spec,
 * one ticket per wave task, and the edges between them. This module fixes
 * what those are (`SpecInput`, `TicketInput`), what a backend must do with
 * them (`TrackerBackend`), and what every backend agrees on wherever the
 * bytes live: which tickets a dispatcher may hand out next
 * (`computeFrontier`) and the markdown bodies a backend publishes verbatim.
 *
 * Pure module: no imports but types, no I/O, no environment reads.
 */

import type { ParsedPlan, PlanTask } from "../plangrammar.ts";

/** A GitHub issue number, the local ticket file's `NN` as an integer, or `0` for the local spec. */
export type Ref = number;

/** One ticket as a backend lists it: the machine facts the frontier reads, regardless of the store. */
export interface Ticket {
	ref: Ref;
	/** Plan stem the ticket belongs to. */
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
}

export interface SpecInput {
	/** The plan stem. */
	plan: string;
	title: string;
	/** The spec's markdown body (`specBody`). */
	body: string;
}

export interface TicketInput {
	/** The plan stem. */
	plan: string;
	task: string;
	wave: number | null;
	title: string;
	/** The ticket's markdown body (`ticketBody`). */
	body: string;
}

/**
 * What a tracker backend does for a published plan. `publishSpec` and
 * `publishTicket` return the ref the store assigned, so a resumed publish
 * can restate the edges with `addEdge`; `listTickets` returns every ticket
 * the backend can see, which is all `computeFrontier` needs.
 */
export interface TrackerBackend {
	ensureLabels(labels: string[]): Promise<void>;
	publishSpec(spec: SpecInput): Promise<Ref>;
	publishTicket(t: TicketInput, blockers: Ref[]): Promise<Ref>;
	addEdge(child: Ref, blocker: Ref): Promise<void>;
	close(ref: Ref, comment: string, evidence?: string): Promise<void>;
	block(ref: Ref, reason: string): Promise<void>;
	listTickets(): Promise<Ticket[]>;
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
export function computeFrontier(tickets: Ticket[], stem: string | null): Ticket[] {
	const pending = new Set(tickets.filter(isPending).map((ticket) => key(ticket.plan, ticket.ref)));
	return tickets
		.filter(
			(ticket) =>
				isPending(ticket) && ticket.assignee === null && (stem === null || ticket.plan === stem),
		)
		.filter((ticket) => ticket.blockers.every((ref) => !pending.has(key(ticket.plan, ref))))
		.sort(compareTickets);
}

function isPending(ticket: Ticket): boolean {
	return ticket.open && !ticket.gap;
}

function key(plan: string, ref: Ref): string {
	return JSON.stringify([plan, ref]);
}

function compareTickets(a: Ticket, b: Ticket): number {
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
 * The spec's markdown body: `Plan: <stem>`, then each of the four plan
 * sections that exists (`## <heading>`, a blank line, the section body
 * verbatim), then `## Tasks` with one open checkbox row per wave task in
 * wave-then-file order. Final verification (F) tasks are verification of the
 * plan, not work it delegates, so they stay out. Blocks are separated by one
 * blank line; the body ends with a single newline.
 */
export function specBody(plan: ParsedPlan, stem: string): string {
	const blocks: string[] = [`Plan: ${stem}`];
	for (const heading of SPEC_SECTIONS) {
		const section = plan.sections.get(heading);
		if (section !== undefined) blocks.push(`## ${heading}\n\n${section}`);
	}
	const rows = plan.waves.flatMap((wave) => wave.tasks.map(taskRow));
	blocks.push(rows.length === 0 ? "## Tasks" : `## Tasks\n\n${rows.join("\n")}`);
	return `${blocks.join("\n\n")}\n`;
}

function taskRow(task: PlanTask): string {
	return task.id === "" ? `- [ ] ${task.title}` : `- [ ] ${task.id}. ${task.title}`;
}

/**
 * Detail keys that say where the work happens or who does it, not what the
 * ticket delivers: the published ticket leaves them to the plan file.
 * `Gap` and `Blocked by` are the backend's own fact lines (`listTickets`
 * reads them back): they only ever come from the backend, never a plan row.
 */
const UNPUBLISHED_KEYS = new Set(["Files", "References", "Executor", "Gap", "Blocked by"]);

/**
 * A ticket's markdown body: `Plan:`, `Task:`, `Wave:` (empty for the final
 * verification wave), `Delivers: <title>`, then one `<Key>: <value>` line per
 * detail key of the plan row in written order, minus Files, References,
 * Executor, Gap, and Blocked by (`UNPUBLISHED_KEYS`). Values are verbatim
 * except that path tokens lose their `:line` suffixes (`redactPathLines`),
 * the title included. Ends with a single newline.
 */
export function ticketBody(task: PlanTask, stem: string): string {
	const lines = [
		`Plan: ${stem}`,
		`Task: ${task.id}`,
		`Wave: ${task.wave ?? ""}`,
		`Delivers: ${redactPathLines(task.title)}`,
	];
	for (const [key, value] of Object.entries(task.detail)) {
		if (UNPUBLISHED_KEYS.has(key)) continue;
		lines.push(`${key}: ${redactPathLines(value)}`);
	}
	return `${lines.join("\n")}\n`;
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
