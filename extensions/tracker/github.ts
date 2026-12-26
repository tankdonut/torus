/**
 * torus tracker — the GitHub backend, every operation one `gh` command.
 *
 * The argv of each operation is built here and run through an injected
 * runner (`runGh`, by default the detached-child `defaultRunGh`), so nothing
 * in this
 * module reaches the network on its own and a test records commands without a
 * real `gh`. The hierarchy and the edges are GitHub's own features, read and
 * written through the native `gh` flags (verified on gh 2.104.0):
 *
 * | Fact | Command | Limit |
 * |---|---|---|
 * | Spec issue, one per spec stem | `gh issue create --title T --label <spec> --body-file F` | found again by its `Spec:` line (a legacy `Plan:` line matches too), so a resumed publish creates nothing |
 * | Spec issue of an initiative, one per stem | `gh issue create --title T --label <decision> --body-file F` | found again by its `Spec:` line (a legacy `Plan:` line matches too) among the issues wearing the decision label; an issue with a `Task:` line is a task issue, never the spec; one titled after another initiative is refused (exit 2), since two alike-named initiative files would share a stem |
 * | Task issue as a sub-issue of the spec | `gh issue create --title T --label <task> --body-file F --parent <spec#>` | 100 sub-issues per parent, 8 levels of nesting; a task issue with labels of its own (`TaskIssueInput.labels`) carries one `--label` per name in place of the kind task label, and a task issue with a state (`TaskIssueInput.state`) carries its resolved name as one more `--label`, after the task labels |
 * | Task issue blocked by earlier task issues | `... --blocked-by 6,7` on the create | 50 issues per relationship type ("X blocks Y" is "Y blockedBy X") |
 * | Edge stated after the create | `gh issue edit <child> --add-blocked-by <blocker>` | the same 50; one call, nothing else to keep in sync |
 * | Blockers and parent read back | `gh issue list --json ...,parent,blockedBy` (`blockedBy.nodes[].number`, a connection gh prints whole; `parent.number`, a plain field), once per label that marks a task issue: the kind task label, its legacy default, then the decision label | the field list always ends in `blockedBy`; an issue in both lists is one ticket; the connection has no `states` filter, the frontier filters client-side |
 * | Task issue re-parented | `gh issue edit <n> --parent <spec#>` | the same 100 sub-issues per parent |
 * | Gap | `gh issue edit <n> --add-label <gap>`, then `gh issue comment <n> --body-file F` with `Gap: <reason>` | the label is the record; `updateBody` is the one deliberate issue-body edit |
 * | Close | `gh issue comment <n> --body-file F` (the evidence), then `gh issue close <n> --comment C` | `--comment` comments and closes in one API flow |
 * | Claim | `gh issue edit <n> --add-assignee <who>` | `@me` self-assigns |
 * | Triage state/category | `gh issue view <n> --json labels`, then one `gh issue edit <n> --remove-label a,b --add-label c,d` | the add half carries only names the issue lacks, the remove half only the other names of the groups being set that the issue has, so a group the change leaves alone keeps its labels; either half may be dropped when empty, and both empty writes nothing |
 * | Comment | `gh issue comment <n> --body-file F` | the body travels verbatim |
 * | Labels | `gh label list --json name`, `gh label create <name> --color <hex> --description <text>` | the color is six hex digits without `#` |
 *
 * GitHub hosts the features from GHES 3.16 (sub-issues) and 3.19
 * (dependencies); there is no probe and no fallback, so a host that rejects
 * one of these flags fails the command (exit code 1 carrying the argv and the
 * stderr) rather than switching to another encoding of the same fact.
 *
 * Rate limits (GraphQL and REST share them): 5,000 points per hour per user
 * token (1,000 for `GITHUB_TOKEN` in Actions), 2,000 secondary points per
 * minute, and content creation capped at 80 requests per minute and 500 per
 * hour across web, REST, and GraphQL. So writes run one at a time, a
 * `spacingMs` wait before every write but the first (1,000 ms up to 50 wave
 * tasks, 2,000 above), a rate-limit stderr ends the run with the command to
 * rerun, and `assertPublishLimits` keeps a plan inside the 100 sub-issues and
 * the 50 blockers a ticket can carry; `assertDecisionLimits` keeps an
 * initiative projection inside the same two limits.
 *
 * Bodies travel through files in a per-instance temporary directory, removed
 * by `dispose()`. Nothing here exits the process or touches the stdio
 * streams: every failure is a TrackerError with the argv and the stderr of the
 * command that caused it, and exit code 3 is reserved for the once-per-run
 * check (`gh --version` at or above GH_FLOOR, then `gh auth status`).
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runChild } from "../child-run.ts";
import { hasCode } from "../fsutil.ts";
import type { ParsedSpec, SpecWave } from "../specgrammar.ts";
import type { AttentionItem, Ref, TaskIssue, TrackerBackend } from "./core.ts";
import { attentionState } from "./core.ts";
import { TrackerError } from "./errors.ts";
import type { LabelEntry, ResolvedLabels } from "./labels.ts";
import { LABEL_VOCABULARY, LEGACY_TICKET_LABEL } from "./labels.ts";
import type { RoadmapItem } from "./roadmap.ts";

export interface RunGhResult {
	/** Exit status; null when gh could not run or died to a signal. Zero is success. */
	status: number | null;
	stdout: string;
	stderr: string;
	/** The spawn error when there was one (`code` is `ENOENT` when gh is not installed). */
	error?: Error;
}

