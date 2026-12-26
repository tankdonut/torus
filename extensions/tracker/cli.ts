/**
 * torus tracker — the command line behind `skills/torus-publish/bin/publish.mjs`.
 *
 * `main` parses one invocation, resolves the backend for the repository
 * (`resolveTrackerConfig`: GitHub through `gh`, local markdown under
 * `<repo>/docs/issues/`, or off), and runs one subcommand against it:
 *
 * | Command | Options | Does |
 * |---|---|---|
 * | `init` | none | ensures the labels; writes the pointer `docs/agents/tracker.md` when the repository lacks it; prints the kind, the repo, and the count |
 * | `publish-spec` | `--spec <file>` | lints the plan and publishes it as the spec |
 * | `publish-tasks` | `--spec <file>` | lints, ensures the spec, publishes every wave task the tracker lacks, each under the kind label and the ready-for-agent state |
 * | `publish-decisions` | `--roadmap <file>` | lints the roadmap and projects it: the spec under the decision label, one labelled task issue per planned or in-flight item, the `Depends` edges, and the retirement of an item that left those statuses |
 * | `frontier` | `[--spec <file> \| --stem <name>]` | lists the open, unclaimed, unblocked task issues, per plan |
 * | `attention` | `[--age <days>]` | lists the triage buckets, each oldest first: the raw issues with no state label, the needs-triage ones, the needs-info ones whose reporter spoke after the label went on, and the two-state conflicts as their own section; PRs are tagged and only external ones listed |
 * | `labels` | none | prints the resolved label vocabulary, one `group role label` line per role: the mapping every query and `state` call uses |
 * | `edge` | `--task <id> --blocked-by <id>` | makes one task issue wait on another |
 * | `close` | `--task <id> [--evidence-file <path>]` | closes a task issue with a dated `Done:` comment and a file as evidence |
 * | `block` | `--task <id> [--reason <text>]` | marks a task issue a gap |
 * | `claim` | `--task <id> [--as <login>]` | assigns a task issue |
 * | `state` | `--state <name> [--category <name>]`, with `--issue <n>` or the task issue form | sets one issue's triage state and/or category |
 * | `brief` | `--evidence-file <path>`, with `--issue <n>` or the task issue form | posts the file as one comment under the AI disclaimer |
 * | `sync` | `--spec <file>` | pushes the spec's checkbox state onto its task issues |
 *
 * A command names its plan by `--stem <name>` or by `--spec <file>`, whose
 * basename without `.md` is the stem; a roadmap is named by `--roadmap
 * <file>`, whose basename is the stem the same way. Only the four publishing
 * commands read the file, so every other command works from the tracker
 * alone. `--cwd <dir>` is the repository the config, git, and the local store
 * read (the invoking directory by default); `--spec`, `--roadmap`, and
 * `--evidence-file` resolve against the invoking directory, never against
 * `--cwd`.
 *
 * `publish-decisions` projects an initiative file the way `publish-tasks`
 * projects a plan, under the decision labels: the spec and the task issue of each
 * planned or in-flight item wear `labels.decision.decision` (a typed item's
 * task issue its type's label as well), so the stem is a claim surface like a
 * plan's. Lanes are never projected: a task issue is open or closed as its item's
 * status says, and the initiative file stays the source, so no `sync` reads
 * an initiative.
 *
 * The stem is the initiative file's basename without `.md`, so two
 * initiatives in one repository get distinct stems unless they are named
 * alike. Before any write, a projection refuses (exit 2) a stem whose held
 * task issues deliver another initiative's items, naming the first task issue that
 * does and both titles.
 *
 * `main` returns the exit status and writes through the injected sinks:
 * nothing here reads the stdio streams or exits. A TrackerError becomes its
 * exitCode with `tracker: <message>`, then the `gh` argv that failed and its
 * captured stderr. A plan that fails the lint prints one
 * `<plan>:<line>: <message>` line per violation and exits 2; an initiative
 * file that fails its lint is one error (exit 2) carrying the same line per
 * violation.
 * A publish-tasks that fails once the tracker phase began adds one line
 * saying the rerun resumes, and so does a publish-decisions that fails there.
 * Anything else exits 1.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { hasCode, hasSymlinkInPath } from "../fsutil.ts";
import type { ParsedSpec } from "../specgrammar.ts";
import { lintSpec, parseSpec, taskBlockers } from "../specgrammar.ts";
import type { TrackerConfig } from "./config.ts";
import { resolveTrackerConfig } from "./config.ts";
import type {
	AttentionItem,
	Ref,
	SpecInput,
	TaskIssue,
	TrackerBackend,
	TriageChange,
} from "./core.ts";
import {
	computeFrontier,
	decisionSpecBody,
	decisionTicketBody,
	gapReason,
	redactPathLines,
	specBody,
	specLint,
	taskIssueBody,
	taskLint,
} from "./core.ts";
import { TrackerError } from "./errors.ts";
import type { RunGh } from "./github.ts";
import {
	assertDecisionLimits,
	assertPublishLimits,
	createGithubBackend,
	defaultRunGh,
} from "./github.ts";
import type { ResolvedLabels } from "./labels.ts";
import { LABEL_VOCABULARY, LEGACY_TICKET_LABEL } from "./labels.ts";
import { createLocalBackend, validateStem } from "./local.ts";
import type { Roadmap, RoadmapItem } from "./roadmap.ts";
import { parseRoadmap } from "./roadmap.ts";

export interface CliIo {
	/** The invoking working directory: `--spec`, `--roadmap`, and `--evidence-file` resolve against it. */
	cwd: string;
	stdout: (s: string) => void;
	stderr: (s: string) => void;
}

const OPTIONS = {
	/** The spec file; `plan` is the retired spelling, read as an alias. */
	spec: { type: "string" },
	plan: { type: "string" },
	roadmap: { type: "string" },
	stem: { type: "string" },
	task: { type: "string" },
	"blocked-by": { type: "string" },
	"evidence-file": { type: "string" },
	reason: { type: "string" },
	as: { type: "string" },
	state: { type: "string" },
	category: { type: "string" },
	force: { type: "boolean" },
	issue: { type: "string" },
	age: { type: "string" },
	cwd: { type: "string" },
} as const;

interface Values {
	spec?: string;
	/** Retired spelling of `spec`, accepted as an alias. */
	plan?: string;
	roadmap?: string;
	stem?: string;
	task?: string;
	"blocked-by"?: string;
	"evidence-file"?: string;
	reason?: string;
	as?: string;
	state?: string;
	category?: string;
	force?: boolean;
	issue?: string;
	age?: string;
	cwd?: string;
}

const USAGE = {
	init: "publish init [--cwd <dir>]",
	"publish-spec": "publish publish-spec --spec <file> [--cwd <dir>]",
	"publish-tasks": "publish publish-tasks --spec <file> [--cwd <dir>]",
	"publish-decisions": "publish publish-decisions --roadmap <file> [--cwd <dir>]",
	frontier: "publish frontier [--spec <file> | --stem <name>] [--cwd <dir>]",
	attention: "publish attention [--age <days>] [--cwd <dir>]",
	labels: "publish labels [--cwd <dir>]",
	edge: "publish edge (--spec <file> | --stem <name>) --task <id> --blocked-by <id> [--cwd <dir>]",
	close:
		"publish close (--spec <file> | --stem <name>) --task <id> [--evidence-file <path>] [--cwd <dir>]",
	block:
		"publish block (--spec <file> | --stem <name>) --task <id> [--reason <text>] [--cwd <dir>]",
	claim: "publish claim (--spec <file> | --stem <name>) --task <id> [--as <login>] [--cwd <dir>]",
	state:
		"publish state (--issue <n> | (--spec <file> | --stem <name>) --task <id>) --state <name> [--category <name>] [--force] [--cwd <dir>]",
	brief:
		"publish brief (--issue <n> | (--spec <file> | --stem <name>) --task <id>) --evidence-file <path> [--cwd <dir>]",
	sync: "publish sync --spec <file> [--cwd <dir>]",
} as const;

