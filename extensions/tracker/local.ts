/**
 * torus tracker — the local markdown backend.
 *
 * The store is `<cwd>/<issuesPath>/` (`docs/issues` by default, per the
 * `tracker.issuesPath` knob): one directory per plan stem holding
 * the parent `issue.md` and one `NN-<slug>.md` per task issue, numbered in publish order.
 * Markdown a team can read, hand-edit, and commit is the point, so a task issue
 * file is a header block (`Key: value` lines up to the first blank line), the
 * published body verbatim, the edge and gap facts as lines closing the body
 * block, and a `## Comments` log of dated bullets. The spec records its one
 * label on a `Labels:` line, and so does a task issue published with labels of
 * its own. The triage `State:` and `Category:` lines are header lines
 * `applyState` sets, and a task issue published with a state opens with its
 * `State:` line; a file that predates them parses exactly as before. Every
 * write reparses the file and rewrites it from its parts, so a file nothing changed in renders
 * byte for byte and a hand edit elsewhere in it survives. Reads normalize a
 * leading BOM and CRLF or CR line endings away (a store committed with no
 * `.gitattributes` comes back from a Windows checkout with CRLF) and trim the
 * values they read; writes always use LF, so a CRLF file becomes LF on its
 * first rewrite.
 *
 * The stem scopes every write to its directory and `listTickets` to that
 * plan; a null stem reads every plan directory and makes every write throw.
 * A write never goes through a symbolic link: a symlinked directory on the
 * store's path (the store root's own directories, the store,
 * or plan directory) refuses it (exit code 2) before anything is created, a
 * symlinked spec or task issue file the store would create refuses it the same
 * way, and the null-stem listing skips a symlinked plan directory (lstat,
 * not stat).
 * Sync `fs` only, nothing exits the process or touches the stdio streams,
 * and every failure is a TrackerError.
 */

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { hasCode } from "../fsutil.ts";
import { DEFAULT_ISSUES_PATH, resolveRelativePath } from "./config.ts";
import type { AttentionItem, Ref, TaskIssue, TrackerBackend } from "./core.ts";
import { attentionState } from "./core.ts";
import { TrackerError } from "./errors.ts";
import type { ResolvedLabels } from "./labels.ts";

export interface LocalBackendInput {
	/** Repository root: the store is `<cwd>/<issuesPath>/`. */
	cwd: string;
	/**
	 * Store root of the local backend, repository-relative; unset (or empty)
	 * keeps `docs/issues`. An absolute path or one with a `..` component is
	 * refused at creation, before anything is written.
	 */
	issuesPath?: string;
	/**
	 * Plan stem whose directory every write lands in and `listTickets` reads;
	 * validated at creation (`validateStem`), before anything is written.
	 * null reads every plan directory and makes every write throw.
	 */
	stem: string | null;
	/** Resolved label names; the spec file records the spec label. */
	labels: ResolvedLabels;
}

/** The parent file every projection under one stem shares: the plan's spec, an initiative's spec, the same bytes. */
const ISSUE_FILE_NAME = "issue.md";
const COMMENTS_HEADING = "## Comments";
/** A task issue file: `NN-<slug>.md`. */
const TASK_ISSUE_FILE_RE = /^(\d+)-.*\.md$/;
/** The `NN-` prefix of every numbered entry in a plan directory, task issue or not. */
const NUMBERED_RE = /^(\d+)-/;
/** A ref on a Blocked by line, written `#n` by the backend or bare `n` by a hand edit. */
const BLOCKED_BY = "Blocked by:";
const GAP = "Gap:";
const MAX_SLUG_LENGTH = 40;
const SEPARATOR_OR_NUL_RE = /[\\/\0]/;

/** One store file split into its three blocks, every line verbatim. */
interface TaskIssueDoc {
	/** Leading lines up to the first blank line. */
	header: string[];
	/** The body block: between that blank line and `## Comments`, trailing blank lines dropped. */
	body: string[];
	/** Lines after `## Comments` and its blank line, trailing blank lines dropped. */
	comments: string[];
}