export type RunGh = (args: string[]) => RunGhResult | Promise<RunGhResult>;

export interface GithubBackendInput {
	/** `owner/repo`; every argv carries it as `--repo`. */
	repo: string;
	labels: ResolvedLabels;
	/** The plan being published, when the run publishes one: enables the publish limits and sets the default spacing. */
	plan?: ParsedSpec;
	/** Injected runner, sync or async; defaults to `defaultRunGh`, the detached-child spawn under the cap. */
	runGh?: RunGh;
	/** Wait between two writes; defaults to spacingFor(wave task count) with a plan, else 1000. */
	spacingMs?: number;
}

/** The oldest `gh` whose `--parent`, `--blocked-by`, `--add-blocked-by`, and `blockedBy` this backend relies on. */
export const GH_FLOOR = "2.104.0";

/** Sub-issues per parent issue: every wave task of a plan, and every ticket of an initiative projection, hangs off its spec issue. */
const MAX_WAVE_TASKS = 100;
/** Issues per relationship type: a ticket is created blocked by the tickets of the wave before it, and an initiative item's ticket by one ticket per item it depends on, at most this many. */
const MAX_TASKS_PER_WAVE = 50;

const RATE_LIMIT_RE = /rate limit|secondary rate limit|abuse detection/i;
const RATE_LIMITED_MESSAGE =
	"rate limited by GitHub: rerun the same command to resume; already-published task issues are skipped";
export const UPGRADE_MESSAGE = `upgrade gh: the sub-issue and dependency flags and the blockedBy read were verified on ${GH_FLOOR}`;
/** `gh` is not installed: the one wording for the tracker's exit-code-3 error and the doctor's warn line. */
export const GH_NOT_FOUND_MESSAGE = `gh not found: install gh ${GH_FLOOR} or newer`;
/** The login step, the one wording for the tracker's unauthenticated error and the doctor's warn line. */
export const GH_AUTH_MESSAGE = "run gh auth login";
/** The issue number in the URL `gh issue create` prints (`https://github.com/<owner>/<repo>/issues/<n>`, no trailing slash). */
const ISSUE_URL_RE = /\/issues\/(\d+)/;
/** `gh version X.Y.Z`, the first line of `gh --version`. */
const VERSION_RE = /^gh version (\d+)\.(\d+)\.(\d+)/m;
const FLOOR = GH_FLOOR.split(".").map(Number);
/** Color of a requested label that no role of the vocabulary resolves to. */
const GENERIC_COLOR = "CCCCCC";
/** Most stdout one `gh` command may produce: the 1 MiB default of `spawnSync` killed `issue list` at about 230 tickets carrying their bodies. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Wait between two writes: 1,000 ms up to 50 wave tasks, 2,000 ms above. */
export function spacingFor(waveTaskCount: number): number {
	return waveTaskCount <= MAX_TASKS_PER_WAVE ? 1000 : 2000;
}

function waveTaskCount(waves: readonly SpecWave[]): number {
	return waves.reduce((total, wave) => total + wave.tasks.length, 0);
}

/**
 * Refuse a plan GitHub cannot hold as one spec issue with its tickets as
 * sub-issues: more than 100 wave tasks (sub-issues per parent), or a wave of
 * more than 50 tasks (issues per blocked-by relationship, since a ticket is
 * created blocked by every ticket of the wave before it). Runs before any
 * `gh` call, so a refused plan costs nothing.
 */
export function assertPublishLimits(waves: readonly SpecWave[]): void {
	const total = waveTaskCount(waves);
	if (total > MAX_WAVE_TASKS) {
		throw new TrackerError(
			`refusing to publish: ${total} wave tasks, the limit is ${MAX_WAVE_TASKS}`,
			1,
		);
	}
	for (const wave of waves) {
		if (wave.tasks.length > MAX_TASKS_PER_WAVE) {
			throw new TrackerError(
				`refusing to publish: wave ${wave.id} has ${wave.tasks.length} tasks, the limit is ${MAX_TASKS_PER_WAVE}`,
				1,
			);
		}
	}
}

/**
 * The same two GitHub limits for an initiative projection, so an initiative
 * the tracker cannot hold is refused before any write exactly as a plan is:
 * every planned or in-flight item becomes a sub-issue of the initiative's
 * spec issue (`items`, at most 100), and each item's ticket is blocked by one
 * ticket per item it depends on (at most 50 per ticket). An initiative has
 * no waves, so only the count of items and the size of each `Depends` list
 * are checked.
 */