type Command = keyof typeof USAGE;
type PlanCommand = "publish-spec" | "publish-tasks" | "sync";
type TaskIssueCommand = "edge" | "close" | "block" | "claim";

const COMMANDS_USAGE = `usage: publish <${Object.keys(USAGE).join(" | ")}> ...`;

/** One validated invocation. `repo` is the resolved `--cwd`; `stem` is the plan every task issue names, null when the command reads every plan; the triage commands carry a `target` instead. */
type Invocation =
	| { command: "init"; repo: string; stem: null }
	| { command: "frontier"; repo: string; stem: string | null }
	| { command: "attention"; repo: string; stem: null; age: number | undefined }
	| { command: "labels"; repo: string; stem: null }
	| { command: "publish-spec"; repo: string; stem: string; specFile: string }
	| { command: "publish-tasks"; repo: string; stem: string; specFile: string }
	| { command: "publish-decisions"; repo: string; stem: string; roadmapFile: string }
	| { command: "sync"; repo: string; stem: string; specFile: string }
	| { command: "edge"; repo: string; stem: string; task: string; blockedBy: string }
	| { command: "close"; repo: string; stem: string; task: string; evidenceFile: string | undefined }
	| { command: "block"; repo: string; stem: string; task: string; reason: string | undefined }
	| { command: "claim"; repo: string; stem: string; task: string; as: string | undefined }
	| {
			command: "state";
			repo: string;
			target: Target;
			state: string;
			category?: string;
			force: boolean;
	  }
	| { command: "brief"; repo: string; target: Target; evidenceFile: string };

/** What a `state` or `brief` invocation addresses: a raw issue or PR number, or one published task issue. */
type Target =
	{ kind: "issue"; number: number } | { kind: "task-issue"; stem: string; task: string };

/** The commands that read the spec file; `specFile` is as written on the command line and resolves against the invoking directory, as `publish-decisions` reads its `roadmapFile`. */
type SpecInvocation = Extract<Invocation, { specFile: string }>;
type PublishInvocation = Extract<SpecInvocation, { command: "publish-spec" | "publish-tasks" }>;
type Of<C extends Command> = Extract<Invocation, { command: C }>;
interface PlanShape<C extends PlanCommand> {
	command: C;
	repo: string;
	stem: string;
	specFile: string;
}
interface TaskIssueShape<C extends TaskIssueCommand> {
	command: C;
	repo: string;
	stem: string;
	task: string;
}

/** The reason `block` records when nobody gave one; a plan row's gap has its own reason (`gapReason`). */
const NO_REASON = "gap closed, no reason recorded";

/**
 * The last stderr line of a publish-tasks or a publish-decisions that
 * failed inside the tracker phase with exit 1: the command is safe to rerun.
 * The tracker is read before the first write, so a rerun reuses every task issue
 * it already holds instead of creating it twice, and restates the parent and
 * blockers of one whose create landed without them.
 */
function resumeHint(command: "publish-tasks" | "publish-decisions"): string {
	return `rerun ${command} to resume: task issues the tracker already holds are reused, and one missing its parent or blockers has them restated`;
}

/** Variables a git hook or a worktree session leaves behind that would redirect a git lookup to another repository. */
const GIT_REDIRECTS = ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"] as const;

/**
 * The backend plus the one fact `TrackerBackend` cannot report: `publishSpec`
 * returns the same ref for a spec it created and for one it found, and
 * publish-tasks prints the spec line only for a created one. So the CLI
 * looks itself: the local store keeps a plan's spec at
 * `<repo>/docs/issues/<stem>/issue.md`, and on GitHub the runner the CLI
 * injects counts the `issue create` calls.
 */
interface Tracker {
	backend: TrackerBackend;
	publishSpec(spec: SpecInput): Promise<{ ref: Ref; created: boolean }>;
}

interface Context {
	io: CliIo;
	config: TrackerConfig;
	/** Builds the backend for the command; `main` disposes it before returning. */
	open(plan?: ParsedSpec): Tracker;
}

export async function main(args: string[], io: CliIo): Promise<number> {
	const held: { backend: TrackerBackend | null } = { backend: null };
	let status: number;
	try {
		status = await run(args, io, held);
	} catch (error) {
		status = report(error, io);
	} finally {
		held.backend?.dispose();
	}
	return status;
}

/** The exit status of one invocation whose failures are not yet reported; the backend it builds lands in `held` for `main` to dispose. */
async function run(
	args: string[],
	io: CliIo,
	held: { backend: TrackerBackend | null },
): Promise<number> {
	const invocation = parseInvocation(args, io);
	if (invocation === undefined) return 2;
	const config = await resolveTrackerConfig({ cwd: invocation.repo, stderr: io.stderr });
	if (config.kind === "off") {
		io.stdout("tracker: off\n");
		return 0;
	}
	const spacingMs = config.kind === "github" ? spacingOverride() : undefined;
	/** The stem the invocation scopes to: the plan and task issue commands name one, and a triage command's task issue target does. */
	const stem =
		"stem" in invocation
			? invocation.stem
			: invocation.target.kind === "task-issue"
				? invocation.target.stem
				: null;
	if (stem !== null) validateStem(stem);
	const ctx: Context = {
		io,
		config,
		open: (plan) => {
			const tracker = buildTracker(config, invocation.repo, stem, plan, spacingMs);
			held.backend = tracker.backend;
			return tracker;
		},
	};
	switch (invocation.command) {
		case "init":
			return await init(ctx, invocation);
		case "publish-spec":
			return await publishSpec(ctx, invocation);
		case "publish-tasks":
			return await publishTasks(ctx, invocation);
		case "publish-decisions":
			return await publishDecisions(ctx, invocation);
		case "sync":
			return await sync(ctx, invocation);
		case "frontier":
			return await frontier(ctx, invocation.stem);
		case "attention":
			return await attention(ctx, invocation.age);
		case "labels":
			return await labels(ctx);
		case "edge":
			return await edge(ctx, invocation);
		case "close":
			return await close(ctx, invocation);
		case "block":
			return await block(ctx, invocation);
		case "claim":
			return await claim(ctx, invocation);
		case "state":
			return await state(ctx, invocation);
		case "brief":
			return await brief(ctx, invocation);
	}
}

/**
 * The invocation `args` spell, or undefined after the one-line reason reached
 * `io.stderr`: a flag `parseArgs` refuses, an unknown command, or a flag the
 * command cannot run without.
 */