export function createLocalBackend(input: LocalBackendInput): TrackerBackend {
	const issuesPath = resolveRelativePath(
		DEFAULT_ISSUES_PATH,
		"tracker.issuesPath",
		input.issuesPath,
	);
	const store = path.join(input.cwd, issuesPath);
	/** Every directory on the store's own path, repository root aside: the symlink walk covers them. */
	const storeDirs = issuesPath
		.split(/[\\/]+/)
		.filter((component) => component !== "" && component !== ".")
		.map((_, index, components) => path.join(input.cwd, ...components.slice(0, index + 1)));
	const stem = input.stem === null ? null : validateStem(input.stem);

	/** The plan directory a write lands in; a backend without a stem only reads, and no write goes through a symbolic link. */
	function writableDir(operation: string): string {
		if (stem === null) {
			throw new TrackerError(
				`${operation} requires a plan stem: this local backend was created without one and only reads`,
				1,
			);
		}
		const dir = path.join(store, stem);
		for (const component of [...storeDirs, dir]) {
			if (lstatKind(component) === "symlink") {
				throw new TrackerError(
					`${operation}: ${component} is a symlink; the local tracker store refuses to write through one`,
					2,
				);
			}
		}
		return dir;
	}

	/** The plan directory and the `Spec:` header must agree: an input naming another plan is refused before anything is written. */
	function requirePlan(plan: string, operation: string): void {
		if (plan === stem) return;
		throw new TrackerError(
			`${operation} was given plan ${JSON.stringify(plan)} but this local backend holds plan ${JSON.stringify(stem)}: the plan directory and the Spec: header must agree`,
			1,
		);
	}

	/** The plan directories `listTickets` reads: the stem's, or every directory under the store that is one of its own (a symlink to one is skipped). */
	function planDirs(): string[] {
		if (stem !== null) return [path.join(store, stem)];
		if (!existsSync(store)) return [];
		return readdirSync(store)
			.map((name) => path.join(store, name))
			.filter((dir) => lstatKind(dir) === "directory");
	}

	/** The file of task issue `ref`; when several names map to it (`1-x.md` beside `01-a.md`), the lexicographically smallest, so every write lands in the same file. */
	function taskIssueName(dir: string, ref: Ref): string {
		let found: string | null = null;
		if (existsSync(dir)) {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const match = TASK_ISSUE_FILE_RE.exec(entry.name);
				if (!entry.isFile() || match === null || Number(match[1]) !== ref) continue;
				if (found === null || byString(entry.name, found) < 0) found = entry.name;
			}
		}
		if (found !== null) return found;
		throw new TrackerError(`no local task issue #${ref} under ${dir}`, 1);
	}

	function update(operation: string, ref: Ref, change: (doc: TaskIssueDoc) => void): void {
		const dir = writableDir(operation);
		const name = taskIssueName(dir, ref);
		const doc = parseDoc(readFileSync(path.join(dir, name), "utf8"));
		change(doc);
		writeFileSync(path.join(dir, name), renderDoc(doc));
	}

	function readTaskIssues(dir: string, out: TaskIssue[]): void {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			byString(a.name, b.name),
		)) {
			const match = TASK_ISSUE_FILE_RE.exec(entry.name);
			if (!entry.isFile() || match === null) continue;
			const doc = parseDoc(readFileSync(path.join(dir, entry.name), "utf8"));
			const task = headerValue(doc.header, "Task");
			if (task === undefined) continue;
			out.push({
				ref: Number(match[1]),
				plan: headerValue(doc.header, "Spec") ?? headerValue(doc.header, "Plan") ?? "",
				task,
				wave: parseWave(headerValue(doc.header, "Wave")),
				title: bodyValue(doc.body, "Delivers"),
				open: headerValue(doc.header, "Status") !== "closed",
				gap: doc.body.some((line) => line.startsWith(GAP)),
				blockers: blockersOf(doc.body),
				assignee: nonEmpty(headerValue(doc.header, "Assignee")),
				parent: 0,
			});
		}
	}

	/** One more than the highest `NN-` prefix in the plan directory, so a resumed publish continues the numbering. */
	function nextNumber(dir: string): number {
		let highest = 0;
		for (const name of readdirSync(dir)) {
			const match = NUMBERED_RE.exec(name);
			if (match !== null) highest = Math.max(highest, Number(match[1]));
		}
		return highest + 1;
	}

	/** The slug, or `-2`, `-3`, ... once an earlier task issue file in the plan directory already carries it. */
	function uniqueSlug(dir: string, slug: string): string {
		const taken = new Set<string>();
		for (const name of readdirSync(dir)) {
			const match = TASK_ISSUE_FILE_RE.exec(name);
			if (match !== null) taken.add(name.slice((match[1]?.length ?? 0) + 1, -".md".length));
		}
		if (!taken.has(slug)) return slug;
		for (let n = 2; ; n += 1) {
			const candidate = `${slug}-${n}`;
			if (!taken.has(candidate)) return candidate;
		}
	}

	return {
		ensureLabels: () => Promise.resolve(),

		async publishSpec(spec) {
			const dir = writableDir("publishSpec");
			requirePlan(spec.plan, "publishSpec");
			const file = path.join(dir, ISSUE_FILE_NAME);
			const label = spec.label ?? input.labels.kind.spec;
			if (existsSync(file)) {
				const existing = parseDoc(readFileSync(file, "utf8"));
				const plan = headerValue(existing.header, "Spec") ?? headerValue(existing.header, "Plan");
				if (plan === spec.plan) {
					// A spec found by its label must be that kind of spec: a plan and a
					// initiative under one stem would otherwise share a directory.
					const carried = headerValue(existing.header, "Labels") ?? "";
					if (spec.label !== undefined && !splitLabels(carried).includes(spec.label)) {
						throw new TrackerError(
							`${file} carries Labels: ${carried}, not ${spec.label}: the stem names a spec published under another label, so nothing is projected over it`,
							2,
						);
					}
					return 0;
				}
				throw new TrackerError(
					`${file} carries Spec: ${plan ?? ""}, not ${spec.plan}; refusing to overwrite it`,
					1,
				);
			}
			// The store refuses to follow a symlink at a file it creates: a dangling
			// issue.md passes the existsSync reuse check, so it is lstat'd here.
			if (lstatKind(file) === "symlink") {
				throw new TrackerError(
					`publishSpec: ${file} is a symlink; the local tracker store refuses to write through one`,
					2,
				);
			}
			mkdirSync(dir, { recursive: true });
			const header = [
				headerLine("Spec", spec.plan),
				headerLine("Labels", label),
				headerLine("Status", "open"),
			];
			// Exclusive write: the directory was just made, and a file a race
			// planted under this name is a loud EEXIST, never a follow.
			writeFileSync(file, `${header.join("\n")}\n\n${spec.body}`, { flag: "wx" });
			return 0;
		},

		async publishTaskIssue(ticket, blockers) {
			const dir = writableDir("publishTaskIssue");
			requirePlan(ticket.plan, "publishTaskIssue");
			mkdirSync(dir, { recursive: true });
			const ref = nextNumber(dir);
			const name = `${String(ref).padStart(2, "0")}-${uniqueSlug(dir, slugify(ticket.title))}.md`;
			const doc: TaskIssueDoc = {
				header: [
					headerLine("Spec", ticket.plan),
					headerLine("Task", ticket.task),
					headerLine("Wave", ticket.wave === null ? "" : String(ticket.wave)),
				],
				body: bodyLines(ticket.body),
				comments: [],
			};
			if (ticket.labels !== undefined && ticket.labels.length > 0) {
				doc.header.push(headerLine("Labels", ticket.labels.join(", ")));
			}
			doc.header.push(headerLine("Status", "open"), headerLine("Assignee", ""));
			if (ticket.state !== undefined) {
				doc.header.push(headerLine("State", triageName(input.labels, "state", ticket.state)));
			}
			if (blockers.length > 0) setBlockedBy(doc, blockers);
			const file = path.join(dir, name);
			// The store refuses to follow a symlink at a file it creates: the name
			// was just chosen from nextNumber, so a symlink planted under it is a
			// refusal, and the exclusive write makes any other pre-planted file a
			// loud failure, never a follow.
			if (lstatKind(file) === "symlink") {
				throw new TrackerError(
					`publishTaskIssue: ${file} is a symlink; the local tracker store refuses to write through one`,
					2,
				);
			}
			writeFileSync(file, renderDoc(doc), { flag: "wx" });
			return ref;
		},

		async addEdge(child, blocker) {
			update("addEdge", child, (doc) => setBlockedBy(doc, [...blockersOf(doc.body), blocker]));
		},

		async close(ref, comment, evidence) {
			update("close", ref, (doc) => {
				setHeader(doc, "Status", "closed");
				appendComment(doc, comment, evidence);
			});
		},

		async block(ref, reason) {
			update("block", ref, (doc) => {
				setHeader(doc, "Status", "gap");
				setGap(doc, reason);
				appendComment(doc, reason);
			});
		},

		/**
		 * Sets the `State:` and/or `Category:` header lines to the resolved
		 * name of the requested role: a file without the line gains it after
		 * the existing keys, a file with one has its value replaced in place
		 * (the header holds exactly one of each). An empty change reads and
		 * writes nothing. Under `refuse`, a header holding another resolved
		 * name of a requested group throws instead of writing.
		 */
		async applyState(ref, change, onConflict = "replace") {
			if (change.state === undefined && change.category === undefined) return;
			const state =
				change.state === undefined ? undefined : triageName(input.labels, "state", change.state);
			const category =
				change.category === undefined
					? undefined
					: triageName(input.labels, "category", change.category);
			update("applyState", ref, (doc) => {
				if (onConflict === "refuse") {
					refuseConflict(ref, doc.header, "State", state);
					refuseConflict(ref, doc.header, "Category", category);
				}
				if (state !== undefined) setHeader(doc, "State", state);
				if (category !== undefined) setHeader(doc, "Category", category);
			});
		},

		async comment(ref, text) {
			update("comment", ref, (doc) => appendComment(doc, text));
		},

		/**
		 * Replaces the body block of ref 0's spec file, or of the ticket file
		 * another ref resolves to, with `body`: the header block survives the
		 * parse/render round-trip untouched, and a body identical after CRLF
		 * and CR go to LF (trailing blank lines dropped) writes nothing, so a
		 * rerun on an unchanged body returns false. The fact lines a ticket
		 * body carried — the edge and gap records — stay behind the new body.
		 */
		async updateBody(ref, body) {
			const dir = writableDir("updateBody");
			const file =
				ref === 0 ? path.join(dir, ISSUE_FILE_NAME) : path.join(dir, taskIssueName(dir, ref));
			let text: string;
			try {
				text = readFileSync(file, "utf8");
			} catch (error) {
				if (!hasCode(error, "ENOENT")) throw error;
				throw new TrackerError(`no local spec under ${dir}`, 1);
			}
			const doc = parseDoc(text);
			const next = trimTrailingBlanks(body.replace(/\r\n?/g, "\n").split("\n"));
			if (doc.body.join("\n") === next.join("\n")) return false;
			const blockers = blockersOf(doc.body);
			const gap = doc.body.find((line) => line.startsWith(GAP));
			doc.body = next;
			if (blockers.length > 0) setBlockedBy(doc, blockers);
			if (gap !== undefined) setGap(doc, gap.slice(GAP.length).trim());
			writeFileSync(file, renderDoc(doc));
			return true;
		},

		async listTaskIssues() {
			const tickets: TaskIssue[] = [];
			for (const dir of planDirs()) readTaskIssues(dir, tickets);
			tickets.sort((a, b) => byString(a.plan, b.plan) || a.ref - b.ref);
			return tickets;
		},

		/** The body block of ref 0's spec file, or of the ticket file another ref resolves to, fact lines included. */
		async readBody(ref) {
			const dir = writableDir("readBody");
			const file =
				ref === 0 ? path.join(dir, ISSUE_FILE_NAME) : path.join(dir, taskIssueName(dir, ref));
			let text: string;
			try {
				text = readFileSync(file, "utf8");
			} catch (error) {
				if (!hasCode(error, "ENOENT")) throw error;
				throw new TrackerError(
					ref === 0 ? `no local spec under ${dir}` : `no local task issue #${ref} under ${dir}`,
					1,
				);
			}
			return parseDoc(text).body.join("\n");
		},

		async listAttention() {
			const items: AttentionItem[] = [];
			for (const dir of planDirs()) readAttention(input.labels, dir, items);
			items.sort((a, b) => byString(a.createdAt, b.createdAt) || a.ref - b.ref);
			return items;
		},

		async claim(ref, who) {
			update("claim", ref, (doc) => setHeader(doc, "Assignee", who));
		},

		dispose() {},
	};
}