export function assertDecisionLimits(items: readonly RoadmapItem[]): void {
	if (items.length > MAX_WAVE_TASKS) {
		throw new TrackerError(
			`refusing to publish: ${items.length} initiative items, the limit is ${MAX_WAVE_TASKS}`,
			1,
		);
	}
	for (const item of items) {
		if (item.depends.length > MAX_TASKS_PER_WAVE) {
			throw new TrackerError(
				`refusing to publish: item ${item.id} depends on ${item.depends.length} items, the limit is ${MAX_TASKS_PER_WAVE}`,
				1,
			);
		}
	}
}

/**
 * The default runner: a detached child resolved on close, so a slow gh never
 * blocks the engine event loop. `killOnCap` reproduces spawnSync's cap kill:
 * a stream that reaches the cap is SIGTERMed, and the result resolves with a
 * null status and the partial buffers, a failure run() reports.
 */
export const defaultRunGh: RunGh = async (args) => {
	const run = await runChild("gh", args, { maxBuffer: MAX_OUTPUT_BYTES, killOnCap: true });
	return {
		status: run.status,
		stdout: run.stdout,
		stderr: run.stderr,
		error: run.error === undefined ? undefined : spawnErrorOf(run.error),
	};
};

/** runChild reports the spawn failure as its message; `spawnFailure` reads the `code` off an Error. */
function spawnErrorOf(message: string): Error & { code?: string } {
	const error: Error & { code?: string } = new Error(message);
	if (message.endsWith("ENOENT")) error.code = "ENOENT";
	return error;
}

/** What `probeGh` found when it asked gh about itself: `ok`, or the first thing wrong, with the results of the commands run so far. */
export interface GhProbe {
	/** `missing` (gh did not run), `old` (below GH_FLOOR, or a version line that does not parse), `unauthenticated` (`gh auth status` non-zero), or `ok`. */
	state: "ok" | "missing" | "old" | "unauthenticated";
	/** The version as `gh --version` printed it, `X.Y.Z`; null when the line does not parse. */
	version: string | null;
	/** The `gh --version` result; never null, the probe starts there. */
	versionResult: RunGhResult | null;
	/** Null when the probe stopped before `gh auth status`: gh did not run, or is too old. */
	authResult: RunGhResult | null;
}

/** The version as `gh --version` printed it, or null when the line does not parse. */
function versionOf(stdout: string): string | null {
	const parsed = ghVersion(stdout);
	return parsed === "" ? null : parsed;
}

/** The state that ends the probe at the version line, or null to go on to `gh auth status`. */
function versionFault(versionResult: RunGhResult): "missing" | "old" | null {
	if (versionResult.status === null) return "missing";
	if (belowFloor(versionResult.stdout)) return "old";
	return null;
}

/**
 * The once-per-run check as data, for a surface that reports on gh instead of
 * running it: `gh --version` (no exit status is `missing`), its version
 * against GH_FLOOR (`old`), then `gh auth status` (a non-zero status is
 * `unauthenticated`). It stops at the first fault, so the results after it
 * stay null. The runner resolves sync or async, so an injected recorder and
 * the detached-child default both answer the same probe.
 */
export async function probeGh(run: RunGh = defaultRunGh): Promise<GhProbe> {
	const versionResult = await run(["--version"]);
	const version = versionOf(versionResult.stdout);
	const fault = versionFault(versionResult);
	if (fault !== null) return { state: fault, version, versionResult, authResult: null };
	const authResult = await run(["auth", "status"]);
	const state = authResult.status === 0 ? "ok" : "unauthenticated";
	return { state, version, versionResult, authResult };
}