function parseInvocation(args: string[], io: CliIo): Invocation | undefined {
	let parsed: ReturnType<typeof parseArgs>;
	try {
		parsed = parseArgs({ args, options: OPTIONS, strict: true, allowPositionals: true });
	} catch (error) {
		io.stderr(`tracker: ${describe(error)}\n${COMMANDS_USAGE}\n`);
		return undefined;
	}
	const [rawName, ...extra] = parsed.positionals;
	// `publish-tickets` is the retired spelling of `publish-tasks`; it runs identically.
	const name = rawName === "publish-tickets" ? "publish-tasks" : rawName;
	if (name === undefined || !isCommand(name)) {
		const shown = name === undefined ? "(none given)" : JSON.stringify(name);
		io.stderr(`tracker: unknown command ${shown}\n${COMMANDS_USAGE}\n`);
		return undefined;
	}
	if (extra.length > 0) {
		io.stderr(`tracker: unexpected argument ${JSON.stringify(extra[0])}\n${COMMANDS_USAGE}\n`);
		return undefined;
	}
	const values: Values = parsed.values;
	const repo = values.cwd === undefined ? io.cwd : path.resolve(io.cwd, values.cwd);
	const specFile = values.spec ?? values.plan;
	const fromPlan = specFile === undefined ? undefined : stemOf(specFile);
	const hint = (missing: string): undefined => {
		io.stderr(`usage: ${USAGE[name]} (${missing} is missing)\n`);
		return undefined;
	};

	switch (name) {
		case "init":
			return { command: name, repo, stem: null };
		case "frontier":
			return { command: name, repo, stem: values.stem ?? fromPlan ?? null };
		case "attention": {
			if (values.age === undefined) return { command: name, repo, stem: null, age: undefined };
			if (!/^\d+$/.test(values.age)) {
				io.stderr(`usage: ${USAGE.attention} (--age <days> must be a whole number of days)\n`);
				return undefined;
			}
			return { command: name, repo, stem: null, age: Number(values.age) };
		}
		case "labels":
			return { command: name, repo, stem: null };
		case "publish-spec":
			return planInvocation(name, values, specFile, repo, hint);
		case "publish-tasks":
			return planInvocation(name, values, specFile, repo, hint);
		case "publish-decisions": {
			const roadmapFile = values.roadmap;
			if (roadmapFile === undefined) return hint("--roadmap <file>");
			return { command: name, repo, stem: stemOf(roadmapFile), roadmapFile };
		}
		case "sync":
			return planInvocation(name, values, specFile, repo, hint);
		case "edge": {
			const ticket = ticketInvocation(name, values, fromPlan, repo, hint);
			if (ticket === undefined) return undefined;
			const blockedBy = values["blocked-by"];
			return blockedBy === undefined ? hint("--blocked-by <id>") : { ...ticket, blockedBy };
		}
		case "close": {
			const ticket = ticketInvocation(name, values, fromPlan, repo, hint);
			return ticket === undefined
				? undefined
				: { ...ticket, evidenceFile: values["evidence-file"] };
		}
		case "block": {
			const ticket = ticketInvocation(name, values, fromPlan, repo, hint);
			return ticket === undefined ? undefined : { ...ticket, reason: values.reason };
		}
		case "claim": {
			const ticket = ticketInvocation(name, values, fromPlan, repo, hint);
			return ticket === undefined ? undefined : { ...ticket, as: values.as };
		}
		case "state":
		case "brief": {
			const target = targetOf(name, values, fromPlan, io, hint);
			if (target === undefined) return undefined;
			if (name === "state") {
				if (values.state === undefined) return hint("--state <name>");
				return {
					command: name,
					repo,
					target,
					state: values.state,
					category: values.category,
					force: values.force === true,
				};
			}
			if (values["evidence-file"] === undefined) return hint("--evidence-file <path>");
			return { command: name, repo, target, evidenceFile: values["evidence-file"] };
		}
	}
}

function isCommand(name: string): name is Command {
	return Object.hasOwn(USAGE, name);
}

function stemOf(specFile: string): string {
	const base = path.basename(specFile);
	return base.endsWith(".md") ? base.slice(0, -".md".length) : base;
}

/** The invocation of a command that reads the plan file, or undefined after the `--spec` hint was printed. */
function planInvocation<C extends PlanCommand>(
	command: C,
	values: Values,
	specFile: string | undefined,
	repo: string,
	hint: (missing: string) => undefined,
): PlanShape<C> | undefined {
	if (specFile === undefined) return hint("--spec <file>");
	return { command, repo, stem: values.stem ?? stemOf(specFile), specFile };
}

/**
 * The part every one-task-issue command shares once its required flags are
 * present: the stem (`--stem`, or the plan file's) and `--task`. Undefined
 * after the missing flag's hint was printed through `hint`.
 */
function ticketInvocation<C extends TaskIssueCommand>(
	command: C,
	values: Values,
	fromPlan: string | undefined,
	repo: string,
	hint: (missing: string) => undefined,
): TaskIssueShape<C> | undefined {
	const stem = values.stem ?? fromPlan;
	if (stem === undefined) return hint("--spec <file> or --stem <name>");
	const task = values.task;
	if (task === undefined) return hint("--task <id>");
	return { command, repo, stem, task };
}

/**
 * The issue a `state` or `brief` invocation addresses: `--issue <n>`, or the
 * task issue form (`--stem` or `--spec` plus `--task`). Undefined after the
 * reason reached stderr: the two forms mixed, a non-numeric `--issue`, or a
 * missing piece of the task issue form.
 */
function targetOf(
	command: "state" | "brief",
	values: Values,
	fromPlan: string | undefined,
	io: CliIo,
	hint: (missing: string) => undefined,
): Target | undefined {
	const issue = values.issue;
	const ticketForm =
		values.task !== undefined ||
		values.stem !== undefined ||
		values.spec !== undefined ||
		values.plan !== undefined ||
		fromPlan !== undefined;
	if (issue !== undefined && ticketForm) {
		return hint("--issue <n> or the task issue form, not both");
	}
	if (issue !== undefined) {
		if (!/^\d+$/.test(issue)) {
			io.stderr(
				`tracker: --issue must be an issue number, not ${JSON.stringify(issue)}\nusage: ${USAGE[command]}\n`,
			);
			return undefined;
		}
		return { kind: "issue", number: Number(issue) };
	}
	const stem = values.stem ?? fromPlan;
	if (stem === undefined) return hint("--issue <n> or (--spec <file> | --stem <name>) --task <id>");
	const task = values.task;
	if (task === undefined) return hint("--task <id>");
	return { kind: "task-issue", stem, task };
}