/** A stem is one directory name under the store: never empty, ".", or "..", and never holding "/", "\\", or a NUL, so it can neither escape the store nor alias it. */
export function validateStem(stem: string): string {
	if (stem === "" || stem === "." || stem === ".." || SEPARATOR_OR_NUL_RE.test(stem)) {
		throw new TrackerError(
			`invalid plan stem ${JSON.stringify(stem)}: a stem is one directory name under the store, so it is not empty, not "." or "..", and holds no "/", "\\", or NUL`,
			2,
		);
	}
	return stem;
}

/**
 * What `lstatSync` says about a store component: a symbolic link, a
 * directory of its own, or neither (a file, or nothing: a missing component
 * and one whose parent is not a directory both read as absent). Any other
 * failure is that failure.
 */
function lstatKind(component: string): "symlink" | "directory" | "other" {
	try {
		const stats = lstatSync(component);
		if (stats.isSymbolicLink()) return "symlink";
		return stats.isDirectory() ? "directory" : "other";
	} catch (error) {
		if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) {
			return "other";
		}
		throw error;
	}
}

/** A leading BOM and CRLF/CR endings go before the split, as parseSpec does for specs; every write renders LF. */
function parseDoc(text: string): TaskIssueDoc {
	const lines = text
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const headerEnd = lines.indexOf("");
	if (headerEnd === -1) return { header: lines, body: [], comments: [] };
	const rest = lines.slice(headerEnd + 1);
	const commentsAt = rest.indexOf(COMMENTS_HEADING);
	if (commentsAt === -1) {
		return { header: lines.slice(0, headerEnd), body: trimTrailingBlanks(rest), comments: [] };
	}
	const comments = rest.slice(commentsAt + 1);
	if (comments[0] === "") comments.shift();
	return {
		header: lines.slice(0, headerEnd),
		body: trimTrailingBlanks(rest.slice(0, commentsAt)),
		comments: trimTrailingBlanks(comments),
	};
}