export function createGithubBackend(input: GithubBackendInput): TrackerBackend {
	const { repo, labels, plan } = input;
	const runGh = input.runGh ?? defaultRunGh;
	const spacingMs =
		input.spacingMs ?? (plan === undefined ? 1000 : spacingFor(waveTaskCount(plan.waves)));

	/** The spec issue this backend published or reused for each plan stem; a ticket's `--parent`. */
	const specRefByPlan = new Map<string, Ref>();
	/**
	 * The vocabulary entry behind each resolved role name, for the color and
	 * description of a label this backend creates. Every group of the vocabulary
	 * counts, so a renamed state, category, or decision label is created with its
	 * group's color and its description; a group `labels` leaves out contributes
	 * nothing, and a name no role resolves to gets GENERIC_COLOR and no description.
	 */
	const entryByName = new Map<string, LabelEntry>();
	for (const entry of LABEL_VOCABULARY) {
		const group: unknown = labels[entry.group];
		const name = isRecord(group) ? group[entry.role] : undefined;
		if (typeof name === "string") entryByName.set(name, entry);
	}
	/** Every label that marks an issue as a task issue, so `listTickets` lists by each: the kind task label, its legacy default (repositories published under the retired vocabulary), then the decision label an initiative projection's task issues wear in its place. */
	const taskIssueLabels = [
		...new Set([labels.kind.task, LEGACY_TICKET_LABEL, labels.decision.decision]),
	];
	let ready = false;
	let writes = 0;
	let tempDir: string | null = null;
	let bodies = 0;

	/** The once-per-run check before the first command: gh is installed, old enough, and authenticated. */
	async function check(): Promise<void> {
		if (ready) return;
		const probe = await probeGh(runGh);
		const version = probeResult(probe.versionResult);
		if (probe.state === "missing") throw spawnFailure(version, ["--version"]);
		if (probe.state === "old") {
			throw new TrackerError(UPGRADE_MESSAGE, 3, ["--version"], version.stderr);
		}
		if (probe.state === "unauthenticated") {
			const auth = probeResult(probe.authResult);
			if (auth.status === null) throw spawnFailure(auth, ["auth", "status"]);
			throw new TrackerError(GH_AUTH_MESSAGE, 3, ["auth", "status"], auth.stderr);
		}
		ready = true;
	}

	/** Run one command after the once-per-run check; its stdout and stderr come back, and a non-zero status throws instead. */
	async function run(args: string[]): Promise<RunGhResult> {
		await check();
		const result = await runGh(args);
		if (result.status === 0) return result;
		if (RATE_LIMIT_RE.test(result.stderr)) {
			throw new TrackerError(RATE_LIMITED_MESSAGE, 1, args, result.stderr);
		}
		throw new TrackerError(failureMessage(args, result), 1, args, result.stderr);
	}

	/** Run one write, after the spacing wait once a write has gone before. */
	async function write(args: string[]): Promise<RunGhResult> {
		if (writes > 0) await sleep(spacingMs);
		writes += 1;
		return run(args);
	}

	/** A file under the temporary directory holding `text`, for the next `--body-file`. */
	function bodyFile(text: string): string {
		if (tempDir === null) tempDir = mkdtempSync(path.join(tmpdir(), "torus-tracker-"));
		bodies += 1;
		const file = path.join(tempDir, `${bodies}.md`);
		writeFileSync(file, text);
		return file;
	}

	return {
		async ensureLabels(requested) {
			const list = ["label", "list", "--repo", repo, "--json", "name", "--limit", "200"];
			const existing = new Set<string>();
			for (const entry of readLabelList(await run(list), list)) {
				if (isRecord(entry) && typeof entry["name"] === "string") existing.add(entry["name"]);
			}
			for (const name of new Set(requested)) {
				if (existing.has(name)) continue;
				const entry = entryByName.get(name);
				const create = [
					"label",
					"create",
					name,
					"--repo",
					repo,
					"--color",
					entry?.color ?? GENERIC_COLOR,
				];
				if (entry !== undefined) create.push("--description", entry.description);
				try {
					await write(create);
				} catch (error) {
					// GitHub seeds a new repository's labels in the background, so a
					// label the list did not show can be in place by the time its create
					// runs. It is ensured, with the repository's own color and description.
					if (!alreadyCarried(name, error)) throw error;
				}
			}
		},

		async publishSpec(spec) {
			if (plan !== undefined) assertPublishLimits(plan.waves);
			const label = spec.label ?? labels.kind.spec;
			const list = [
				"issue",
				"list",
				"--repo",
				repo,
				"--label",
				label,
				"--state",
				"all",
				"--limit",
				"500",
				"--json",
				"number,title,body,labels",
			];
			const found = specIssue(await run(list), list, spec.plan);
			if (found !== null) {
				// A spec found by a label of its own must be this initiative's: a
				// second alike-named initiative's projection would otherwise reuse the
				// first initiative's spec and tickets. The issue title is the
				// initiative's H1, as the create wrote it.
				if (spec.label !== undefined && found.title !== spec.title) {
					throw new TrackerError(
						`${spec.plan} spec is titled ${JSON.stringify(found.title)} but this initiative is ${JSON.stringify(spec.title)}; the stem ${spec.plan} belongs to a different initiative (publish from a differently named initiative file or use a distinct stem)`,
						2,
					);
				}
				specRefByPlan.set(spec.plan, found.ref);
				return found.ref;
			}
			const create = [
				"issue",
				"create",
				"--repo",
				repo,
				"--title",
				spec.title,
				"--label",
				label,
				"--body-file",
				bodyFile(spec.body),
			];
			const ref = createdRef(await write(create), create);
			specRefByPlan.set(spec.plan, ref);
			return ref;
		},

		async publishTaskIssue(ticket, blockers) {
			if (plan !== undefined) assertPublishLimits(plan.waves);
			const parent = specRefByPlan.get(ticket.plan);
			if (parent === undefined) {
				throw new TrackerError(
					`publishTaskIssue for spec ${JSON.stringify(ticket.plan)} has no spec issue: publishSpec must run first`,
					1,
				);
			}
			const create = [
				"issue",
				"create",
				"--repo",
				repo,
				"--title",
				ticket.task === "" ? ticket.title : `${ticket.task}. ${ticket.title}`,
			];
			const own = ticket.labels;
			for (const label of own !== undefined && own.length > 0 ? own : [labels.kind.task]) {
				create.push("--label", label);
			}
			if (ticket.state !== undefined) {
				create.push("--label", triageName(labels, "state", ticket.state));
			}
			create.push("--body-file", bodyFile(ticket.body), "--parent", String(parent));
			const blockedBy = [...new Set(blockers)].sort((a, b) => a - b);
			if (blockedBy.length > 0) create.push("--blocked-by", blockedBy.join(","));
			return createdRef(await write(create), create);
		},

		async addEdge(child, blocker) {
			await write([
				"issue",
				"edit",
				String(child),
				"--repo",
				repo,
				"--add-blocked-by",
				String(blocker),
			]);
		},

		async reparent(child, parent) {
			await write(["issue", "edit", String(child), "--repo", repo, "--parent", String(parent)]);
		},

		async close(ref, comment, evidence) {
			if (evidence !== undefined && evidence !== "") {
				await write([
					"issue",
					"comment",
					String(ref),
					"--repo",
					repo,
					"--body-file",
					bodyFile(evidence),
				]);
			}
			await write(["issue", "close", String(ref), "--repo", repo, "--comment", comment]);
		},

		async block(ref, reason) {
			await write([
				"issue",
				"edit",
				String(ref),
				"--repo",
				repo,
				"--add-label",
				labels.execution.gap,
			]);
			await write([
				"issue",
				"comment",
				String(ref),
				"--repo",
				repo,
				"--body-file",
				bodyFile(`Gap: ${reason}`),
			]);
		},

		/**
		 * One read (`issue view --json labels`) and at most one edit. The
		 * removal half is, per requested group, the resolved names the issue now
		 * carries minus the requested one; the add half is the requested names
		 * it does not yet carry. A group the change leaves alone removes nothing,
		 * so its labels stay, and labels outside the two groups always stay. An
		 * empty change reads and writes nothing. Under `refuse`, a different
		 * resolved name of a requested group throws instead of editing.
		 */
		async applyState(ref, change, onConflict = "replace") {
			if (change.state === undefined && change.category === undefined) return;
			const state = change.state === undefined ? null : triageName(labels, "state", change.state);
			const category =
				change.category === undefined ? null : triageName(labels, "category", change.category);
			const view = ["issue", "view", String(ref), "--repo", repo, "--json", "labels"];
			const current = new Set(labelNames(await run(view), view));
			if (onConflict === "refuse") {
				for (const name of current) {
					if (superseded(labels, name, state, category)) {
						throw new TrackerError(
							`issue #${ref} already carries ${name} — pass --force to replace it`,
							2,
						);
					}
				}
			}
			const remove = [...current].filter((name) => superseded(labels, name, state, category));
			const add = [state, category].filter((name) => name !== null && !current.has(name));
			if (remove.length === 0 && add.length === 0) return;
			const edit = ["issue", "edit", String(ref), "--repo", repo];
			if (remove.length > 0) edit.push("--remove-label", remove.join(","));
			if (add.length > 0) edit.push("--add-label", add.join(","));
			await write(edit);
		},

		async comment(ref, text) {
			await write(["issue", "comment", String(ref), "--repo", repo, "--body-file", bodyFile(text)]);
		},

		/**
		 * One read (`issue view --json body`) and at most one edit: a body that
		 * differs only in line endings is the same body, and an equal one writes
		 * nothing, so a rerun on an unchanged body costs the read alone. The new
		 * body travels verbatim through a body file, as a create's does.
		 */
		async updateBody(ref, body) {
			const view = ["issue", "view", String(ref), "--repo", repo, "--json", "body"];
			const current = readObject(await run(view), view)["body"];
			if (typeof current === "string" && normalizeNewlines(current) === normalizeNewlines(body)) {
				return false;
			}
			await write(["issue", "edit", String(ref), "--repo", repo, "--body-file", bodyFile(body)]);
			return true;
		},

		/** One read (`issue view --json body`), the same call shape `updateBody` compares against. */
		async readBody(ref) {
			const view = ["issue", "view", String(ref), "--repo", repo, "--json", "body"];
			const body = readObject(await run(view), view)["body"];
			if (typeof body !== "string") {
				throw new TrackerError(
					`gh ${view.join(" ")} printed a body this backend could not read`,
					1,
					view,
				);
			}
			return body;
		},

		async listTaskIssues() {
			// One list per label that marks a ticket, the kind's first: gh ANDs the
			// labels one `issue list` carries, so the two kinds cannot share a
			// call. An issue wearing both labels comes back twice and is one ticket.
			const tickets: TaskIssue[] = [];
			const seen = new Set<Ref>();
			for (const label of taskIssueLabels) {
				const list = [
					"issue",
					"list",
					"--repo",
					repo,
					"--label",
					label,
					"--state",
					"all",
					"--limit",
					"500",
					"--json",
					"number,title,state,body,assignees,labels,parent,blockedBy",
				];
				for (const issue of readArray(await run(list), list)) {
					if (!isRecord(issue) || typeof issue["number"] !== "number") continue;
					if (seen.has(issue["number"])) continue;
					const taskIssue = taskIssueOf(issue, labels.execution.gap);
					if (taskIssue === null) continue;
					seen.add(taskIssue.ref);
					tickets.push(taskIssue);
				}
			}
			tickets.sort((a, b) => byString(a.plan, b.plan) || a.ref - b.ref);
			return tickets;
		},

		async listAttention() {
			// One list over every open issue and one over every open PR: the
			// buckets need the unlabeled items too, so no label filters either
			// call. gh spaces issues and PRs over one number space, so the two
			// lists never collide on a ref.
			const items: AttentionItem[] = [];
			const issueList = [
				"issue",
				"list",
				"--repo",
				repo,
				"--state",
				"open",
				"--limit",
				"500",
				"--json",
				"number,title,labels,createdAt",
			];
			for (const entry of readArray(await run(issueList), issueList)) {
				const item = attentionItem(entry, labels, false);
				if (item !== null) items.push(item);
			}
			const prList = [
				"pr",
				"list",
				"--repo",
				repo,
				"--state",
				"open",
				"--limit",
				"500",
				"--json",
				"number,title,labels,createdAt,authorAssociation",
			];
			for (const entry of readArray(await run(prList), prList)) {
				const item = attentionItem(entry, labels, true);
				if (item !== null) items.push(item);
			}
			// Bucket three is per needs-info item: the label-applied event and
			// the comments of that one issue decide it, so only those issues
			// cost the two extra reads.
			for (const item of items) {
				if (item.stateRoles.includes("needs-info")) {
					item.reporterActivity = await reporterSpoke(repo, labels, run, item.ref);
				}
			}
			items.sort((a, b) => byString(a.createdAt, b.createdAt) || a.ref - b.ref);
			return items;
		},

		async claim(ref, who) {
			await write(["issue", "edit", String(ref), "--repo", repo, "--add-assignee", who]);
		},

		dispose() {
			if (tempDir === null) return;
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = null;
		},
	};
}