function report(error: unknown, io: CliIo): number {
	if (error instanceof TrackerError) {
		io.stderr(`tracker: ${error.message}\n`);
		if (error.argv !== undefined) io.stderr(`gh ${error.argv.join(" ")}\n`);
		if (error.stderr !== undefined) io.stderr(error.stderr);
		return error.exitCode;
	}
	io.stderr(`tracker: ${describe(error)}\n`);
	return 1;
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * `TORUS_TRACKER_SPACING_MS` pins the wait between two GitHub writes when
 * set, in whole milliseconds: the built-in spacing is a real one-second
 * pause for GitHub's content-creation rate limit, which a stand-in `gh`
 * does not need. Unset keeps the backend's own spacing; anything but a
 * whole number of milliseconds, 0 or more, is refused (exit 2) before the
 * command prints or calls gh.
 */
function spacingOverride(): number | undefined {
	const raw = process.env["TORUS_TRACKER_SPACING_MS"];
	if (raw === undefined) return undefined;
	const ms = Number(raw);
	if (!Number.isInteger(ms) || ms < 0) {
		throw new TrackerError(
			`TORUS_TRACKER_SPACING_MS must be a whole number of milliseconds, 0 or more; got ${JSON.stringify(raw)}`,
			2,
		);
	}
	return ms;
}

/**
 * The backend for the resolved config. The stem is null for the commands
 * that need none: `init`, or `frontier` with no plan named; `spacingMs` is
 * the environment's pin, undefined for the backend's own.
 */
function buildTracker(
	config: TrackerConfig,
	repo: string,
	stem: string | null,
	plan: ParsedSpec | undefined,
	spacingMs: number | undefined,
): Tracker {
	if (config.kind === "github") {
		if (config.repo === null)
			throw new Error("tracker kind is github but the config carries no repo");
		const created = { issues: 0 };
		const backend = createGithubBackend({
			repo: config.repo,
			labels: config.labels,
			plan,
			runGh: countingGh(created),
			spacingMs,
		});
		return {
			backend,
			async publishSpec(spec) {
				const before = created.issues;
				const ref = await backend.publishSpec(spec);
				return { ref, created: created.issues > before };
			},
		};
	}
	const backend = createLocalBackend({
		cwd: repo,
		stem,
		labels: config.labels,
		issuesPath: config.issuesPath,
	});
	return {
		backend,
		async publishSpec(spec) {
			const file = stem === null ? null : path.join(repo, config.issuesPath, stem, "issue.md");
			const existed = file !== null && existsSync(file);
			const ref = await backend.publishSpec(spec);
			return { ref, created: !existed };
		},
	};
}

/**
 * The backend's default runner, wrapped to count `issue create` calls: the
 * backend takes an injected runner and the CLI observes its writes through
 * the same detached-child spawn, cap included.
 */
function countingGh(created: { issues: number }): RunGh {
	return async (args) => {
		if (args[0] === "issue" && args[1] === "create") created.issues += 1;
		return defaultRunGh(args);
	};
}

async function init({ config, io, open }: Context, inv: Of<"init">): Promise<number> {
	io.stdout(`kind ${config.kind}\n`);
	if (config.repo !== null) io.stdout(`repo ${config.repo}\n`);
	const labels = [
		...Object.values(config.labels.kind),
		...Object.values(config.labels.execution),
		...Object.values(config.labels.state),
		...Object.values(config.labels.category),
		...Object.values(config.labels.decision),
	];
	const unique = [...new Set(labels)];
	await open().backend.ensureLabels(unique);
	// ensureLabels ends with every requested label in place; the local backend keeps no labels.
	io.stdout(`labels ensured ${config.kind === "github" ? unique.length : 0}\n`);
	writeTrackerPointer(inv.repo, config, io);
	return 0;
}

/** The tracker pointer `init` leaves under a repository: a file for agents to read first, where the torus-triage skill expects it. */
const POINTER_PATH = "docs/agents/tracker.md";

/**
 * Leave the pointer in `repo` when the repository lacks it. A file that
 * exists stays byte-identical, whoever wrote it: the pointer is a starting
 * point for the repository's own conventions. `init` says nothing about the
 * pointer on success, so its stdout stays the kind, the repo, and the count
 * the skills read. A write that fails — a read-only checkout, a `docs` that
 * is a file, or a symbolic link anywhere on the pointer's path, which would
 * land the write outside the repository — warns once on stderr and `init`
 * still exits 0: the labels are in place, and nothing depends on the pointer.
 */
function writeTrackerPointer(repo: string, config: TrackerConfig, io: CliIo): void {
	const file = path.join(repo, POINTER_PATH);
	if (existsSync(file)) return;
	const warn = (message: string) =>
		io.stderr(`tracker: could not write ${POINTER_PATH}: ${message}\n`);
	if (hasSymlinkInPath(file)) {
		warn(`${POINTER_PATH} is a symbolic link — refused`);
		return;
	}
	try {
		mkdirSync(path.dirname(file), { recursive: true });
	} catch (error) {
		warn(describe(error));
		return;
	}
	try {
		// "wx" creates only an absent file: one that a concurrent init wrote first stays as it is.
		writeFileSync(file, trackerPointer(config), { flag: "wx" });
	} catch (error) {
		if (!hasCode(error, "EEXIST")) warn(describe(error));
	}
}

/**
 * The text of the pointer, from the resolved config: what the tracker is
 * here and on which backend, where the label vocabulary lives (a copy of it
 * never lands here), who decides scope, the conventions, the two skills to
 * start from, and the `AGENTS.md` reference that lets a harness find all
 * of it.
 */
function trackerPointer(config: TrackerConfig): string {
	const github = config.kind === "github";
	return [
		"# Tracker",
		"",
		github
			? "The tracker projects torus specs onto this repository's GitHub issues: one spec issue per spec, one task issue per wave task. Raw issues and external pull requests go through triage on the same tracker."
			: `The tracker keeps torus specs as committed markdown under \`${config.issuesPath}/\`: one spec issue per spec, one task issue per wave task. Triage applies to those task issues; the store holds no raw issues.`,
		"",
		"This file points at the backend, the label vocabulary, and the conventions without copying any of them. `init` wrote it and leaves it alone from then on, so edit it freely.",
		"",
		"## Backend",
		"",
		github
			? `Kind \`github\`: \`${config.repo ?? "the GitHub repository"}\` on GitHub, through \`gh\`.`
			: `Kind \`local\`: committed markdown under \`${config.issuesPath}/\`. Commit the directory with the work.`,
		"",
		"## Locations",
		"",
		github
			? `The initiative files live at \`${config.initiativesPath}/<slug>.md\` (\`initiatives.path\` in the torus config), committed with the work they direct.`
			: `The store lives at \`${config.issuesPath}/\` (\`tracker.issuesPath\` in the torus config): one directory per spec stem, committed with the work. The initiative files live at \`${config.initiativesPath}/<slug>.md\` (\`initiatives.path\`), committed with the work they direct.`,
		"",
		"## Label vocabulary",
		"",
		"This file lists no labels: a table here would go stale the moment `tracker.labels` renamed a role. The vocabulary in use is one command away:",
		"",
		"```sh",
		`node <skill dir of torus-publish>/bin/publish.mjs --cwd <repo> labels`,
		"```",
		"",
		"The CLI is `skills/torus-publish/bin/publish.mjs` (`<skill dir of torus-publish>` above is its directory, wherever the harness installed the skill). The command prints one `group role label` line per role, the mapping every query and every `state` call uses, resolved from the torus config exactly as the CLI resolves it.",
		github
			? "`init` from the same CLI creates every label the repository lacks, so the repository's own labels are the vocabulary in use."
			: "The local store keeps no labels: the `State:` and `Category:` lines of each task issue file carry these names.",
		"- Read `skills/torus-publish/SKILL.md` for what each role means.",
		"",
		"`tracker.labels` in the torus config renames a role per repository, so resolve the vocabulary before you query by label.",
		"",
		"## Scope",
		"",
		"The `torus-triage` skill decides what enters the tracker's triage flow. It holds every request against the scope bar, `docs/SCOPE.md` (what this project accepts and what it does not, in a few lines; write it when the repository lacks one), and it consults `docs/out-of-scope/`, the records of rejected requests, before it recommends.",
		"",
		"## Conventions",
		"",
		"- Refer to an issue by its title, so the reader learns what you mean without opening the tracker.",
		"- Open every AI comment with the disclaimer below. `brief` adds it for you.",
		"- Keep file paths and code snippets out of text bound for a task issue, because they go stale, and point at nothing that lives only in the spec file: a task issue is picked up without one. Write enumerated cases as a list and a command as a fenced block under the key, so the published section reads as markdown.",
		"- Work enters the tracker through one of two routes: the raw-issue route (triage applies a state and posts a brief), or the published-spec route (torus-spec writes the spec, publish projects it). A third route does not exist: an issue shaped like a task issue but carrying no `Spec:` and `Task:` lines is invisible to `frontier`, `claim`, `close`, and the triage buckets alike.",
		github
			? "- A kind label, the one publish applies per spec and per task issue, is publish output: never hand-apply one. Take a route instead: plan the work as a one-task mini-spec and publish it, or keep it a raw issue and brief it."
			: "- A task issue file exists only as publish output: never hand-write one outside the grammar. Route the work through torus-spec's one-task mini-spec and publish it, so the file carries the `Spec:` and `Task:` lines the machinery reads.",
		"",
		"The disclaimer:",
		"",
		"```text",
		BRIEF_DISCLAIMER,
		"```",
		"",
		"## Skills",
		"",
		"- `torus-triage` (`skills/torus-triage/SKILL.md`) is the entry point for triage.",
		"- `torus-publish` (`skills/torus-publish/SKILL.md`) holds the command reference.",
		"",
		"## Reference this file",
		"",
		"Reference this file from the repository's `AGENTS.md`, as the exact line `@docs/agents/tracker.md` on a line of its own under a suitable existing section. An agent harness that follows `AGENTS.md` conventions then finds the tracker workflow without torus-specific state.",
	]
		.join("\n")
		.concat("\n");
}

async function publishSpec({ io, open }: Context, inv: PublishInvocation): Promise<number> {
	const plan = lintedPlan(inv, io);
	if (plan === null) return 2;
	refuseOverLimits(plan);
	const { ref } = await open(plan).publishSpec(specOf(inv.stem, plan));
	io.stdout(`publish-spec ${inv.stem} -> #${ref}\n`);
	return 0;
}

async function publishTasks(
	{ config, io, open }: Context,
	inv: PublishInvocation,
): Promise<number> {
	const plan = lintedPlan(inv, io);
	if (plan === null) return 2;
	const ids = plan.waves.flatMap((wave) => wave.tasks.map((task) => task.id));
	const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
	if (repeated !== undefined) {
		throw new TrackerError(
			`task ${repeated} appears more than once in the spec; publish-tasks refuses`,
			1,
		);
	}
	refuseOverLimits(plan);
	const tracker = open(plan);
	try {
		await publishPlan(plan, tracker, inv.stem, config.kind === "github", io);
	} catch (error) {
		const status = report(error, io);
		io.stderr(`${resumeHint("publish-tasks")}\n`);
		return status;
	}
	return 0;
}

/**
 * `publish-decisions`: the lint and the publish limits refuse before the
 * tracker opens, then the projection runs. A failure (exit 1) once the
 * tracker phase began adds the resume line, as publish-tasks does; a
 * refusal there, a stem that names a spec published under another label or
 * whose tickets deliver another initiative's items (exit 2), stands alone,
 * since a rerun would be refused the same way.
 */
async function publishDecisions(
	{ config, io, open }: Context,
	inv: Of<"publish-decisions">,
): Promise<number> {
	const roadmap = lintedRoadmap(inv, io);
	// The same two limits a plan is held to, whatever the backend, so a local
	// store never comes to hold an initiative GitHub could not move to.
	assertDecisionLimits(roadmap.items.filter(isOpen));
	const tracker = open();
	try {
		await publishRoadmap(
			roadmap,
			tracker,
			inv.stem,
			config.labels.decision,
			config.kind === "github",
			io,
		);
	} catch (error) {
		const status = report(error, io);
		if (status === 1) io.stderr(`${resumeHint("publish-decisions")}\n`);
		return status;
	}
	return 0;
}

/**
 * The projection itself. The tracker's task issues are read first and the stem
 * is refused when a held task issue delivers another initiative's item
 * (`refuseForeignTaskIssues`), before anything is written. Then the spec is
 * ensured, and its map body refreshed when the initiative moved since the
 * last render (`map <stem> -> #<ref>` printed only then); a ticket is
 * created for every planned or in-flight item the
 * tracker lacks, wearing the decision labels in place of the kind's ticket
 * label; each item's `Depends` refs become blocked-by edges onto the tickets
 * of the items named, restated where the tracker lacks them (`rewire` for a
 * ticket it already held), so a rerun wires a ticket whose create landed
 * without them. Last, an item that left the two statuses has its open ticket
 * closed with a dated comment naming the status; one already closed, or a gap
 * a human is to decide on, stays as it is. An edge to an item without a
 * ticket is never stated: finished or deferred work blocks nothing. A rerun
 * on an unchanged initiative prints nothing.
 */
async function publishRoadmap(
	roadmap: Roadmap,
	tracker: Tracker,
	stem: string,
	decision: ResolvedLabels["decision"],
	specIsIssue: boolean,
	io: CliIo,
): Promise<void> {
	const { backend } = tracker;
	const held = new Map(
		(await backend.listTaskIssues()).map((ticket) => [key(ticket.plan, ticket.task), ticket]),
	);
	refuseForeignTaskIssues(held, roadmap, stem);
	const spec = await tracker.publishSpec({
		plan: stem,
		label: decision.decision,
		title: roadmap.title,
		body: decisionSpecBody(roadmap, stem),
	});
	if (spec.created) io.stdout(`publish-spec ${stem} -> #${spec.ref}\n`);
	// A reused spec still carries the map a previous run rendered: refresh it
	// when the initiative moved, and say so only when something was rewritten.
	if (await backend.updateBody(spec.ref, decisionSpecBody(roadmap, stem))) {
		io.stdout(`map ${stem} -> #${spec.ref}\n`);
	}
	const projected: Array<{ item: RoadmapItem; ref: Ref; held: TaskIssue | undefined }> = [];
	for (const item of roadmap.items.filter(isOpen)) {
		const known = held.get(key(stem, item.id));
		if (known !== undefined) {
			projected.push({ item, ref: known.ref, held: known });
			continue;
		}
		const ref = await backend.publishTaskIssue(
			{
				plan: stem,
				task: item.id,
				wave: null,
				title: item.title,
				body: decisionTicketBody(item, stem, specIsIssue ? spec.ref : undefined),
				labels: decisionLabels(decision, item),
			},
			[],
		);
		io.stdout(`publish-task ${item.id} -> #${ref}\n`);
		projected.push({ item, ref, held: undefined });
	}
	const refOf = (id: string): Ref | undefined =>
		projected.find((entry) => entry.item.id === id)?.ref;
	for (const { item, ref, held: known } of projected) {
		const blockers = item.depends.flatMap((id) => refOf(id) ?? []);
		if (known !== undefined) {
			await rewire(backend, known, blockers, spec.ref, io);
			continue;
		}
		for (const blocker of blockers) {
			await backend.addEdge(ref, blocker);
			io.stdout(`edge ${item.id} -> #${ref}\n`);
		}
	}
	const date = today();
	const retired: Array<{ line: string; write: () => Promise<void> }> = [];
	for (const item of roadmap.items) {
		if (isOpen(item)) continue;
		const ticket = held.get(key(stem, item.id));
		if (ticket === undefined || !ticket.open || ticket.gap) continue;
		const comment = `Done: decision ${item.id} closed (${item.status}) ${date}`;
		retired.push({
			line: `close ${item.id} -> #${ticket.ref}`,
			write: () => backend.close(ticket.ref, comment),
		});
	}
	for (const change of retired) {
		await change.write();
		io.stdout(`${change.line}\n`);
	}
}

function isOpen(item: RoadmapItem): boolean {
	return item.status === "planned" || item.status === "in-flight";
}

/**
 * Refuse a stem whose held task issues belong to another initiative, before any
 * write. The stem is the initiative file's basename without `.md`, so two
 * initiatives in one repository get distinct stems unless they are named
 * alike; when they are, a projection over the first's tickets would rewire
 * them to the second's items and close the first's open work as retired. A
 * held ticket whose id is an item of this initiative must therefore deliver
 * that item's title as its own publish wrote it (`Delivers:`); the first that
 * does not, in ticket order, names the stem, the item, and both titles. A
 * ticket of an id the initiative no longer lists is not this run's to touch,
 * so it is not checked.
 */
function refuseForeignTaskIssues(
	held: Map<string, TaskIssue>,
	roadmap: Roadmap,
	stem: string,
): void {
	const items = new Map(roadmap.items.map((item) => [key(stem, item.id), item]));
	for (const [id, ticket] of held) {
		const item = items.get(id);
		if (item === undefined) continue;
		const title = redactPathLines(item.title).trim();
		if (ticket.title === title) continue;
		throw new TrackerError(
			`${stem} task issue ${ticket.task} delivers ${JSON.stringify(ticket.title)} but this initiative's ${ticket.task} is ${JSON.stringify(title)}; the stem ${stem} belongs to a different initiative (publish from a differently named initiative file or use a distinct stem)`,
			2,
		);
	}
}

/** The labels of an initiative item's ticket: the decision label, and its type's when the item carries a `Type:` line. */
function decisionLabels(decision: ResolvedLabels["decision"], item: RoadmapItem): string[] {
	return item.type === undefined ? [decision.decision] : [decision.decision, decision[item.type]];
}

/**
 * The one state a published plan ticket opens with: its plan row specifies
 * it, so an agent may take the ticket from the frontier. A decision ticket
 * opens with none, its type labels say what it is. A rerun never relabels a
 * ticket the tracker already holds, since `rewire` restates edges and parent
 * only.
 */
const PUBLISHED_TICKET_STATE = "ready-for-agent";

/**
 * The parsed initiative once it passes its lint. Otherwise one TrackerError
 * (exit 2) whose message is one `<file>:<line>: <message>` line per
 * violation, the file resolved against the invoking directory; nothing is
 * written.
 */
function lintedRoadmap(inv: Of<"publish-decisions">, io: CliIo): Roadmap {
	const { result, violations } = parseRoadmap(readInvokedFile("roadmap", inv.roadmapFile, io));
	if (violations.length === 0) return result;
	const file = path.resolve(io.cwd, inv.roadmapFile);
	throw new TrackerError(
		violations.map((violation) => `${file}:${violation.line}: ${violation.message}`).join("\n"),
		2,
	);
}

/**
 * Issues per relationship type on GitHub, the limit `assertPublishLimits`
 * holds a wave to because a ticket is blocked by the wave before it. Here it
 * holds one ticket's blockers together: the wave before it and the tasks
 * its row names.
 */
const MAX_BLOCKERS_PER_TICKET = 50;

/**
 * The publish limits before the tracker opens, whatever the backend:
 * GitHub refuses a plan it cannot hold (sub-issues per parent, blockers per
 * ticket), so the local store must not come to hold one that cannot move
 * there. Runs after the lint and before any write. `assertPublishLimits`
 * holds the task counts; the blockers of one ticket are counted here from
 * the plan alone, as `publishPlan` states them: every task of the wave
 * before and every task the row names, each once; a named id counts only
 * when an earlier task row carries it, the only rows that resolve to a
 * ticket.
 */
function refuseOverLimits(plan: ParsedSpec): void {
	assertPublishLimits(plan.waves);
	const published = new Set<string>();
	let previousWave: string[] = [];
	for (const wave of plan.waves) {
		for (const task of wave.tasks) {
			const named = taskBlockers(task).filter((id) => published.has(id));
			const blockers = new Set([...previousWave, ...named]);
			if (blockers.size > MAX_BLOCKERS_PER_TICKET) {
				throw new TrackerError(
					`refusing to publish: task ${task.id} would have ${blockers.size} blockers, the limit is ${MAX_BLOCKERS_PER_TICKET}`,
					1,
				);
			}
			published.add(task.id);
		}
		previousWave = wave.tasks.map((task) => task.id);
	}
}

/**
 * The publish itself: a task the tracker already holds is reused, with its
 * parent and blockers restated where the tracker lacks them (`rewire`); one
 * it lacks is created blocked by every ticket of the wave before and by the
 * tickets of the tasks its row's `Blocked by:` line names, each once. The
 * lint saw that every named id sits at an earlier task row, so each resolves
 * through the tickets published or reused so far. On GitHub each new ticket
 * names its spec issue (`Part of #<n>`); the local store's spec is the file
 * beside the ticket, so there the line is left out.
 */
async function publishPlan(
	plan: ParsedSpec,
	tracker: Tracker,
	stem: string,
	specIsIssue: boolean,
	io: CliIo,
): Promise<void> {
	const { backend } = tracker;
	const spec = await tracker.publishSpec(specOf(stem, plan));
	if (spec.created) io.stdout(`publish-spec ${stem} -> #${spec.ref}\n`);
	const existing = new Map(
		(await backend.listTaskIssues()).map((ticket) => [key(ticket.plan, ticket.task), ticket]),
	);
	/** The ref of every ticket published or reused so far, by task id, in file order. */
	const refOf = new Map<string, Ref>();
	let previousWave: Ref[] = [];
	for (const wave of plan.waves) {
		const waveRefs: Ref[] = [];
		for (const task of wave.tasks) {
			const blockers = [
				...new Set([...previousWave, ...taskBlockers(task).flatMap((id) => refOf.get(id) ?? [])]),
			];
			const known = existing.get(key(stem, task.id));
			if (known !== undefined) {
				await rewire(backend, known, blockers, spec.ref, io);
				refOf.set(task.id, known.ref);
				waveRefs.push(known.ref);
				continue;
			}
			const ref = await backend.publishTaskIssue(
				{
					plan: stem,
					task: task.id,
					wave: wave.id,
					title: task.title,
					body: taskIssueBody(task, stem, specIsIssue ? spec.ref : undefined),
					state: PUBLISHED_TICKET_STATE,
				},
				blockers,
			);
			io.stdout(`publish-task ${task.id} -> #${ref}\n`);
			refOf.set(task.id, ref);
			waveRefs.push(ref);
		}
		previousWave = waveRefs;
	}
}

/**
 * The wiring a reused ticket should carry, restated where the tracker
 * lacks it: `gh` creates the issue and only then sets its parent and its
 * blockers, so a publish that died between the two leaves a ticket the list
 * shows without them. Each restated fact prints one line; a ticket that
 * lacks nothing prints nothing.
 */
async function rewire(
	backend: TrackerBackend,
	ticket: TaskIssue,
	blockers: Ref[],
	parent: Ref,
	io: CliIo,
): Promise<void> {
	for (const ref of blockers) {
		if (ticket.blockers.includes(ref)) continue;
		await backend.addEdge(ticket.ref, ref);
		io.stdout(`edge ${ticket.task} -> #${ticket.ref}\n`);
	}
	if (backend.reparent === undefined || ticket.parent === parent) return;
	await backend.reparent(ticket.ref, parent);
	io.stdout(`parent ${ticket.task} -> #${ticket.ref}\n`);
}

async function sync({ io, open }: Context, inv: Of<"sync">): Promise<number> {
	const plan = parseSpec(readInvokedFile("spec", inv.specFile, io));
	const { backend } = open(plan);
	const tickets = await ticketsOf(backend, inv.stem);
	const date = today();
	// Every row is resolved before the first write, so a plan that claims work
	// on a ticket the tracker never heard of changes nothing.
	const changes: Array<{ line: string; write: () => Promise<void> }> = [];
	for (const task of plan.waves.flatMap((wave) => wave.tasks)) {
		if (task.state === "open") continue;
		const ticket = ticketOf(tickets, task.id);
		if (task.state === "done") {
			if (!ticket.open || ticket.gap) continue;
			const comment = `Done: task ${task.id} closed ${date}`;
			changes.push({
				line: `close ${task.id} -> #${ticket.ref}`,
				write: () => backend.close(ticket.ref, comment),
			});
		} else if (!ticket.gap) {
			const reason = gapReason(task);
			changes.push({
				line: `block ${task.id} -> #${ticket.ref}`,
				write: () => backend.block(ticket.ref, reason),
			});
		}
	}
	if (changes.length === 0) {
		io.stdout("sync: no changes\n");
		return 0;
	}
	for (const change of changes) {
		await change.write();
		io.stdout(`${change.line}\n`);
	}
	return 0;
}

/**
 * Print the resolved label vocabulary: one line per role, `group role label`,
 * in vocabulary order. This is the mapping every query and every `state`
 * call uses, read from the same resolution `init` ensures, so a session
 * never assumes a role's label is its own name. Reads only: no backend is
 * opened, nothing is written, and the local backend answers the same way
 * (its `State:` and `Category:` lines carry these names).
 */
async function labels({ config, io }: Context): Promise<number> {
	for (const entry of LABEL_VOCABULARY) {
		const group = config.labels[entry.group] as Record<string, string>;
		io.stdout(`${entry.group} ${entry.role} ${group[entry.role]}\n`);
	}
	return 0;
}

async function frontier({ io, open }: Context, stem: string | null): Promise<number> {
	const frontier = computeFrontier(await open().backend.listTaskIssues(), stem);
	if (frontier.length === 0) {
		io.stdout("frontier: none\n");
		return 0;
	}
	const byPlan = new Map<string, TaskIssue[]>();
	for (const ticket of frontier) {
		const group = byPlan.get(ticket.plan);
		if (group === undefined) byPlan.set(ticket.plan, [ticket]);
		else group.push(ticket);
	}
	for (const [plan, tickets] of byPlan) {
		io.stdout(`${plan}:\n`);
		for (const ticket of tickets) {
			io.stdout(`#${ticket.ref}\t${ticket.task}\t${ticket.title}\n`);
		}
	}
	return 0;
}

/** GitHub's author associations that mean write access: a PR by one is never triage discovery. */
const INSIDERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * Print the triage buckets the torus-triage skill reads, each oldest first:
 * the raw issues that carry no state label, the ones carrying the resolved
 * needs-triage label, and the needs-info ones whose reporter spoke after the
 * label went on. PRs share the buckets under an `[issue]`/`[PR]` tag, and
 * discovery keeps the external ones only. An item wearing two labels of the
 * state group is a conflict line in its own section, never a bucket member;
 * published plan items (the kind labels) sit in no bucket, as does any item
 * whose state role the buckets do not name. `age` keeps the items older than
 * that many days, so `--age 7` is the week-old backlog.
 */
async function attention({ io, open, config }: Context, age: number | undefined): Promise<number> {
	const items = await open().backend.listAttention();
	const unlabeled: AttentionItem[] = [];
	const needsTriage: AttentionItem[] = [];
	const needsInfo: AttentionItem[] = [];
	const conflicts: AttentionItem[] = [];
	const kindLabels = new Set([
		config.labels.kind.spec,
		config.labels.kind.task,
		LEGACY_TICKET_LABEL,
	]);
	for (const item of items) {
		if (age !== undefined && !olderThan(item.createdAt, age)) continue;
		if (item.isPr && item.authorAssociation !== null && INSIDERS.has(item.authorAssociation)) {
			continue;
		}
		if (item.conflict) {
			conflicts.push(item);
		} else if (!item.labels.some((label) => kindLabels.has(label))) {
			if (item.stateRoles.length === 0) {
				unlabeled.push(item);
			} else if (item.stateRoles[0] === "needs-triage") {
				needsTriage.push(item);
			} else if (item.stateRoles[0] === "needs-info" && item.reporterActivity) {
				needsInfo.push(item);
			}
		}
	}
	const sections = [
		["unlabeled", unlabeled],
		["needs-triage", needsTriage],
		["needs-info with reporter activity", needsInfo],
		["conflicts", conflicts],
	] as const;
	if (sections.every(([, bucket]) => bucket.length === 0)) {
		io.stdout("attention: none\n");
		return 0;
	}
	for (const [name, bucket] of sections) {
		if (bucket.length === 0) continue;
		io.stdout(`${name} (${bucket.length}):\n`);
		for (const item of bucket) io.stdout(`${attentionLine(item)}\n`);
	}
	return 0;
}

/** One `#<ref>`, its `[issue]`/`[PR]` tag, its age in whole days, its title, and the mapped state roles where it carries some. */
function attentionLine(item: AttentionItem): string {
	const state = item.stateRoles.length === 0 ? null : item.stateRoles.join(" + ");
	return `#${item.ref}\t${item.isPr ? "[PR]" : "[issue]"}\t${ageDays(item.createdAt)}d\t${item.title}${state === null ? "" : `\t${state}`}`;
}

/** Whole days since `createdAt`; an instant that does not parse reads as brand new. */
function ageDays(createdAt: string): number {
	const at = Date.parse(createdAt);
	if (Number.isNaN(at)) return 0;
	return Math.max(0, Math.floor((Date.now() - at) / 86400000));
}

/** True when `createdAt` is more than `days` whole days past; an instant that does not parse is never old enough. */
function olderThan(createdAt: string, days: number): boolean {
	const at = Date.parse(createdAt);
	return !Number.isNaN(at) && Date.now() - at > days * 86400000;
}

async function edge({ io, open }: Context, inv: Of<"edge">): Promise<number> {
	const { backend } = open();
	const tickets = await ticketsOf(backend, inv.stem);
	const child = ticketOf(tickets, inv.task);
	const blocker = ticketOf(tickets, inv.blockedBy);
	await backend.addEdge(child.ref, blocker.ref);
	io.stdout(`edge ${child.task} -> #${child.ref}\n`);
	return 0;
}

async function close({ io, open }: Context, inv: Of<"close">): Promise<number> {
	const { backend } = open();
	const ticket = ticketOf(await ticketsOf(backend, inv.stem), inv.task);
	const evidence =
		inv.evidenceFile === undefined
			? undefined
			: readEvidence(path.resolve(io.cwd, inv.evidenceFile));
	await backend.close(ticket.ref, `Done: task ${ticket.task} closed ${today()}`, evidence);
	io.stdout(`close ${ticket.task} -> #${ticket.ref}\n`);
	return 0;
}

async function block({ io, open }: Context, inv: Of<"block">): Promise<number> {
	const { backend } = open();
	const ticket = ticketOf(await ticketsOf(backend, inv.stem), inv.task);
	await backend.block(ticket.ref, nonEmpty(inv.reason) ?? NO_REASON);
	io.stdout(`block ${ticket.task} -> #${ticket.ref}\n`);
	return 0;
}

async function claim({ config, io, open }: Context, inv: Of<"claim">): Promise<number> {
	const { backend } = open();
	const ticket = ticketOf(await ticketsOf(backend, inv.stem), inv.task);
	const who = inv.as ?? (config.kind === "github" ? "@me" : localClaimant(inv.repo));
	await backend.claim(ticket.ref, who);
	io.stdout(`claim ${ticket.task} -> #${ticket.ref}\n`);
	// The close-on-merge nudge only means something on GitHub: there the issue
	// closes itself once the PR referencing it merges. On the local store the
	// agent closes the ticket through `close`, so the reminder would be noise.
	if (config.kind === "github") {
		io.stdout(`closes on merge: put "Closes #${ticket.ref}" in the PR body or a commit message\n`);
	}
	return 0;
}

/**
 * The triage labels of one issue: the resolved names of the `--state` and
 * `--category` roles go on through the backend's `applyState`, and every
 * other label of the same group comes off. Both values are validated
 * against the resolved vocabulary, and a raw issue is refused on the local
 * store, before the backend opens, so nothing is read or written. Without
 * `--force`, an issue that already carries another resolved label of a
 * requested group is refused (exit 2) naming the label in the way; each
 * applied label prints one `state <target> -> <label>` line, the label the
 * tracker actually carries.
 */
async function state({ config, io, open }: Context, inv: Of<"state">): Promise<number> {
	const states = config.labels.state as Record<string, string>;
	const categories = config.labels.category as Record<string, string>;
	if (!Object.hasOwn(states, inv.state)) {
		io.stderr(
			`tracker: unknown state ${JSON.stringify(inv.state)}: the resolved states are ${Object.values(states).join(", ")}\nusage: ${USAGE.state}\n`,
		);
		return 2;
	}
	if (inv.category !== undefined && !Object.hasOwn(categories, inv.category)) {
		io.stderr(
			`tracker: unknown category ${JSON.stringify(inv.category)}: the resolved categories are ${Object.values(categories).join(", ")}\nusage: ${USAGE.state}\n`,
		);
		return 2;
	}
	refuseRawIssue(config, inv.target);
	const { backend } = open();
	const ref = await refOf(backend, inv.target);
	const change: TriageChange = { state: inv.state };
	if (inv.category !== undefined) change.category = inv.category;
	await backend.applyState(ref, change, inv.force === true ? "replace" : "refuse");
	const target = targetName(inv.target);
	io.stdout(`state ${target} -> ${states[inv.state]}\n`);
	if (inv.category !== undefined) io.stdout(`state ${target} -> ${categories[inv.category]}\n`);
	return 0;
}

/** The disclosure line every `brief` comment opens with. */
const BRIEF_DISCLAIMER = "> *This was generated by AI during triage.*";

/**
 * One AI-disclosed triage brief: the disclaimer, a blank line, then the
 * evidence file verbatim, posted through the backend's `comment`. GitHub
 * prints `brief <target> -> #<ref>` for the issue the comment landed on;
 * the local comment is a bullet in the ticket file with no id of its own,
 * so it prints `brief <target>` alone. A raw issue is refused on the local
 * store first, as `state` refuses it, so the evidence file is never read for
 * a form that will be refused.
 */
async function brief({ config, io, open }: Context, inv: Of<"brief">): Promise<number> {
	refuseRawIssue(config, inv.target);
	const text = readEvidence(path.resolve(io.cwd, inv.evidenceFile));
	const { backend } = open();
	const ref = await refOf(backend, inv.target);
	await backend.comment(ref, `${BRIEF_DISCLAIMER}\n\n${text}`);
	const target = targetName(inv.target);
	io.stdout(config.kind === "github" ? `brief ${target} -> #${ref}\n` : `brief ${target}\n`);
	return 0;
}

/** The ref a triage target addresses: the raw issue or PR number, or the published ticket's. */
async function refOf(backend: TrackerBackend, target: Target): Promise<Ref> {
	if (target.kind === "issue") return target.number;
	return ticketOf(await ticketsOf(backend, target.stem), target.task).ref;
}

/** How a triage target is named on stdout: `#<n>` for a raw issue, the task id for a ticket. */
function targetName(target: Target): string {
	return target.kind === "issue" ? `#${target.number}` : target.task;
}

/** The local store holds no raw issues, so a triage command addressing one by number is refused there, exit 2, before the backend opens: nothing is read or written. */
function refuseRawIssue(config: TrackerConfig, target: Target): void {
	if (config.kind === "local" && target.kind === "issue") {
		throw new TrackerError(
			"local store holds no raw issues; address a published task issue with --stem/--task",
			2,
		);
	}
}

/** The plan's tickets as the tracker lists them: every ticket carries its plan stem, so the stem is the filter. */
async function ticketsOf(backend: TrackerBackend, stem: string): Promise<TaskIssue[]> {
	return (await backend.listTaskIssues()).filter((ticket) => ticket.plan === stem);
}

function ticketOf(tickets: TaskIssue[], id: string): TaskIssue {
	const ticket = tickets.find((candidate) => candidate.task === id);
	if (ticket === undefined)
		throw new TrackerError(`task ${id} is not published; run publish-tasks`, 1);
	return ticket;
}

function key(plan: string, task: string): string {
	return `${plan}\u0000${task}`;
}

function specOf(stem: string, plan: ParsedSpec): SpecInput {
	return { plan: stem, title: plan.title, body: specBody(plan, stem) };
}

/** The text of a file the command line named (`--spec`, `--roadmap`), resolved against the invoking directory; one that cannot be read is a failure naming it. */
function readInvokedFile(what: "spec" | "roadmap", file: string, io: CliIo): string {
	try {
		return readFileSync(path.resolve(io.cwd, file), "utf8");
	} catch (error) {
		throw new TrackerError(`${what} file ${file} could not be read: ${describe(error)}`, 1);
	}
}

/**
 * The parsed plan once it passes both lints: the plan grammar's
 * (`lintSpec`) and the ticket-bound one (`taskLint`, the publish gate).
 * Null after the violations reached stderr, one `<plan>:<line>: <message>`
 * line each: the caller returns 2 and nothing is written.
 */
function lintedPlan(inv: SpecInvocation, io: CliIo): ParsedSpec | null {
	const source = readInvokedFile("spec", inv.specFile, io);
	const plan = parseSpec(source);
	const home = homedir();
	const violations = [
		...lintSpec(source),
		...taskLint(plan, home),
		...specLint(plan, source, home),
	].sort((a, b) => a.line - b.line);
	for (const violation of violations) {
		io.stderr(`${inv.specFile}:${violation.line}: ${violation.message}\n`);
	}
	return violations.length === 0 ? plan : null;
}

/**
 * The text of the evidence file. Only a regular file is read: a directory
 * or a FIFO named as evidence fails at once (exit 1) instead of blocking on
 * a read that never returns. A file `statSync` cannot see is left to the
 * read, whose error names the open.
 */
function readEvidence(file: string): string {
	if (!isRegularFile(file)) {
		throw new TrackerError(`evidence file ${file} is not a regular file`, 1);
	}
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		throw new TrackerError(`evidence file ${file} could not be read: ${describe(error)}`, 1);
	}
}

/** True when `file` exists as a regular file, and also when it cannot be stat'ed: the read that follows reports that failure. */
function isRegularFile(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return true;
	}
}

/** Who claims on the local backend: the repository's `git config user.name`, else `$USER`, else `unknown`. */
function localClaimant(cwd: string): string {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const name of GIT_REDIRECTS) delete env[name];
	const result = spawnSync("git", ["config", "user.name"], { cwd, env, encoding: "utf8" });
	const configured = result.status === 0 ? result.stdout.trim() : "";
	for (const name of [configured, process.env["USER"]]) {
		if (name !== undefined && name !== "") return name;
	}
	return "unknown";
}

function nonEmpty(text: string | undefined): string | undefined {
	return text === undefined || text === "" ? undefined : text;
}

/** Today's local date as `yyyy-mm-dd`, the way the local backend dates its comments. */
function today(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