function renderDoc(doc: TaskIssueDoc): string {
	const lines = [...doc.header, ""];
	if (doc.body.length > 0) lines.push(...doc.body, "");
	lines.push(COMMENTS_HEADING, "", ...doc.comments);
	return `${lines.join("\n")}\n`;
}

function trimTrailingBlanks(lines: string[]): string[] {
	const end = lines.findLastIndex((line) => line !== "");
	return end === -1 ? [] : lines.slice(0, end + 1);
}

/** `Key: value`, or bare `Key:` for an empty value; an empty header value reads as empty, never as a stray space. */
function headerLine(key: string, value: string): string {
	return value === "" ? `${key}:` : `${key}: ${value}`;
}

/** The labels a comma-joined `Labels:` header value names, each trimmed; an empty value names none. */
function splitLabels(value: string): string[] {
	return value
		.split(",")
		.map((label) => label.trim())
		.filter((label) => label !== "");
}

function headerValue(header: string[], key: string): string | undefined {
	const line = header.find((candidate) => candidate.startsWith(`${key}:`));
	return line === undefined ? undefined : afterColon(line, key);
}

function setHeader(doc: TaskIssueDoc, key: string, value: string): void {
	const index = doc.header.findIndex((candidate) => candidate.startsWith(`${key}:`));
	if (index === -1) doc.header.push(headerLine(key, value));
	else doc.header[index] = headerLine(key, value);
}