/** The resolved name of a state or category role; anything else is a contract violation, not a tracker failure. */
function triageName(labels: ResolvedLabels, group: "state" | "category", role: string): string {
	const name = (labels[group] as Record<string, string>)[role];
	if (name === undefined) {
		throw new Error(
			`applyState: ${JSON.stringify(role)} is not a ${group} role of the resolved labels`,
		);
	}
	return name;
}

/**
 * True when the label `name` the issue carries makes room for a requested
 * one: it is a resolved state name and a state is requested that it is not,
 * or a resolved category name and a category is requested that it is not.
 * A group the change leaves alone removes nothing, so its labels stay.
 */
function superseded(
	labels: ResolvedLabels,
	name: string,
	state: string | null,
	category: string | null,
): boolean {
	if (state !== null && isGroupName(labels.state, name)) return name !== state;
	if (category !== null && isGroupName(labels.category, name)) return name !== category;
	return false;
}

/** True when `name` is one of the resolved names of a triage group. */
function isGroupName(group: Readonly<Record<string, string>>, name: string): boolean {
	return Object.values(group).includes(name);
}

/** The label names `gh issue view --json labels` printed; anything else is a failure naming the command. */
function labelNames(result: RunGhResult, args: string[]): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		parsed = undefined;
	}
	const labels = isRecord(parsed) ? parsed["labels"] : undefined;
	if (!Array.isArray(labels)) {
		throw new TrackerError(
			`gh ${args.join(" ")} printed labels this backend could not read: ${result.stdout.trim()}`,
			1,
			args,
			result.stderr,
		);
	}
	return names(labels);
}