/**
 * Refuses a requested triage name whose header already holds another
 * resolved name of the same group, before anything is written: an absent or
 * empty header, or one that already holds the requested name, is no conflict.
 */
function refuseConflict(
	ref: Ref,
	header: string[],
	key: "State" | "Category",
	name: string | undefined,
): void {
	if (name === undefined) return;
	const current = headerValue(header, key);
	if (current === undefined || current === "" || current === name) return;
	throw new TrackerError(
		`issue #${ref} already carries ${current} — pass --force to replace it`,
		2,
	);
}

/** The value of a `Key: value` line, or "" when the body block has no such line. */
function bodyValue(body: string[], key: string): string {
	const line = body.find((candidate) => candidate.startsWith(`${key}:`));
	return line === undefined ? "" : afterColon(line, key);
}

/** The value after `Key:`, trimmed at both ends: `Status: closed ` reads closed and `Assignee:  Ada` reads Ada. */
function afterColon(line: string, key: string): string {
	return line.slice(key.length + 1).trim();
}

function nonEmpty(value: string | undefined): string | null {
	return value === undefined || value === "" ? null : value;
}

/** `Wave:` as a number, or null when empty or not an integer. */
function parseWave(value: string | undefined): number | null {
	return value !== undefined && /^-?\d+$/.test(value) ? Number(value) : null;
}