/** Exit code 3 for a check command that produced no exit status: gh is not installed, or something else kept it from running. */
function spawnFailure(result: RunGhResult, args: string[]): TrackerError {
	const error = result.error;
	if (error !== undefined && hasCode(error, "ENOENT")) {
		return new TrackerError(GH_NOT_FOUND_MESSAGE, 3, args, result.stderr);
	}
	return new TrackerError(
		`gh could not run: ${error?.message ?? "no exit status"}`,
		3,
		args,
		result.stderr,
	);
}

/** The result of the command behind a probe's state: probeGh keeps it, so a null here is a bug in probeGh, not a gh failure. */
function probeResult(result: RunGhResult | null): RunGhResult {
	if (result === null) throw new Error("probeGh returned no result for the command that failed");
	return result;
}

/** True when `gh --version` names a version below GH_FLOOR, or none at all: the floor is a requirement, so an unreadable version does not pass. */
export function belowFloor(stdout: string): boolean {
	const match = VERSION_RE.exec(stdout);
	if (match === null) return true;
	for (let i = 0; i < 3; i += 1) {
		const part = Number(match[i + 1]);
		const floor = FLOOR[i];
		if (Number.isNaN(part) || floor === undefined) return true;
		if (part !== floor) return part < floor;
	}
	return false;
}

/** The version `gh --version` printed as `X.Y.Z`, or the empty string when its line does not parse. */
export function ghVersion(stdout: string): string {
	const match = VERSION_RE.exec(stdout);
	return match === null ? "" : [match[1], match[2], match[3]].join(".");
}

/** The command as typed, its outcome, and its stderr: what a person needs to see what failed and rerun it. */
function failureMessage(args: string[], result: RunGhResult): string {
	const outcome =
		result.status === null
			? `could not run (${result.error?.message ?? "no exit status"})`
			: `exited with status ${result.status}`;
	const stderr = result.stderr.trim();
	return `gh ${args.join(" ")} ${outcome}${stderr === "" ? "" : `: ${stderr}`}`;
}

/**
 * True when `error` is `gh label create <name>` refused because the repository
 * already carries the label. The phrase is matched with the name in quotes, so
 * the same words naming another label stay a failure.
 */
function alreadyCarried(name: string, error: unknown): boolean {
	if (!(error instanceof TrackerError) || error.exitCode !== 1) return false;
	return error.stderr?.includes(`label with name "${name}" already exists`) ?? false;
}

/** The stdout as a JSON list; anything else is a failure naming the command and what it printed. */
function readArray(result: RunGhResult, args: string[]): unknown[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		parsed = undefined;
	}
	if (!Array.isArray(parsed)) {
		throw new TrackerError(
			`gh ${args.join(" ")} printed a JSON list this backend could not read: ${result.stdout.trim()}`,
			1,
			args,
			result.stderr,
		);
	}
	return parsed;
}

/**
 * The entries `gh label list --json name` printed, as readArray reads them,
 * except that no stdout at all is a repository carrying no label: gh prints
 * nothing for zero labels, where an `issue list` over zero issues prints
 * `[]`. GitHub seeds a new repository's labels in the background, so a
 * repository created a moment before lists exactly that.
 */
function readLabelList(result: RunGhResult, args: string[]): unknown[] {
	return result.stdout.trim() === "" ? [] : readArray(result, args);
}

/** The issue whose body carries `Spec: <stem>` (a legacy `Plan: <stem>` line matches too) and no `Task:` line, with its title, or null when the list holds none: an issue with a `Task:` line is a task issue of the same stem, never its spec. */
function specIssue(
	result: RunGhResult,
	args: string[],
	stem: string,
): { ref: Ref; title: unknown } | null {
	for (const issue of readArray(result, args)) {
		if (
			!isRecord(issue) ||
			typeof issue["number"] !== "number" ||
			typeof issue["body"] !== "string"
		) {
			continue;
		}
		if (
			(lineValue(issue["body"], "Spec") ?? lineValue(issue["body"], "Plan")) === stem &&
			lineValue(issue["body"], "Task") === undefined
		) {
			return { ref: issue["number"], title: issue["title"] };
		}
	}
	return null;
}

/** The issue number in the URL `gh issue create` printed; stdout without one is a failure. */
function createdRef(result: RunGhResult, args: string[]): Ref {
	const number = ISSUE_URL_RE.exec(result.stdout)?.[1];
	if (number === undefined) {
		throw new TrackerError(
			`gh ${args.join(" ")} printed no issue URL: ${result.stdout.trim()}`,
			1,
			args,
			result.stderr,
		);
	}
	return Number(number);
}

function taskIssueOf(issue: Record<string, unknown>, gapLabel: string): TaskIssue | null {
	const ref = issue["number"];
	if (typeof ref !== "number") return null;
	const body = typeof issue["body"] === "string" ? issue["body"] : "";
	const task = lineValue(body, "Task");
	if (task === undefined) return null;
	const title = typeof issue["title"] === "string" ? issue["title"] : "";
	return {
		ref,
		plan: lineValue(body, "Spec") ?? lineValue(body, "Plan") ?? "",
		task,
		wave: parseWave(lineValue(body, "Wave")),
		title: lineValue(body, "Delivers") || title,
		open: issue["state"] === "OPEN",
		assignee: firstLogin(issue["assignees"]),
		gap: names(issue["labels"]).includes(gapLabel),
		blockers: blockerNumbers(issue["blockedBy"]),
		parent: parentRef(issue["parent"]),
	};
}

/**
 * One listed issue or PR as the attention read model, or null when the entry
 * carries no number. The state roles map through the resolved vocabulary, so
 * a renamed label still reads and a foreign one never does.
 */
function attentionItem(
	entry: unknown,
	labels: ResolvedLabels,
	isPr: boolean,
): AttentionItem | null {
	if (!isRecord(entry) || typeof entry["number"] !== "number") return null;
	const carried = names(entry["labels"]);
	const state = attentionState(labels, carried);
	return {
		ref: entry["number"],
		title: typeof entry["title"] === "string" ? entry["title"] : "",
		labels: carried,
		stateRoles: state.roles,
		conflict: state.conflict,
		createdAt: typeof entry["createdAt"] === "string" ? entry["createdAt"] : "",
		authorAssociation:
			isPr && typeof entry["authorAssociation"] === "string" ? entry["authorAssociation"] : null,
		isPr,
		reporterActivity: false,
	};
}

/**
 * True when the issue's reporter commented after the resolved needs-info
 * label last went on. The latest `labeled` event for that label names the
 * application, and one comment authored by the issue's reporter after that
 * instant is the activity bucket three waits for. No such event reads as
 * never applied: without the instant there is nothing to compare against,
 * so the item stays out.
 */