/**
 * The refs of the `Blocked by:` line in written order: each comma-separated
 * item that opens with `#<n>` or a bare `<n>` followed by a space, a
 * parenthesis, or the end. A note after a ref (`#1 (needs review)`) stays a
 * note and a number inside a note is never a ref; empty when the line is absent.
 */
function blockersOf(body: string[]): Ref[] {
	const line = body.find((candidate) => candidate.startsWith(BLOCKED_BY));
	if (line === undefined) return [];
	const refs: Ref[] = [];
	for (const item of line.slice(BLOCKED_BY.length).split(",")) {
		const match = /^#?(\d+)(?:$|[\s(])/.exec(item.trim());
		if (match?.[1] !== undefined) refs.push(Number(match[1]));
	}
	return refs;
}

/** Rewrites the line as `#n` refs, ascending and deduplicated; a bare ref or a parenthesized note a human wrote there goes. */
function setBlockedBy(doc: TaskIssueDoc, refs: Ref[]): void {
	const line = `${BLOCKED_BY} ${[...new Set(refs)]
		.sort((a, b) => a - b)
		.map((ref) => `#${ref}`)
		.join(", ")}`;
	const index = doc.body.findIndex((candidate) => candidate.startsWith(BLOCKED_BY));
	if (index === -1) appendFact(doc, line);
	else doc.body[index] = line;
}

function setGap(doc: TaskIssueDoc, reason: string): void {
	const line = `${GAP} ${reason}`;
	const index = doc.body.findIndex((candidate) => candidate.startsWith(GAP));
	if (index === -1) appendFact(doc, line);
	else doc.body[index] = line;
}

/**
 * A fact line as the last line of the body block. The facts sit behind one
 * blank line once the block carries any, so the published body above them
 * reads as it was written.
 */
function appendFact(doc: TaskIssueDoc, line: string): void {
	const hasFacts = doc.body.some(
		(candidate) => candidate.startsWith(BLOCKED_BY) || candidate.startsWith(GAP),
	);
	if (!hasFacts && doc.body.length > 0) doc.body.push("");
	doc.body.push(line);
}

/**
 * One dated bullet holding the text verbatim: a multi-line text continues
 * under the bullet with two spaces before every line, a blank one staying
 * blank. The evidence, when there is one, follows as an indented fenced block.
 */
function appendComment(doc: TaskIssueDoc, text: string, evidence?: string): void {
	const [first, ...rest] = text.replace(/\n+$/, "").split("\n");
	doc.comments.push(`- ${today()} ${first}`);
	doc.comments.push(...rest.map((line) => (line === "" ? "" : `  ${line}`)));
	if (evidence === undefined || evidence === "") return;
	doc.comments.push("", "  ```text", ...indent(evidence), "  ```");
}

/** The resolved name of a state or category role; anything else is a contract violation, not a store failure. */
function triageName(labels: ResolvedLabels, group: "state" | "category", role: string): string {
	const name = (labels[group] as Record<string, string>)[role];
	if (name === undefined) {
		throw new Error(
			`applyState: ${JSON.stringify(role)} is not a ${group} role of the resolved labels`,
		);
	}
	return name;
}

/** Evidence lines with two spaces before each; trailing newlines go, an empty line stays empty. */
function indent(text: string): string[] {
	return text
		.replace(/\n+$/, "")
		.split("\n")
		.map((line) => (line === "" ? "" : `  ${line}`));
}

/** Today's local date as `yyyy-mm-dd`: the people reading the store are in their own timezone. */
function today(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * One store file as the attention read model. The carried labels are the
 * `Labels:` header plus the `State:` line (the state names a label group,
 * so both join the same reading), the state roles map through the resolved
 * vocabulary, and the file's last write stands in for createdAt: the store
 * records no creation instant. `reporterActivity` is false by definition:
 * the `## Comments` log carries no authors and the headers no label-applied
 * time, so bucket three cannot be derived here. A closed file stays out,
 * matching the open-only issue list the GitHub backend reads.
 */