async function reporterSpoke(
	repo: string,
	labels: ResolvedLabels,
	run: (args: string[]) => Promise<RunGhResult>,
	ref: Ref,
): Promise<boolean> {
	const eventsArgs = ["api", `repos/${repo}/issues/${ref}/events`];
	const applied = lastLabeledAt(
		readArray(await run(eventsArgs), eventsArgs),
		labels.state["needs-info"],
	);
	if (applied === null) return false;
	const viewArgs = ["issue", "view", String(ref), "--repo", repo, "--json", "author,comments"];
	const view = await run(viewArgs);
	const reporter = issueReporter(view, viewArgs);
	if (reporter === null) return false;
	return commentTimes(view, viewArgs).some(
		(comment) =>
			comment.login.toLowerCase() === reporter.toLowerCase() &&
			afterInstant(comment.createdAt, applied),
	);
}

/** The `created_at` of the last `labeled` event for `name`, or null when the events carry none. */
function lastLabeledAt(events: unknown[], name: string): string | null {
	let found: string | null = null;
	for (const event of events) {
		if (!isRecord(event) || event["event"] !== "labeled") continue;
		const label = event["label"];
		if (!isRecord(label) || label["name"] !== name) continue;
		if (typeof event["created_at"] === "string") found = event["created_at"];
	}
	return found;
}

/** The reporter's login from one `issue view --json author,comments`, or null when the output does not name one. */
function issueReporter(result: RunGhResult, args: string[]): string | null {
	const parsed = readObject(result, args);
	const author = parsed["author"];
	return isRecord(author) && typeof author["login"] === "string" ? author["login"] : null;
}

/** The `{login, createdAt}` pairs of one `issue view --json author,comments`; a comment with no author or time contributes nothing. */
function commentTimes(result: RunGhResult, args: string[]): { login: string; createdAt: string }[] {
	const list = readObject(result, args)["comments"];
	if (!Array.isArray(list)) {
		throw new TrackerError(
			`gh ${args.join(" ")} printed comments this backend could not read: ${result.stdout.trim()}`,
			1,
			args,
			result.stderr,
		);
	}
	return list.flatMap((entry) => {
		if (!isRecord(entry)) return [];
		const author = entry["author"];
		if (!isRecord(author) || typeof author["login"] !== "string") return [];
		if (typeof entry["createdAt"] !== "string") return [];
		return [{ login: author["login"], createdAt: entry["createdAt"] }];
	});
}

/** The stdout as one JSON object, or a failure naming the command and what it printed. */
function readObject(result: RunGhResult, args: string[]): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		parsed = undefined;
	}
	if (!isRecord(parsed)) {
		throw new TrackerError(
			`gh ${args.join(" ")} printed an object this backend could not read: ${result.stdout.trim()}`,
			1,
			args,
			result.stderr,
		);
	}
	return parsed;
}

/** True when the ISO instant `a` parses later than `b`; an instant that does not parse is never after. */
function afterInstant(a: string, b: string): boolean {
	const at = Date.parse(a);
	const by = Date.parse(b);
	return !Number.isNaN(at) && !Number.isNaN(by) && at > by;
}

/** The parent issue's number, or null when the issue has none: the field is null or absent, or carries no number. */
function parentRef(value: unknown): Ref | null {
	return isRecord(value) && typeof value["number"] === "number" ? value["number"] : null;
}

/**
 * The blockers of one issue as `gh issue list --json blockedBy` prints the
 * field: a connection, `{ nodes, totalCount }`, each node the blocking issue
 * with its own `number`. gh unwraps the `labels` and `assignees` connections
 * to their nodes but prints this one whole, as it prints `subIssues`. A bare
 * list of issues is read as well; anything else is no blocker rather than a
 * failure of the list, because a ref the tracker cannot read is unknown, and
 * an unknown ref never blocks. The refs keep the connection's order.
 * `totalCount` is not read: gh asks the connection for as many nodes as a
 * ticket may hold (`MAX_TASKS_PER_WAVE`, which `assertPublishLimits` keeps a
 * publish within), so `nodes` is never a cut page.
 */
function blockerNumbers(value: unknown): number[] {
	if (isRecord(value) && Array.isArray(value.nodes)) return numbers(value.nodes);
	return numbers(value);
}

/** The text with CRLF and CR line endings as LF: the comparison form of every body this backend reads or writes. */
function normalizeNewlines(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

/** The trimmed value after `Key:` on the first line of `body` that starts with it, or undefined when there is none. */
function lineValue(body: string, key: string): string | undefined {
	for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
		if (line.startsWith(`${key}:`)) return line.slice(key.length + 1).trim();
	}
	return undefined;
}

/** `Wave:` as a number, or null when empty or not an integer. */
function parseWave(value: string | undefined): number | null {
	return value !== undefined && /^-?\d+$/.test(value) ? Number(value) : null;
}

function firstLogin(value: unknown): string | null {
	if (!Array.isArray(value)) return null;
	for (const entry of value) {
		if (isRecord(entry) && typeof entry["login"] === "string") return entry["login"];
	}
	return null;
}

function names(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) =>
		isRecord(entry) && typeof entry["name"] === "string" ? [entry["name"]] : [],
	);
}

function numbers(value: unknown): number[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) =>
		isRecord(entry) && typeof entry["number"] === "number" ? [entry["number"]] : [],
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Plain string comparison (`<`/`>`), never locale order. */
function byString(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