function readAttention(labels: ResolvedLabels, dir: string, out: AttentionItem[]): void {
	if (!existsSync(dir)) return;
	for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
		byString(a.name, b.name),
	)) {
		const match = TASK_ISSUE_FILE_RE.exec(entry.name);
		if (!entry.isFile() || match === null) continue;
		const file = path.join(dir, entry.name);
		const doc = parseDoc(readFileSync(file, "utf8"));
		if (headerValue(doc.header, "Status") === "closed") continue;
		const carried = splitLabels(headerValue(doc.header, "Labels") ?? "");
		const stateLine = headerValue(doc.header, "State");
		if (stateLine !== undefined && stateLine !== "") carried.push(stateLine);
		const state = attentionState(labels, carried);
		out.push({
			ref: Number(match[1]),
			title: bodyValue(doc.body, "Delivers"),
			labels: carried,
			stateRoles: state.roles,
			conflict: state.conflict,
			createdAt: new Date(statSync(file).mtimeMs).toISOString(),
			authorAssociation: null,
			isPr: false,
			reporterActivity: false,
		});
	}
}

/** The body's lines with its closing newline dropped, so renderDoc can add exactly one back. */
/**
 * The ticket body as the file's body block: the header lines the file
 * header already carries (`Spec:`, `Task:`, `Wave:`, in that order at the
 * top of every body `ticketBody` and `decisionTicketBody` write) and the
 * blank line after them are dropped, so the block opens on `Delivers:`.
 */
function bodyLines(body: string): string[] {
	const lines = body.replace(/\r\n?/g, "\n").split("\n");
	while (/^(?:Spec|Plan|Task|Wave):/.test(lines[0] ?? "x")) lines.shift();
	if (lines[0] === "") lines.shift();
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

/** Lowercase title with every run of non-alphanumerics as one `-`, cut to length, `task` when nothing is left. */
function slugify(title: string): string {
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, MAX_SLUG_LENGTH)
		.replace(/-+$/, "");
	return slug === "" ? "task" : slug;
}

function byString(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
