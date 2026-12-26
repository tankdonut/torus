import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Sandbox first, before any import (the tests/tracker.test.mjs convention):
// TORUS_HOME derives every state path, and ambient TORUS_* exports from the
// running session must not leak in. No test here reaches the real gh: every
// backend is built through backend(), which injects a recording runner,
// except the default-runner test, which spawns a `gh` shim that is the only
// executable on PATH for its duration.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-tracker-test-"));
delete process.env.TORUS_STATE_DIR;
delete process.env.TORUS_SCRATCH_DIR;
delete process.env.TORUS_TRACKER;
process.env.TORUS_HOME = HOME;

const { TrackerError } = await import("../extensions/tracker/errors.ts");
const { LABEL_VOCABULARY } = await import("../extensions/tracker/labels.ts");
const { parseSpec } = await import("../extensions/specgrammar.ts");
const { decisionSpecBody, decisionTicketBody, specBody, taskIssueBody } = await import(
	"../extensions/tracker/core.ts"
);
const { parseRoadmap } = await import("../extensions/tracker/roadmap.ts");
const {
	GH_FLOOR,
	assertDecisionLimits,
	assertPublishLimits,
	createGithubBackend,
	probeGh,
	spacingFor,
} = await import("../extensions/tracker/github.ts");

const REPO = "acme/widgets";
const STEM = "tracker-plan";
/** The names every group resolves to under the defaults, what `resolveLabels` returns with no override. */
const DEFAULT_LABELS = {
	kind: { spec: "torus:spec", task: "torus:task" },
	execution: { gap: "torus:gap" },
	state: {
		"needs-triage": "needs-triage",
		"needs-info": "needs-info",
		"ready-for-agent": "ready-for-agent",
		"ready-for-human": "ready-for-human",
		wontfix: "wontfix",
	},
	category: { bug: "bug", enhancement: "enhancement" },
	decision: {
		decision: "torus:decision",
		research: "torus:decision/research",
		prototype: "torus:decision/prototype",
		grilling: "torus:decision/grilling",
		task: "torus:decision/task",
	},
};
const PARSED = parseSpec(
	readFileSync(new URL("fixtures/tracker-plan.md", import.meta.url), "utf8"),
);
const TASK_2 = PARSED.waves[0].tasks[1];
const RESUME_MESSAGE =
	"rate limited by GitHub: rerun the same command to resume; already-published task issues are skipped";
const UPGRADE_MESSAGE = `upgrade gh: the sub-issue and dependency flags and the blockedBy read were verified on ${GH_FLOOR}`;

const LABEL_LIST = ["label", "list", "--repo", REPO, "--json", "name", "--limit", "200"];
const SPEC_LIST = [
	"issue",
	"list",
	"--repo",
	REPO,
	"--label",
	"torus:spec",
	"--state",
	"all",
	"--limit",
	"500",
	"--json",
	"number,title,body,labels",
];
/** The `issue list` that reads the tickets back: `label` is the one label it filters by. */
const ticketList = (label) => [
	"issue",
	"list",
	"--repo",
	REPO,
	"--label",
	label,
	"--state",
	"all",
	"--limit",
	"500",
	"--json",
	"number,title,state,body,assignees,labels,parent,blockedBy",
];
const TICKET_LIST = ticketList("torus:task");
/** The retired kind label repositories published under; `listTaskIssues` reads it as well. */
const LEGACY_LIST = ticketList("torus:ticket");
/** `listTaskIssues` lists once per label that marks a task issue: the kind's, its legacy default, then the decision label an initiative projection's task issues wear. */
const TICKET_LISTS = [TICKET_LIST, LEGACY_LIST, ticketList("torus:decision")];
/** The `issue list` that looks for an initiative's spec by the decision label. */
const DECISION_SPEC_LIST = SPEC_LIST.map((arg, index, argv) =>
	argv[index - 1] === "--label" ? "torus:decision" : arg,
);
/**
 * `blockedBy` as `gh issue list --json` prints it (gh 2.104.0): a connection,
 * its nodes the blocking issues and its total their count. gh unwraps the
 * `labels` and `assignees` connections to their nodes, but prints this one
 * whole, as it prints `subIssues`. `issueBody` answers an `issue view` that
 * asks for the body alone.
 */
const connection = (...numbers) => ({
	nodes: numbers.map((number) => ({ number })),
	totalCount: numbers.length,
});

/** Every backend backend() built, so the after() hook can dispose them all. */
const backends = [];
const tmpDirs = [];

/** A temp directory the after() hook removes. */
function tmpDir(prefix) {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

after(() => {
	for (const tracker of backends) tracker.dispose();
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
	rmSync(HOME, { recursive: true, force: true });
});

/**
 * A recording runner answering from `script`: `version` (the `gh --version`
 * stdout), `authStatus`, `createUrls` (a queue for `issue create`, then 8, 9,
 * ... after the default 7), `labelList`, `issueList`, and `overrides(args)`,
 * consulted first, for failure cases. Every argv is recorded in order with
 * its call time; a `--body-file` is read at call time and recorded alongside.
 */
function recorder(script) {
	const calls = [];
	let last = 6;
	const runGh = (args) => {
		const call = { args, at: performance.now() };
		const bodyFileAt = args.indexOf("--body-file");
		if (bodyFileAt !== -1) call.body = readFileSync(args[bodyFileAt + 1], "utf8");
		call.result = answer(args);
		calls.push(call);
		return call.result;
	};
	function answer(args) {
		const override = script.overrides?.(args);
		if (override !== undefined) return override;
		if (args[0] === "--version") {
			return {
				status: 0,
				stdout: script.version ?? "gh version 2.104.0 (2026-11-16)\n",
				stderr: "",
			};
		}
		if (args[0] === "auth") {
			return { status: script.authStatus ?? 0, stdout: "", stderr: script.authStderr ?? "" };
		}
		if (args[0] === "label" && args[1] === "list") {
			return { status: 0, stdout: JSON.stringify(script.labelList ?? []), stderr: "" };
		}
		if (args[0] === "issue" && args[1] === "list") {
			return { status: 0, stdout: JSON.stringify(script.issueList ?? []), stderr: "" };
		}
		if (args[0] === "issue" && args[1] === "view") {
			if (args[args.indexOf("--json") + 1] === "body") {
				return { status: 0, stdout: JSON.stringify({ body: script.issueBody ?? "" }), stderr: "" };
			}
			const labels = (script.issueView ?? []).map((name) => ({ name }));
			return { status: 0, stdout: JSON.stringify({ labels }), stderr: "" };
		}
		if (args[0] === "issue" && args[1] === "create") {
			const queue = script.createUrls ?? [];
			const url =
				queue.length > 0 ? queue.shift() : `https://github.com/${REPO}/issues/${last + 1}`;
			last = Number(/\/issues\/(\d+)/.exec(url)?.[1] ?? last);
			return { status: 0, stdout: `${url}\n`, stderr: "" };
		}
		return { status: 0, stdout: "", stderr: "" };
	}
	return { runGh, calls, argv: () => calls.map((call) => call.args) };
}

/** A backend over a recording runner, always: `extra` cannot replace the runner. Collected for the after() hook. */
function backend(script = {}, extra = {}) {
	const rec = recorder(script);
	const tracker = createGithubBackend({
		repo: REPO,
		labels: DEFAULT_LABELS,
		spacingMs: 0,
		...extra,
		runGh: rec.runGh,
	});
	backends.push(tracker);
	return { tracker, rec, argv: rec.argv };
}

/** The recorded argv with every `--body-file` path replaced by a placeholder. */
function shape(args) {
	const out = [...args];
	const at = out.indexOf("--body-file");
	if (at !== -1) out[at + 1] = "<body-file>";
	return out;
}

const shapes = (rec) => rec.calls.map((call) => shape(call.args));

/** The argv of the `gh label create` the tests expect: name, color, description. */
const labelCreate = (name, color, description) => [
	"label",
	"create",
	name,
	"--repo",
	REPO,
	"--color",
	color,
	"--description",
	description,
];

const specInput = (stem = STEM) => ({
	plan: stem,
	title: PARSED.title,
	body: specBody(PARSED, stem),
});

const ticketInput = (task = TASK_2, stem = STEM) => ({
	plan: stem,
	task: task.id,
	wave: task.wave,
	title: task.title,
	body: taskIssueBody(task, stem),
});

/** A wave of `count` bare tasks: only the count and the id matter to the limits. */
function wave(id, count) {
	return {
		id,
		tasks: Array.from({ length: count }, (_, index) => ({
			id: String(index + 1),
			line: index + 1,
			wave: id,
			title: `Task ${index + 1}`,
			state: "open",
			detail: {},
		})),
	};
}

function spawnError(code, message) {
	const error = new Error(message);
	error.code = code;
	return error;
}

function isTrackerError(error, exitCode) {
	return error instanceof TrackerError && error.exitCode === exitCode;
}

// ---- once per run ----

test("probeGh answers the same probe from an async and a sync runner, and stops at the version fault", async () => {
	const asyncRunner = (version, auth) => (args) =>
		Promise.resolve(
			args[0] === "--version"
				? {
						status: version === null ? null : 0,
						stdout: version === null ? "" : `gh version ${version} (stub)`,
						stderr: "",
					}
				: { status: auth, stdout: "", stderr: "" },
		);
	const syncRunner = (version, auth) => (args) =>
		args[0] === "--version"
			? {
					status: version === null ? null : 0,
					stdout: version === null ? "" : `gh version ${version} (stub)`,
					stderr: "",
				}
			: { status: auth, stdout: "", stderr: "" };
	const cases = [
		{ version: GH_FLOOR, auth: 0, state: "ok" },
		{ version: "2.103.0", auth: 0, state: "old" },
		{ version: null, auth: 0, state: "missing" },
		{ version: GH_FLOOR, auth: 1, state: "unauthenticated" },
	];
	for (const [name, runner] of [
		["async", asyncRunner],
		["sync", syncRunner],
	]) {
		for (const { version, auth, state } of cases) {
			const probed = await probeGh(runner(version, auth));
			assert.equal(probed.state, state, `${name}: ${version}/${auth}`);
			assert.equal(probed.version, version, `${name}: ${version}/${auth}`);
			assert.equal(
				probed.authResult !== null,
				state === "ok" || state === "unauthenticated",
				`auth runs only past the version fault: ${name}: ${version}/${auth}`,
			);
		}
	}
});

test("github: the version and auth checks run once, in that order, before the first command of any operation", async () => {
	const { tracker, rec } = backend();
	await tracker.ensureLabels(["torus:gap"]);
	await tracker.claim(9, "@me");
	await tracker.listTaskIssues();
	assert.deepEqual(
		rec.calls.slice(0, 2).map((call) => call.args),
		[["--version"], ["auth", "status"]],
	);
	assert.equal(
		rec.calls.filter((call) => call.args[0] === "--version" || call.args[0] === "auth").length,
		2,
	);
	assert.deepEqual(shapes(rec), [
		["--version"],
		["auth", "status"],
		LABEL_LIST,
		[
			"label",
			"create",
			"torus:gap",
			"--repo",
			REPO,
			"--color",
			"E99695",
			"--description",
			LABEL_VOCABULARY[2].description,
		],
		["issue", "edit", "9", "--repo", REPO, "--add-assignee", "@me"],
		...TICKET_LISTS,
	]);
});

test("github: a failed check runs again on the next operation instead of passing silently", async () => {
	const script = { authStatus: 1 };
	const { tracker, rec } = backend(script);
	await assert.rejects(
		() => tracker.claim(9, "@me"),
		(error) => isTrackerError(error, 3),
	);
	script.authStatus = 0;
	await tracker.claim(9, "@me");
	assert.deepEqual(shapes(rec), [
		["--version"],
		["auth", "status"],
		["--version"],
		["auth", "status"],
		["issue", "edit", "9", "--repo", REPO, "--add-assignee", "@me"],
	]);
});

// ---- labels ----

test("github: ensureLabels lists the labels, then creates each missing one with its vocabulary color and description", async () => {
	const { tracker, rec } = backend();
	await tracker.ensureLabels(["torus:spec", "torus:task", "torus:gap"]);
	assert.deepEqual(shapes(rec), [
		["--version"],
		["auth", "status"],
		LABEL_LIST,
		[
			"label",
			"create",
			"torus:spec",
			"--repo",
			REPO,
			"--color",
			"5319E7",
			"--description",
			"A torus spec published as the parent issue",
		],
		[
			"label",
			"create",
			"torus:task",
			"--repo",
			REPO,
			"--color",
			"0075CA",
			"--description",
			"One wave task of a published spec",
		],
		[
			"label",
			"create",
			"torus:gap",
			"--repo",
			REPO,
			"--color",
			"E99695",
			"--description",
			"Closed with a gap: a human decides; never on the frontier; does not block dependents",
		],
	]);
});

test("github: ensureLabels creates nothing for a label the repository already has, and each requested name once", async () => {
	const { tracker, rec } = backend({ labelList: [{ name: "bug" }, { name: "torus:task" }] });
	await tracker.ensureLabels(["torus:spec", "torus:task", "torus:gap", "torus:spec"]);
	assert.deepEqual(
		shapes(rec)
			.filter((args) => args[0] === "label" && args[1] === "create")
			.map((args) => args[2]),
		["torus:spec", "torus:gap"],
	);
});

test("github: ensureLabels colors a renamed role from its vocabulary entry and any other label generically", async () => {
	const labels = {
		...DEFAULT_LABELS,
		kind: { spec: "plan", task: "task" },
		execution: { gap: "gap-label" },
	};
	const { tracker, rec } = backend({}, { labels });
	await tracker.ensureLabels(["plan", "task", "gap-label", "torus:spec"]);
	assert.deepEqual(
		shapes(rec).filter((args) => args[1] === "create"),
		[
			[
				"label",
				"create",
				"plan",
				"--repo",
				REPO,
				"--color",
				"5319E7",
				"--description",
				"A torus spec published as the parent issue",
			],
			[
				"label",
				"create",
				"task",
				"--repo",
				REPO,
				"--color",
				"0075CA",
				"--description",
				"One wave task of a published spec",
			],
			[
				"label",
				"create",
				"gap-label",
				"--repo",
				REPO,
				"--color",
				"E99695",
				"--description",
				"Closed with a gap: a human decides; never on the frontier; does not block dependents",
			],
			["label", "create", "torus:spec", "--repo", REPO, "--color", "CCCCCC"],
		],
	);
});

test("github: init's label list is the fifteen resolved names, each created with its vocabulary color and description", async () => {
	const { tracker, rec } = backend();
	const names = [
		...Object.values(DEFAULT_LABELS.kind),
		...Object.values(DEFAULT_LABELS.execution),
		...Object.values(DEFAULT_LABELS.state),
		...Object.values(DEFAULT_LABELS.category),
		...Object.values(DEFAULT_LABELS.decision),
	];
	assert.equal(new Set(names).size, 15);
	await tracker.ensureLabels(names);
	const creates = shapes(rec).filter((args) => args[0] === "label" && args[1] === "create");
	assert.deepEqual(
		creates.map((args) => args[2]),
		names,
	);
	assert.deepEqual(creates, [
		labelCreate("torus:spec", "5319E7", "A torus spec published as the parent issue"),
		labelCreate("torus:task", "0075CA", "One wave task of a published spec"),
		labelCreate(
			"torus:gap",
			"E99695",
			"Closed with a gap: a human decides; never on the frontier; does not block dependents",
		),
		labelCreate("needs-triage", "D876E3", "A new issue a maintainer has yet to triage"),
		labelCreate("needs-info", "D876E3", "Waiting on the reporter for more information"),
		labelCreate("ready-for-agent", "D876E3", "Fully specified, ready for an agent to pick up"),
		labelCreate("ready-for-human", "D876E3", "Ready for a human to implement"),
		labelCreate("wontfix", "D876E3", "Will not be actioned"),
		labelCreate("bug", "FBCA04", "Something is broken or behaves wrongly"),
		labelCreate("enhancement", "FBCA04", "A new feature or an improvement"),
		labelCreate("torus:decision", "5319E7", "A decision task issue projected from an initiative"),
		labelCreate("torus:decision/research", "CCCCCC", "Decision type: a research spike"),
		labelCreate("torus:decision/prototype", "CCCCCC", "Decision type: a throwaway prototype"),
		labelCreate(
			"torus:decision/grilling",
			"CCCCCC",
			"Decision type: a grilling interview that fleshed out a request",
		),
		labelCreate("torus:decision/task", "CCCCCC", "Decision type: a task carved out of a decision"),
	]);
});

/** The fifteen default names `init` asks for, in its order: kind, execution, state, category, decision. */
const initNames = () => [
	...Object.values(DEFAULT_LABELS.kind),
	...Object.values(DEFAULT_LABELS.execution),
	...Object.values(DEFAULT_LABELS.state),
	...Object.values(DEFAULT_LABELS.category),
	...Object.values(DEFAULT_LABELS.decision),
];
/** The three of them that are also among the labels GitHub seeds every new repository with, in the background. */
const SEEDED = ["wontfix", "bug", "enhancement"];
/** What gh prints when `label create` names a label the repository already carries. */
const alreadyExists = (name) =>
	`label with name "${name}" already exists; use \`--force\` to update its color and description`;
/** The script of a backend whose `label create` of `name` fails with `stderr`. */
const refusedCreate = (name, stderr) => ({
	overrides: (args) =>
		args[0] === "label" && args[1] === "create" && args[2] === name
			? { status: 1, stdout: "", stderr }
			: undefined,
});
/** The recorded argv of every `label create`. */
const labelCreates = (rec) =>
	shapes(rec).filter((args) => args[0] === "label" && args[1] === "create");
/** A list that printed nothing at all: what `gh label list --json name` answers over zero labels. */
const EMPTY_LIST = { status: 0, stdout: "", stderr: "" };
/** The script of a backend whose `label list` answers `answer` instead of the script's list. */
const labelListAnswer = (answer) => ({
	overrides: (args) => (args[0] === "label" && args[1] === "list" ? answer : undefined),
});

test("github: ensureLabels counts a label as ensured when its create is refused with already exists, as on a repository GitHub is still seeding", async () => {
	// The list is read before any seed lands and shows nothing; each of the
	// three colliding seeds is in place by the time its create runs.
	const { tracker, rec } = backend({
		labelList: [],
		overrides: (args) =>
			args[0] === "label" && args[1] === "create" && SEEDED.includes(args[2])
				? { status: 1, stdout: "", stderr: `${alreadyExists(args[2])}\n` }
				: undefined,
	});
	const names = initNames();
	await tracker.ensureLabels(names);
	assert.deepEqual(
		labelCreates(rec).map((args) => args[2]),
		names,
		"every name was attempted, the three the repository already had included",
	);
	assert.ok(labelCreates(rec).every((args) => !args.includes("--force")));
	assert.equal(
		shapes(rec).filter((args) => args[0] === "label" && args[1] === "list").length,
		1,
		"the list is not read again",
	);
	assert.equal(new Set(names).size, 15, "what init prints as labels ensured");
});

test("github: ensureLabels reads a label list that printed nothing as no labels, and creates every requested name", async () => {
	// gh prints nothing at all for zero labels, where an issue list over zero
	// issues prints [], so a repository GitHub has not seeded yet lists empty.
	const { tracker, rec } = backend(labelListAnswer(EMPTY_LIST));
	const names = initNames();
	await tracker.ensureLabels(names);
	assert.deepEqual(shapes(rec).slice(0, 3), [["--version"], ["auth", "status"], LABEL_LIST]);
	assert.equal(shapes(rec).length, 18, "the list is read once and followed by fifteen creates");
	assert.deepEqual(
		labelCreates(rec).map((args) => args[2]),
		names,
		"nothing counted as present, so every name was attempted",
	);
});

test("github: ensureLabels still fails when the label list printed something that is not a JSON list, creating nothing", async () => {
	const { tracker, rec } = backend(
		labelListAnswer({ status: 0, stdout: "gh: network error\n", stderr: "" }),
	);
	await assert.rejects(
		() => tracker.ensureLabels(initNames()),
		(error) =>
			isTrackerError(error, 1) &&
			error.message ===
				"gh label list --repo acme/widgets --json name --limit 200 printed a JSON list this backend could not read: gh: network error" &&
			error.argv?.join(" ") === LABEL_LIST.join(" "),
	);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"], LABEL_LIST]);
});

test("github: an issue list that printed nothing still throws exit code 1 as unreadable, for the spec lookup and the ticket list alike", async () => {
	// Only the label list may print nothing: gh prints [] for zero issues, so
	// an empty stdout there is output this backend could not read, and a spec
	// is never created over it.
	const emptyIssueList = {
		overrides: (args) => (args[0] === "issue" && args[1] === "list" ? EMPTY_LIST : undefined),
	};
	const spec = backend(emptyIssueList);
	await assert.rejects(
		() => spec.tracker.publishSpec(specInput()),
		(error) =>
			isTrackerError(error, 1) &&
			error.message ===
				"gh issue list --repo acme/widgets --label torus:spec --state all --limit 500 --json number,title,body,labels printed a JSON list this backend could not read: " &&
			error.argv?.join(" ") === SPEC_LIST.join(" "),
	);
	assert.deepEqual(shapes(spec.rec), [["--version"], ["auth", "status"], SPEC_LIST]);
	const tickets = backend(emptyIssueList);
	await assert.rejects(
		() => tickets.tracker.listTaskIssues(),
		(error) =>
			isTrackerError(error, 1) &&
			error.message ===
				"gh issue list --repo acme/widgets --label torus:task --state all --limit 500 --json number,title,state,body,assignees,labels,parent,blockedBy printed a JSON list this backend could not read: " &&
			error.argv?.join(" ") === TICKET_LIST.join(" "),
	);
	assert.deepEqual(shapes(tickets.rec), [["--version"], ["auth", "status"], TICKET_LIST]);
});

test("github: ensureLabels still fails on a create that failed for any other reason, with its argv and stderr, and stops there", async () => {
	const stderr = "HTTP 403: Resource not accessible\n";
	const { tracker, rec } = backend(refusedCreate("bug", stderr));
	await assert.rejects(
		() => tracker.ensureLabels(initNames()),
		(error) => {
			assert.ok(isTrackerError(error, 1));
			assert.deepEqual(
				error.argv,
				labelCreate("bug", "FBCA04", "Something is broken or behaves wrongly"),
			);
			assert.equal(error.stderr, stderr);
			assert.equal(
				error.message,
				"gh label create bug --repo acme/widgets --color FBCA04 --description Something is broken or behaves wrongly exited with status 1: HTTP 403: Resource not accessible",
			);
			return true;
		},
	);
	assert.deepEqual(
		labelCreates(rec).map((args) => args[2]),
		initNames().slice(0, 9),
	);
});

test("github: ensureLabels fails when the create's already exists names a label other than the one it asked for", async () => {
	const other = backend(refusedCreate("torus:spec", `${alreadyExists("torus:ticket")}\n`));
	await assert.rejects(
		() => other.tracker.ensureLabels(initNames()),
		(error) => isTrackerError(error, 1) && error.stderr === `${alreadyExists("torus:ticket")}\n`,
	);
	// The requested name as the start of a longer one: the match ends on the closing quote.
	const longer = backend(refusedCreate("bug", `${alreadyExists("bugfix")}\n`));
	await assert.rejects(
		() => longer.tracker.ensureLabels(initNames()),
		(error) => isTrackerError(error, 1) && error.stderr === `${alreadyExists("bugfix")}\n`,
	);
});

test("github: ensureLabels follows a renamed triage label to its vocabulary entry, and creates a name no role resolves to generically", async () => {
	const labels = {
		...DEFAULT_LABELS,
		state: { ...DEFAULT_LABELS.state, "needs-info": "awaiting-info" },
		decision: { ...DEFAULT_LABELS.decision, research: "spike" },
	};
	const { tracker, rec } = backend({}, { labels });
	// The lookup keys on the resolved role names, so the vocabulary's own
	// "needs-info", its role renamed away, is a name no role resolves to.
	await tracker.ensureLabels(["awaiting-info", "spike", "needs-info", "help wanted"]);
	assert.deepEqual(
		shapes(rec).filter((args) => args[1] === "create"),
		[
			labelCreate("awaiting-info", "D876E3", "Waiting on the reporter for more information"),
			labelCreate("spike", "CCCCCC", "Decision type: a research spike"),
			["label", "create", "needs-info", "--repo", REPO, "--color", "CCCCCC"],
			["label", "create", "help wanted", "--repo", REPO, "--color", "CCCCCC"],
		],
	);
});

test("github: the backend spells no label in its source; every label in argv comes from the resolved names", () => {
	const source = readFileSync(new URL("../extensions/tracker/github.ts", import.meta.url), "utf8");
	assert.equal(/torus:(spec|ticket|gap)/.test(source), false);
	const labels = {
		...DEFAULT_LABELS,
		kind: { spec: "plan", task: "task" },
		execution: { gap: "blocked" },
	};
	const { tracker, rec } = backend({}, { labels });
	return tracker
		.publishSpec(specInput())
		.then((ref) => {
			assert.equal(ref, 7);
			return tracker.publishTaskIssue(ticketInput(), [7]);
		})
		.then(() => tracker.block(9, "fixture gap"))
		.then(() => {
			assert.equal(
				rec
					.argv()
					.some(
						(args) =>
							args.includes("torus:spec") ||
							args.includes("torus:ticket") ||
							args.includes("torus:gap"),
					),
				false,
			);
			assert.deepEqual(shapes(rec).slice(2), [
				[
					"issue",
					"list",
					"--repo",
					REPO,
					"--label",
					"plan",
					"--state",
					"all",
					"--limit",
					"500",
					"--json",
					"number,title,body,labels",
				],
				[
					"issue",
					"create",
					"--repo",
					REPO,
					"--title",
					"Tracker fixture",
					"--label",
					"plan",
					"--body-file",
					"<body-file>",
				],
				[
					"issue",
					"create",
					"--repo",
					REPO,
					"--title",
					"2. Parse the plan once",
					"--label",
					"task",
					"--body-file",
					"<body-file>",
					"--parent",
					"7",
					"--blocked-by",
					"7",
				],
				["issue", "edit", "9", "--repo", REPO, "--add-label", "blocked"],
				["issue", "comment", "9", "--repo", REPO, "--body-file", "<body-file>"],
			]);
		});
});

// ---- publish ----

test("github: publishSpec reads the spec issues by label, creates the spec when no Plan line matches, and parses the issue number from the URL", async () => {
	const { tracker, rec } = backend({
		issueList: [{ number: 3, body: "Spec: other-plan\n", labels: [{ name: "torus:spec" }] }],
	});
	assert.equal(await tracker.publishSpec(specInput()), 7);
	assert.deepEqual(shapes(rec), [
		["--version"],
		["auth", "status"],
		SPEC_LIST,
		[
			"issue",
			"create",
			"--repo",
			REPO,
			"--title",
			"Tracker fixture",
			"--label",
			"torus:spec",
			"--body-file",
			"<body-file>",
		],
	]);
	const create = rec.calls[3];
	assert.ok(create.body.includes("Spec: tracker-plan\n"), create.body);
	assert.equal(create.body, specBody(PARSED, STEM));
	assert.match(path.basename(path.dirname(create.args[9])), /^torus-tracker-/);
});

test("github: a second publishSpec for the same stem reuses the issue whose body carries its Plan line and creates nothing", async () => {
	const script = {};
	const { tracker, rec } = backend(script);
	assert.equal(await tracker.publishSpec(specInput()), 7);
	script.issueList = [
		{ number: 3, body: "Spec: other-plan\n", labels: [] },
		{
			number: 7,
			body: `Spec: ${STEM}\r\n\r\n## Destination\r\n`,
			labels: [{ name: "torus:spec" }],
		},
	];
	assert.equal(await tracker.publishSpec(specInput()), 7);
	assert.equal(rec.argv().filter((args) => args[1] === "create").length, 1);
	assert.deepEqual(shapes(rec).slice(4), [SPEC_LIST]);
});

test("github: a spec issue whose body carries the retired `Plan:` prefix is still reused on a rerun", async () => {
	const { tracker, rec } = backend({
		issueList: [{ number: 9, body: `Plan: ${STEM}\n`, labels: [{ name: "torus:spec" }] }],
	});
	assert.equal(await tracker.publishSpec(specInput()), 9);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"], SPEC_LIST]);
});

test("github: a reused spec issue becomes the --parent of the tickets published after it, as a created one does", async () => {
	const { tracker, rec } = backend({
		issueList: [{ number: 42, body: `Spec: ${STEM}\n`, labels: [{ name: "torus:spec" }] }],
	});
	assert.equal(await tracker.publishSpec(specInput()), 42);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"], SPEC_LIST]);
	assert.equal(await tracker.publishTaskIssue(ticketInput(), []), 7);
	assert.deepEqual(shape(rec.calls.at(-1).args), [
		"issue",
		"create",
		"--repo",
		REPO,
		"--title",
		"2. Parse the plan once",
		"--label",
		"torus:task",
		"--body-file",
		"<body-file>",
		"--parent",
		"42",
	]);
});

test("github: a Plan line is matched whole, so a stem that only prefixes another plan's stem is not reused", async () => {
	const { tracker, rec } = backend({
		issueList: [{ number: 3, body: `Spec: ${STEM}-2\n`, labels: [] }],
	});
	assert.equal(await tracker.publishSpec(specInput()), 7);
	assert.equal(rec.argv().filter((args) => args[1] === "create").length, 1);
});

test("github: publishTaskIssue creates a sub-issue of the spec, blocked by the deduplicated ascending blockers, or without --blocked-by when there are none", async () => {
	const { tracker, rec } = backend();
	await tracker.publishSpec(specInput());
	assert.equal(await tracker.publishTaskIssue(ticketInput(), [7, 7, 6]), 8);
	const create = rec.calls.at(-1);
	assert.deepEqual(shape(create.args), [
		"issue",
		"create",
		"--repo",
		REPO,
		"--title",
		"2. Parse the plan once",
		"--label",
		"torus:task",
		"--body-file",
		"<body-file>",
		"--parent",
		"7",
		"--blocked-by",
		"6,7",
	]);
	assert.ok(create.body.includes("Spec: tracker-plan\n"), create.body);
	assert.ok(create.body.includes("Task: 2\n"), create.body);
	assert.ok(create.body.includes("Wave: 1\n"), create.body);
	assert.equal(create.body, taskIssueBody(TASK_2, STEM));
	assert.equal(await tracker.publishTaskIssue(ticketInput(), []), 9);
	assert.deepEqual(shape(rec.calls.at(-1).args).slice(-2), ["--parent", "7"]);
	assert.equal(rec.calls.at(-1).args.includes("--blocked-by"), false);
});

test("github: a ticket with a state carries the resolved state name as one more --label, after the ticket label, and a renamed role under its new name", async () => {
	const { tracker, rec } = backend();
	await tracker.publishSpec(specInput());
	assert.equal(
		await tracker.publishTaskIssue({ ...ticketInput(), state: "ready-for-agent" }, []),
		8,
	);
	const create = rec.calls.at(-1);
	assert.deepEqual(shape(create.args), [
		"issue",
		"create",
		"--repo",
		REPO,
		"--title",
		"2. Parse the plan once",
		"--label",
		"torus:task",
		"--label",
		"ready-for-agent",
		"--body-file",
		"<body-file>",
		"--parent",
		"7",
	]);
	assert.equal(create.body, taskIssueBody(TASK_2, STEM));

	const labels = {
		...DEFAULT_LABELS,
		state: { ...DEFAULT_LABELS.state, "ready-for-agent": "grab-it" },
	};
	const renamed = backend({}, { labels });
	await renamed.tracker.publishSpec(specInput());
	await renamed.tracker.publishTaskIssue({ ...ticketInput(), state: "ready-for-agent" }, []);
	assert.deepEqual(shape(renamed.rec.calls.at(-1).args).slice(6, 10), [
		"--label",
		"torus:task",
		"--label",
		"grab-it",
	]);
	assert.equal(renamed.rec.calls.at(-1).args.includes("ready-for-agent"), false);
});

test("github: a ticket with a state outside the state group is refused before any gh call, with the message applyState gives", async () => {
	const { tracker, rec } = backend();
	await tracker.publishSpec(specInput());
	rec.calls.length = 0;
	await assert.rejects(
		() => tracker.publishTaskIssue({ ...ticketInput(), state: "bug" }, [7]),
		(error) => {
			assert.match(error.message, /is not a state role/);
			assert.equal(error.message, 'applyState: "bug" is not a state role of the resolved labels');
			return true;
		},
	);
	assert.equal(rec.calls.length, 0);
});

test("github: a ticket from a task without an id is titled by its title alone", async () => {
	const { tracker, rec } = backend();
	await tracker.publishSpec(specInput());
	const task = { ...TASK_2, id: "" };
	await tracker.publishTaskIssue(ticketInput(task), []);
	assert.equal(rec.calls.at(-1).args[5], "Parse the plan once");
});

test("github: publishTaskIssue before publishSpec for the stem throws exit code 1 naming the stem and records nothing", async () => {
	const { tracker, rec } = backend();
	await assert.rejects(
		() => tracker.publishTaskIssue(ticketInput(), [1]),
		(error) =>
			isTrackerError(error, 1) &&
			error.message.includes(STEM) &&
			error.message.includes("publishSpec must run first"),
	);
	assert.equal(rec.calls.length, 0);
});

test("github: a spec published for one stem does not parent the tickets of another", async () => {
	const { tracker, rec } = backend();
	await tracker.publishSpec(specInput("other-plan"));
	await assert.rejects(
		() => tracker.publishTaskIssue(ticketInput(TASK_2, STEM), []),
		(error) => isTrackerError(error, 1) && error.message.includes(STEM),
	);
	assert.equal(rec.calls.length, 4);
});

// ---- publish: an initiative projection ----

const ROADMAP_STEM = "initiative-sample";
const ROADMAP = parseRoadmap(
	readFileSync(new URL("fixtures/initiative-sample.md", import.meta.url), "utf8"),
).result;
const roadmapItem = (id) => {
	const item = ROADMAP.items.find((candidate) => candidate.id === id);
	assert.ok(item !== undefined, `the initiative fixture has no item ${id}`);
	return item;
};
const decisionSpec = (label = DEFAULT_LABELS.decision.decision) => ({
	plan: ROADMAP_STEM,
	title: ROADMAP.title,
	body: decisionSpecBody(ROADMAP, ROADMAP_STEM),
	label,
});
const roadmapTicket = (id, labels) => {
	const item = roadmapItem(id);
	return {
		plan: ROADMAP_STEM,
		task: item.id,
		wave: null,
		title: item.title,
		body: decisionTicketBody(item, ROADMAP_STEM),
		labels,
	};
};

test("github: a spec with a label of its own is listed by it, and an issue of the same stem that carries a Task line is a ticket, never the spec", async () => {
	const { tracker, rec } = backend({
		issueList: [
			{ number: 3, body: `Spec: ${ROADMAP_STEM}\nTask: R1\n`, labels: [] },
			{
				number: 4,
				title: "Harbor release pipeline",
				body: `Spec: ${ROADMAP_STEM}\nInitiative: ${ROADMAP_STEM}\n`,
				labels: [],
			},
		],
	});
	assert.equal(await tracker.publishSpec(decisionSpec()), 4);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"], DECISION_SPEC_LIST]);
	// A plan's spec is still read by the kind's spec label alone.
	rec.calls.length = 0;
	await tracker.publishSpec(specInput());
	assert.deepEqual(shapes(rec)[0], SPEC_LIST);
});

test("github: a spec with a label of its own that is titled after another initiative is refused (exit 2) naming both titles, before any write; a plan's spec is reused whatever its title", async () => {
	const { tracker, rec } = backend({
		issueList: [
			{
				number: 4,
				title: "Harbor telemetry pipeline",
				body: `Spec: ${ROADMAP_STEM}\nInitiative: ${ROADMAP_STEM}\n`,
				labels: [],
			},
		],
	});
	await assert.rejects(
		tracker.publishSpec(decisionSpec()),
		(error) =>
			isTrackerError(error, 2) &&
			error.message ===
				`${ROADMAP_STEM} spec is titled "Harbor telemetry pipeline" but this initiative is "Harbor release pipeline"; the stem ${ROADMAP_STEM} belongs to a different initiative (publish from a differently named initiative file or use a distinct stem)`,
	);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"], DECISION_SPEC_LIST]);

	// An initiative's spec whose title matches is reused, as before.
	const { tracker: same } = backend({
		issueList: [
			{
				number: 5,
				title: "Harbor release pipeline",
				body: `Spec: ${ROADMAP_STEM}\nInitiative: ${ROADMAP_STEM}\n`,
				labels: [],
			},
		],
	});
	assert.equal(await same.publishSpec(decisionSpec()), 5);

	// A plan's spec carries no label of its own and is reused by its Plan line alone.
	const { tracker: plan } = backend({
		issueList: [{ number: 6, title: "Renamed by hand", body: `Spec: ${STEM}\n`, labels: [] }],
	});
	assert.equal(await plan.publishSpec(specInput()), 6);
});

test("github: a spec with a label of its own is created wearing it, the resolved name and never the default", async () => {
	const labels = { ...DEFAULT_LABELS, decision: { ...DEFAULT_LABELS.decision, decision: "call" } };
	const { tracker, rec } = backend({}, { labels });
	assert.equal(await tracker.publishSpec(decisionSpec("call")), 7);
	const create = rec.calls.at(-1);
	assert.deepEqual(shape(create.args), [
		"issue",
		"create",
		"--repo",
		REPO,
		"--title",
		"Harbor release pipeline",
		"--label",
		"call",
		"--body-file",
		"<body-file>",
	]);
	assert.equal(shape(rec.calls[2].args)[5], "call");
	assert.equal(create.body, decisionSpecBody(ROADMAP, ROADMAP_STEM));
	assert.match(
		create.body,
		/^Spec: initiative-sample\nInitiative: initiative-sample\n\nDestination: /,
	);
	assert.match(
		create.body,
		/## Now\n- R1\. Pick the crash-report transport — planned\n- R4\. Generate the release feed from the manifest — in-flight\n\n## Next\n/,
	);
	assert.match(
		create.body,
		/## Decisions so far\n- D1 \(2026-11-04\): Adopted this initiative: Harbor ships as a self-contained, signed binary first/,
	);
	assert.ok(
		create.body.endsWith(
			"Lanes, item statuses, and the decision log live in initiative-sample.md; an item's ticket is open or closed as its status says, so the lanes are not repeated here.\n",
		),
	);
});

test("github: a ticket with labels of its own carries one --label per name, in place of the kind's ticket label, and keeps its parent and blockers as before", async () => {
	const { tracker, rec } = backend();
	await tracker.publishSpec(decisionSpec());
	assert.equal(
		await tracker.publishTaskIssue(
			roadmapTicket("R1", ["torus:decision", "torus:decision/research"]),
			[],
		),
		8,
	);
	const typed = rec.calls.at(-1);
	assert.deepEqual(shape(typed.args), [
		"issue",
		"create",
		"--repo",
		REPO,
		"--title",
		"R1. Pick the crash-report transport",
		"--label",
		"torus:decision",
		"--label",
		"torus:decision/research",
		"--body-file",
		"<body-file>",
		"--parent",
		"7",
	]);
	assert.equal(typed.body, decisionTicketBody(roadmapItem("R1"), ROADMAP_STEM));
	assert.equal(
		typed.body,
		[
			"Spec: initiative-sample",
			"Task: R1",
			"",
			"Delivers: Pick the crash-report transport",
			"",
			"Roadmap status: planned",
			"",
			"Note: candidates are a hosted endpoint and a mailto address; compare what each reveals about a crash",
			"",
			"---",
			"",
			"The transport decides how much crash context a report can carry, and every channel after it inherits that limit.",
			"",
		].join("\n"),
	);
	// An untyped item wears the decision label alone; a ticket without an
	// override, or with an empty list, wears the kind's ticket label as it
	// always did, blockers included.
	await tracker.publishTaskIssue(roadmapTicket("R2", ["torus:decision"]), [7]);
	assert.deepEqual(shape(rec.calls.at(-1).args).slice(5), [
		"R2. Grill the maintainers on update-prompt behavior",
		"--label",
		"torus:decision",
		"--body-file",
		"<body-file>",
		"--parent",
		"7",
		"--blocked-by",
		"7",
	]);
	assert.doesNotMatch(rec.calls.at(-1).body, /\nNote: /);
	await tracker.publishSpec(specInput());
	await tracker.publishTaskIssue(ticketInput(), []);
	assert.equal(shape(rec.calls.at(-1).args)[7], "torus:task");
	await tracker.publishTaskIssue({ ...ticketInput(), labels: [] }, []);
	assert.equal(shape(rec.calls.at(-1).args)[7], "torus:task");
});

test("github: listTaskIssues lists by the kind task label, its legacy default, and then the decision label, one call each, and an issue in both lists is one ticket", async () => {
	const ticket = (number, extra) => ({
		number,
		title: `${number}. Task`,
		state: "OPEN",
		body: `Spec: plan-${number}\nTask: ${number}\nWave: 1\nDelivers: Task ${number}\n`,
		assignees: [],
		labels: [{ name: "torus:ticket" }],
		parent: { number: 1 },
		blockedBy: connection(),
		...extra,
	});
	const planTickets = [ticket(8)];
	const decisionTickets = [
		ticket(9, {
			title: "R1. Pick the crash-report transport",
			body: `Spec: ${ROADMAP_STEM}\nTask: R1\nDelivers: Pick the crash-report transport\n`,
			labels: [{ name: "torus:decision" }],
		}),
		// The initiative's spec wears the decision label too, and carries no Task line.
		ticket(3, {
			title: "Harbor release pipeline",
			body: `Spec: ${ROADMAP_STEM}\nInitiative: ${ROADMAP_STEM}\n`,
			labels: [{ name: "torus:decision" }],
			parent: null,
		}),
		// An issue wearing both labels comes back in both lists and is one ticket.
		ticket(8, { labels: [{ name: "torus:ticket" }, { name: "torus:decision" }] }),
	];
	const { tracker, rec } = backend({
		overrides: (args) =>
			args[1] === "list"
				? {
						status: 0,
						stdout: JSON.stringify(
							args[5] === "torus:decision"
								? decisionTickets
								: args[5] === "torus:task"
									? planTickets
									: [],
						),
						stderr: "",
					}
				: undefined,
	});
	assert.deepEqual(
		(await tracker.listTaskIssues()).map((t) => [t.ref, t.plan, t.task, t.title]),
		[
			// listTaskIssues sorts by plan stem, and the renamed fixture's stem sorts first.
			[9, ROADMAP_STEM, "R1", "Pick the crash-report transport"],
			[8, "plan-8", "8", "Task 8"],
		],
	);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"], ...TICKET_LISTS]);

	// A task issue wearing the legacy kind label is still found: the legacy
	// default is one of the labels listTaskIssues lists by.
	const legacy = backend({
		overrides: (args) =>
			args[1] === "list"
				? {
						status: 0,
						stdout: JSON.stringify(
							args[5] === "torus:ticket"
								? [
										{
											number: 12,
											title: "12. Legacy",
											state: "OPEN",
											body: "Plan: tracker-plan\nTask: 12\nWave: 1\nDelivers: Legacy work\n",
											assignees: [],
											labels: [{ name: "torus:ticket" }],
											parent: { number: 1 },
											blockedBy: connection(),
										},
									]
								: [],
						),
						stderr: "",
					}
				: undefined,
	});
	assert.deepEqual(
		(await legacy.tracker.listTaskIssues()).map((t) => [t.ref, t.plan, t.task]),
		[[12, "tracker-plan", "12"]],
	);

	// The decision label is the resolved one: a renamed role lists by its new name.
	const labels = { ...DEFAULT_LABELS, decision: { ...DEFAULT_LABELS.decision, decision: "call" } };
	const renamed = backend({}, { labels });
	await renamed.tracker.listTaskIssues();
	assert.deepEqual(
		shapes(renamed.rec)
			.filter((args) => args[1] === "list")
			.map((args) => args[5]),
		["torus:task", "torus:ticket", "call"],
	);
});

test("github: addEdge records exactly one call: issue edit <child> --repo <repo> --add-blocked-by <blocker>", async () => {
	const { tracker, rec } = backend();
	await tracker.addEdge(9, 8);
	assert.deepEqual(shapes(rec), [
		["--version"],
		["auth", "status"],
		["issue", "edit", "9", "--repo", REPO, "--add-blocked-by", "8"],
	]);
});

test("github: reparent records exactly one write, issue edit <child> --repo <repo> --parent <parent>, spaced like the others", async () => {
	const { tracker, rec } = backend({}, { spacingMs: 20 });
	await tracker.claim(9, "@me");
	await tracker.reparent(9, 7);
	assert.deepEqual(shapes(rec), [
		["--version"],
		["auth", "status"],
		["issue", "edit", "9", "--repo", REPO, "--add-assignee", "@me"],
		["issue", "edit", "9", "--repo", REPO, "--parent", "7"],
	]);
	assert.ok(rec.calls[3].at - rec.calls[2].at >= 15, "reparent is a write: it waits the spacing");
});

// ---- read ----

test("github: listTaskIssues asks for the field list ending in blockedBy and derives every ticket field from the issues, parent included", async () => {
	const script = {
		issueList: [
			{
				number: 9,
				title: "1. Write the shared fixture",
				state: "OPEN",
				body: "Spec: tracker-plan\nTask: 1\nWave: 1\nDelivers: Write the shared fixture\n",
				assignees: [{ login: "ada" }, { login: "grace" }],
				labels: [{ name: "torus:ticket" }],
				parent: { number: 7 },
				blockedBy: connection(7, 8),
			},
			{
				number: 12,
				title: "4. Sync checkbox state",
				state: "CLOSED",
				body: "Spec: tracker-plan\r\nTask: 4\r\nWave: 2\r\n",
				assignees: [],
				labels: [{ name: "torus:ticket" }, { name: "torus:gap" }],
				parent: null,
				blockedBy: connection(),
			},
			{
				number: 15,
				title: "F1. Plan-compliance review",
				state: "OPEN",
				body: "Spec: other-plan\nTask: F1\nWave:\nDelivers: Plan-compliance review\n",
				assignees: [{ login: "bo" }],
				labels: [],
				parent: { number: 3 },
				blockedBy: connection(3, 4),
			},
			{
				number: 20,
				title: "not a ticket",
				state: "OPEN",
				body: "no headers here\n",
				assignees: [],
				labels: [],
				parent: null,
				blockedBy: connection(),
			},
			{
				number: 5,
				title: "2. Parse the plan once",
				state: "OPEN",
				body: "Spec: tracker-plan\nTask: 2\nWave: 1\n",
				assignees: [],
				labels: [],
				blockedBy: connection(),
			},
		],
	};
	const { tracker, rec } = backend(script);
	assert.deepEqual(await tracker.listTaskIssues(), [
		{
			ref: 15,
			plan: "other-plan",
			task: "F1",
			wave: null,
			title: "Plan-compliance review",
			open: true,
			gap: false,
			blockers: [3, 4],
			assignee: "bo",
			parent: 3,
		},
		{
			ref: 5,
			plan: STEM,
			task: "2",
			wave: 1,
			title: "2. Parse the plan once",
			open: true,
			gap: false,
			blockers: [],
			assignee: null,
			parent: null,
		},
		{
			ref: 9,
			plan: STEM,
			task: "1",
			wave: 1,
			title: "Write the shared fixture",
			open: true,
			gap: false,
			blockers: [7, 8],
			assignee: "ada",
			parent: 7,
		},
		{
			ref: 12,
			plan: STEM,
			task: "4",
			wave: 2,
			title: "4. Sync checkbox state",
			open: false,
			gap: true,
			blockers: [],
			assignee: null,
			parent: null,
		},
	]);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"], ...TICKET_LISTS]);
});

// ---- the blockedBy connection ----

/** One open ticket of the fixture plan as `issue list` prints it, wearing the `blockedBy` the test gives it. */
const listedTicket = (number, blockedBy) => ({
	number,
	title: `${number}. Task`,
	state: "OPEN",
	body: `Spec: ${STEM}\nTask: ${number}\nWave: 1\nDelivers: Task ${number}\n`,
	assignees: [],
	labels: [],
	parent: null,
	blockedBy,
});

test("github: listTaskIssues reads a ticket's blockers from the connection gh prints for blockedBy, the number of each node", async () => {
	// gh prints the field whole: `{ nodes, totalCount }`, one node per blocking
	// issue carrying that issue's own fields. `parent`, beside it, is one
	// object. A read that took the field for a bare list saw every ticket
	// unblocked, so the frontier listed blocked tickets and a rerun of a
	// publish restated every edge for gh to refuse.
	const { tracker, rec } = backend({
		issueList: [
			{
				number: 6,
				title: "6. Cut the release",
				state: "OPEN",
				body: "Spec: tracker-plan\nTask: 6\nWave: 2\nDelivers: Cut the release\n",
				assignees: [],
				labels: [{ name: "torus:ticket" }],
				parent: {
					id: "I_kwDOExample1",
					number: 7,
					title: "Tracker fixture",
					url: "https://github.com/acme/widgets/issues/7",
					state: "OPEN",
				},
				blockedBy: {
					nodes: [
						{
							id: "I_kwDOExample2",
							number: 5,
							title: "5. Surface gap reasons",
							url: "https://github.com/acme/widgets/issues/5",
							state: "OPEN",
						},
						{
							id: "I_kwDOExample3",
							number: 4,
							title: "4. Sync checkbox state",
							url: "https://github.com/acme/widgets/issues/4",
							state: "CLOSED",
						},
					],
					totalCount: 2,
				},
			},
		],
	});
	assert.deepEqual(
		(await tracker.listTaskIssues()).map((t) => [t.ref, t.blockers, t.parent]),
		// The refs in the connection's order, as the assignees' logins come in
		// theirs: nothing here sorts or dedupes them.
		[[6, [5, 4], 7]],
	);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"], ...TICKET_LISTS]);
});

test("github: listTaskIssues reads a blockedBy connection with no nodes as no blocker, and a bare list of issues as its numbers", async () => {
	// A bare list of issues is read as well: it is the form gh prints for the
	// connections it unwraps, and nothing is lost by reading both.
	const { tracker } = backend({
		issueList: [listedTicket(8, connection()), listedTicket(9, [{ number: 8 }])],
	});
	assert.deepEqual(
		(await tracker.listTaskIssues()).map((t) => [t.ref, t.blockers]),
		[
			[8, []],
			[9, [8]],
		],
	);
});

test("github: listTaskIssues reads a blockedBy of neither shape as no blocker, skips a node that is no issue, and still lists every ticket", async () => {
	// Absent, null, a string, a connection whose nodes is not a list: each is
	// no blocker and never a failure of the list, because a ref the tracker
	// cannot read is unknown, and an unknown ref never blocks. Among real
	// nodes, one that carries no number is skipped and the rest are kept.
	const { tracker, rec } = backend({
		issueList: [
			listedTicket(8, undefined),
			listedTicket(9, null),
			listedTicket(10, "8, 9"),
			listedTicket(11, { nodes: "8, 9", totalCount: 2 }),
			listedTicket(12, {
				nodes: [null, "8", { number: "9" }, { id: "I_kwDOExample4" }, { number: 10 }],
				totalCount: 5,
			}),
		],
	});
	assert.deepEqual(
		(await tracker.listTaskIssues()).map((t) => [t.ref, t.blockers]),
		[
			[8, []],
			[9, []],
			[10, []],
			[11, []],
			[12, [10]],
		],
	);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"], ...TICKET_LISTS]);
});

test("github: the default runner reads an issue list whose stdout is over 1 MiB, so a plan of a few hundred tickets still lists", async () => {
	// The default runner spawns `gh` from PATH. For this test PATH holds the
	// shim's directory alone, so the real gh is unreachable however this ends.
	const dir = tmpDir("torus-tracker-ghbin-");
	const pad = "x".repeat(4096);
	const count = 300;
	const issues = Array.from({ length: count }, (_, index) => ({
		number: index + 1,
		title: `${index + 1}. Task`,
		state: "OPEN",
		body: `Spec: ${STEM}\nTask: ${index + 1}\nWave: 1\nDelivers: Task ${index + 1}\n${pad}`,
		assignees: [],
		labels: [],
		parent: null,
		blockedBy: connection(),
	}));
	const list = path.join(dir, "list.json");
	const stdout = JSON.stringify(issues);
	assert.ok(stdout.length > 1024 * 1024, `the list is only ${stdout.length} bytes`);
	writeFileSync(list, stdout);
	const shim = path.join(dir, "gh");
	writeFileSync(
		shim,
		[
			`#!${process.execPath}`,
			'const fs = require("node:fs");',
			"const args = process.argv.slice(2);",
			'if (args[0] === "--version") process.stdout.write("gh version 2.104.0 (2026-11-16)\\n");',
			'else if (args[0] === "auth") process.stdout.write("");',
			`else process.stdout.write(fs.readFileSync(${JSON.stringify(list)}, "utf8"));`,
			"",
		].join("\n"),
	);
	chmodSync(shim, 0o755);
	// A shebang script with no extension reads as CommonJS next to this marker.
	writeFileSync(path.join(dir, "package.json"), '{ "type": "commonjs" }\n');
	const originalPath = process.env.PATH;
	process.env.PATH = dir;
	try {
		const tracker = createGithubBackend({ repo: REPO, labels: DEFAULT_LABELS });
		backends.push(tracker);
		const tickets = await tracker.listTaskIssues();
		assert.deepEqual(
			tickets.map((t) => t.ref),
			issues.map((issue) => issue.number),
		);
		assert.ok(
			tickets.every((t) => t.plan === STEM && t.parent === null && t.blockers.length === 0),
		);
	} finally {
		process.env.PATH = originalPath;
	}
});

test("github: a Blocked by line in an issue body is never a blocker; the native blockedBy read is the only source", async () => {
	const { tracker } = backend({
		issueList: [
			{
				number: 9,
				title: "1. Forged body",
				state: "OPEN",
				body: "Spec: tracker-plan\nTask: 1\nWave: 1\nDelivers: Forged body\nBlocked by: #3\n",
				assignees: [],
				labels: [],
				parent: null,
				blockedBy: connection(),
			},
			{
				number: 10,
				title: "2. Native edge",
				state: "OPEN",
				body: "Spec: tracker-plan\nTask: 2\nWave: 1\nDelivers: Native edge\n",
				assignees: [],
				labels: [],
				parent: null,
				blockedBy: connection(9),
			},
		],
	});
	const tickets = await tracker.listTaskIssues();
	assert.deepEqual(
		tickets.map((t) => [t.ref, t.blockers]),
		[
			[9, []],
			[10, [9]],
		],
	);
});

test("github: listTaskIssues reads the gap label from the resolved name and a Wave that is not an integer as null", async () => {
	const labels = {
		...DEFAULT_LABELS,
		kind: { spec: "plan", task: "task" },
		execution: { gap: "blocked" },
	};
	const script = {
		issueList: [
			{
				number: 1,
				title: "a",
				state: "OPEN",
				body: "Task: 1\nWave: two\n",
				assignees: [],
				labels: [{ name: "blocked" }],
				blockedBy: connection(),
			},
			{
				number: 2,
				title: "b",
				state: "OPEN",
				body: "Task: 2\nWave: 3\n",
				assignees: [],
				labels: [{ name: "torus:gap" }],
				blockedBy: connection(),
			},
		],
	};
	const { tracker } = backend(script, { labels });
	assert.deepEqual(await tracker.listTaskIssues(), [
		{
			ref: 1,
			plan: "",
			task: "1",
			wave: null,
			title: "a",
			open: true,
			gap: true,
			blockers: [],
			assignee: null,
			parent: null,
		},
		{
			ref: 2,
			plan: "",
			task: "2",
			wave: 3,
			title: "b",
			open: true,
			gap: false,
			blockers: [],
			assignee: null,
			parent: null,
		},
	]);
});

test("github: listTaskIssues on stdout that is not a JSON list throws exit code 1 naming the command and the stdout", async () => {
	const { tracker, rec } = backend({
		overrides: (args) =>
			args[1] === "list" ? { status: 0, stdout: "no json here", stderr: "" } : undefined,
	});
	await assert.rejects(
		() => tracker.listTaskIssues(),
		(error) =>
			isTrackerError(error, 1) &&
			error.message.includes("issue list --repo acme/widgets") &&
			error.message.includes("no json here") &&
			error.argv.at(-1) === "number,title,state,body,assignees,labels,parent,blockedBy",
	);
	assert.equal(rec.calls.length, 3);
});

// ---- lifecycle ----

test("github: close comments the evidence first, then closes with the comment inline; without evidence only the close", async () => {
	const { tracker, rec } = backend();
	await tracker.close(9, "Done: task 2 closed 2026-12-03", "evidence text");
	assert.deepEqual(shapes(rec).slice(2), [
		["issue", "comment", "9", "--repo", REPO, "--body-file", "<body-file>"],
		["issue", "close", "9", "--repo", REPO, "--comment", "Done: task 2 closed 2026-12-03"],
	]);
	assert.equal(rec.calls[2].body, "evidence text");
	rec.calls.length = 0;
	await tracker.close(10, "Done: task 3 closed 2026-12-03");
	await tracker.close(11, "Done: task 4 closed 2026-12-03", "");
	assert.deepEqual(shapes(rec), [
		["issue", "close", "10", "--repo", REPO, "--comment", "Done: task 3 closed 2026-12-03"],
		["issue", "close", "11", "--repo", REPO, "--comment", "Done: task 4 closed 2026-12-03"],
	]);
});

test("github: block adds the gap label and comments the reason, and nothing else: no issue view, no body edit", async () => {
	const { tracker, rec } = backend();
	await tracker.block(9, "fixture gap");
	assert.deepEqual(shapes(rec).slice(2), [
		["issue", "edit", "9", "--repo", REPO, "--add-label", "torus:gap"],
		["issue", "comment", "9", "--repo", REPO, "--body-file", "<body-file>"],
	]);
	assert.equal(rec.calls[3].body, "Gap: fixture gap");
});

test("github: claim records issue edit <ref> --repo <repo> --add-assignee <who>", async () => {
	const { tracker, rec } = backend();
	await tracker.claim(9, "@me");
	assert.deepEqual(shapes(rec).slice(2), [
		["issue", "edit", "9", "--repo", REPO, "--add-assignee", "@me"],
	]);
});

test("github: updateBody reads the body once and edits through a body file only when it differs", async () => {
	const { tracker, rec } = backend({ issueBody: "old body\n" });
	assert.equal(await tracker.updateBody(9, "new body\n"), true);
	assert.deepEqual(shapes(rec).slice(2), [
		["issue", "view", "9", "--repo", REPO, "--json", "body"],
		["issue", "edit", "9", "--repo", REPO, "--body-file", "<body-file>"],
	]);
	assert.equal(rec.calls[3].body, "new body\n");
});

test("github: updateBody on a body that differs only in line endings writes nothing and returns false", async () => {
	const { tracker, rec } = backend({ issueBody: "same body\n" });
	assert.equal(await tracker.updateBody(9, "same body\r\n"), false);
	assert.deepEqual(shapes(rec).slice(2), [
		["issue", "view", "9", "--repo", REPO, "--json", "body"],
	]);
});

// ---- triage: state and brief ----

test("github: state on a raw issue passes the ref through, reads the labels once, and edits once with the resolved names", async () => {
	const { tracker, rec } = backend(
		{ issueView: ["needs-triage", "torus:ticket"] },
		{ labels: DEFAULT_LABELS },
	);
	await tracker.applyState(42, { state: "ready-for-agent", category: "bug" });
	assert.deepEqual(shapes(rec).slice(2), [
		["issue", "view", "42", "--repo", REPO, "--json", "labels"],
		[
			"issue",
			"edit",
			"42",
			"--repo",
			REPO,
			"--remove-label",
			"needs-triage",
			"--add-label",
			"ready-for-agent,bug",
		],
	]);
});

test("github: brief's comment body is the disclaimer, a blank line, then the file verbatim, on one issue comment", async () => {
	const { tracker, rec } = backend({}, { labels: DEFAULT_LABELS });
	await tracker.comment(
		9,
		"> *This was generated by AI during triage.*\n\nStale build; asked for a fresh log.\n",
	);
	assert.deepEqual(shapes(rec).slice(2), [
		["issue", "comment", "9", "--repo", REPO, "--body-file", "<body-file>"],
	]);
	assert.equal(
		rec.calls.at(-1).body,
		"> *This was generated by AI during triage.*\n\nStale build; asked for a fresh log.\n",
	);
});

test("github: dispose removes the body-file directory and is safe to call again", async () => {
	const { tracker, rec } = backend();
	await tracker.block(9, "fixture gap");
	const file = rec.calls[3].args[6];
	const dir = path.dirname(file);
	assert.ok(existsSync(file), file);
	tracker.dispose();
	assert.equal(existsSync(dir), false);
	tracker.dispose();
	assert.equal(existsSync(dir), false);
	const bare = backend({}).tracker;
	bare.dispose();
	bare.dispose();
});

// ---- spacing ----

test("github: spacingFor is 1000 up to 50 wave tasks and 2000 above", () => {
	assert.equal(spacingFor(0), 1000);
	assert.equal(spacingFor(1), 1000);
	assert.equal(spacingFor(50), 1000);
	assert.equal(spacingFor(51), 2000);
	assert.equal(spacingFor(500), 2000);
});

test("github: a write after the first waits the spacing; reads never do", async () => {
	const { tracker, rec } = backend({}, { spacingMs: 20 });
	await tracker.ensureLabels(["torus:spec", "torus:task"]);
	const [version, auth, list, first, second] = rec.calls;
	assert.ok(auth.at - version.at < 15, "the check does not wait");
	assert.ok(list.at - auth.at < 15, "a read after a read does not wait");
	assert.ok(first.at - list.at < 15, "the first write does not wait");
	assert.ok(
		second.at - first.at >= 15,
		`second write came ${second.at - first.at} ms after the first`,
	);
});

test("github: without spacingMs the wait is 1000 without a plan and spacingFor with one", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	for (const [plan, wait] of [
		[undefined, 1000],
		[{ waves: [wave(1, 51)] }, 2000],
	]) {
		const named = plan === undefined ? "without a plan" : "with 51 wave tasks";
		const { tracker, rec } = backend({}, { spacingMs: undefined, plan });
		const both = (async () => {
			await tracker.claim(9, "@me");
			await tracker.reparent(9, 7);
		})();
		await settle();
		assert.equal(rec.calls.length, 3, `${named}: the first write does not wait`);
		t.mock.timers.tick(wait - 1);
		await settle();
		assert.equal(rec.calls.length, 3, `${named}: the second write waits the whole spacing`);
		t.mock.timers.tick(1);
		await both;
		assert.equal(rec.calls.length, 4, `${named}: the second write lands at ${wait} ms`);
	}
});

// ---- limits ----

test("github: assertPublishLimits refuses more than 100 wave tasks and a wave of more than 50, and passes a plan at both limits", () => {
	assert.throws(
		() => assertPublishLimits([wave(1, 34), wave(2, 34), wave(3, 33)]),
		(error) =>
			isTrackerError(error, 1) &&
			error.message === "refusing to publish: 101 wave tasks, the limit is 100",
	);
	assert.throws(
		() => assertPublishLimits([wave(1, 51)]),
		(error) =>
			isTrackerError(error, 1) &&
			error.message === "refusing to publish: wave 1 has 51 tasks, the limit is 50",
	);
	assert.throws(
		() => assertPublishLimits([wave(1, 10), wave(2, 10), wave(3, 52)]),
		(error) =>
			isTrackerError(error, 1) &&
			error.message === "refusing to publish: wave 3 has 52 tasks, the limit is 50",
	);
	assert.doesNotThrow(() => assertPublishLimits([wave(1, 50), wave(2, 50)]));
	assert.doesNotThrow(() => assertPublishLimits([]));
});

test("github: a backend with a plan refuses publishSpec and publishTaskIssue over the limits before any gh call; without a plan nothing is checked", async () => {
	const over = { waves: [wave(1, 51)] };
	const { tracker, rec } = backend({}, { plan: over });
	await assert.rejects(
		() => tracker.publishSpec(specInput()),
		(error) =>
			isTrackerError(error, 1) &&
			error.message === "refusing to publish: wave 1 has 51 tasks, the limit is 50",
	);
	await assert.rejects(
		() => tracker.publishTaskIssue(ticketInput(), []),
		(error) => isTrackerError(error, 1) && error.message.includes("the limit is 50"),
	);
	assert.equal(rec.calls.length, 0);

	const total = { waves: [wave(1, 34), wave(2, 34), wave(3, 34)] };
	const big = backend({}, { plan: total });
	await assert.rejects(
		() => big.tracker.publishSpec(specInput()),
		(error) =>
			isTrackerError(error, 1) &&
			error.message === "refusing to publish: 102 wave tasks, the limit is 100",
	);
	assert.equal(big.rec.calls.length, 0);

	const unchecked = backend({}, { plan: { waves: [wave(1, 50), wave(2, 50)] } });
	assert.equal(await unchecked.tracker.publishSpec(specInput()), 7);
	assert.equal(await unchecked.tracker.publishTaskIssue(ticketInput(), []), 8);
});

test("github: the wave-task total is checked before any single wave, so a plan over both limits is refused for its total", async () => {
	const refusedForTotal = (error) =>
		isTrackerError(error, 1) &&
		error.message.includes("111 wave tasks, the limit is 100") &&
		!error.message.includes("wave 1 has 51");
	const waves = [wave(1, 51), wave(2, 60)];
	assert.throws(() => assertPublishLimits(waves), refusedForTotal);
	const { tracker, rec } = backend({}, { plan: { waves } });
	await assert.rejects(() => tracker.publishSpec(specInput()), refusedForTotal);
	assert.equal(rec.calls.length, 0);
});

test("github: assertDecisionLimits holds an initiative projection to the plan's two limits: 100 items, 50 Depends per item", () => {
	const item = (id, depends = []) => ({
		id,
		title: `Item ${id}`,
		status: "planned",
		depends,
		prose: "",
	});
	const hundred = Array.from({ length: 100 }, (_, index) => item(`R${index + 1}`));
	assert.throws(
		() => assertDecisionLimits([...hundred, item("R101")]),
		(error) =>
			isTrackerError(error, 1) &&
			error.message === "refusing to publish: 101 initiative items, the limit is 100",
	);
	const fifty = Array.from({ length: 50 }, (_, index) => `R${index + 2}`);
	assert.throws(
		() => assertDecisionLimits([item("R1", [...fifty, "R52"])]),
		(error) =>
			isTrackerError(error, 1) &&
			error.message === "refusing to publish: item R1 depends on 51 items, the limit is 50",
	);
	assert.doesNotThrow(() => assertDecisionLimits(hundred));
	assert.doesNotThrow(() => assertDecisionLimits([item("R1", fifty)]));
	assert.doesNotThrow(() => assertDecisionLimits([]));
});

// ---- failures ----

test("github: failures: gh not installed (ENOENT, no exit status) throws exit code 3 with the install message", async () => {
	const { tracker, rec } = backend({
		overrides: (args) =>
			args[0] === "--version"
				? {
						status: null,
						stdout: "",
						stderr: "",
						error: spawnError("ENOENT", "spawn gh ENOENT"),
					}
				: undefined,
	});
	await assert.rejects(
		() => tracker.claim(9, "@me"),
		(error) =>
			isTrackerError(error, 3) && error.message === `gh not found: install gh ${GH_FLOOR} or newer`,
	);
	assert.deepEqual(shapes(rec), [["--version"]]);
});

test("github: failures: a check command that could not run for another reason throws exit code 3 naming the error", async () => {
	const { tracker } = backend({
		overrides: (args) =>
			args[0] === "auth"
				? { status: null, stdout: "", stderr: "", error: spawnError("EACCES", "permission denied") }
				: undefined,
	});
	await assert.rejects(
		() => tracker.claim(9, "@me"),
		(error) =>
			isTrackerError(error, 3) &&
			error.message === "gh could not run: permission denied" &&
			error.argv?.[0] === "auth",
	);
});

test("github: failures: a gh older than the floor throws exit code 3 with the upgrade message and no auth status", async () => {
	const { tracker, rec } = backend({ version: "gh version 2.100.0 (2026-01-20)\n" });
	await assert.rejects(
		() => tracker.claim(9, "@me"),
		(error) => isTrackerError(error, 3) && error.message === UPGRADE_MESSAGE,
	);
	assert.deepEqual(shapes(rec), [["--version"]]);
});

test("github: failures: the version floor compares numbers, not strings: 2.99.0 and 2.9.0 are below it, 2.105.0-pre.1 is not", async () => {
	for (const version of ["gh version 2.99.0 (2026-01-01)\n", "gh version 2.9.0 (2026-01-01)\n"]) {
		const { tracker, rec } = backend({ version });
		await assert.rejects(
			() => tracker.claim(9, "@me"),
			(error) => isTrackerError(error, 3) && error.message === UPGRADE_MESSAGE,
			version,
		);
		assert.deepEqual(shapes(rec), [["--version"]], version);
	}
	const { tracker, rec } = backend({ version: "gh version 2.105.0-pre.1 (2026-01-01)\n" });
	await tracker.claim(9, "@me");
	assert.deepEqual(shapes(rec), [
		["--version"],
		["auth", "status"],
		["issue", "edit", "9", "--repo", REPO, "--add-assignee", "@me"],
	]);
});

test("github: failures: an unauthenticated gh throws exit code 3 with run gh auth login", async () => {
	const { tracker, rec } = backend({ authStatus: 1, authStderr: "not logged in" });
	await assert.rejects(
		() => tracker.claim(9, "@me"),
		(error) =>
			isTrackerError(error, 3) &&
			error.message === "run gh auth login" &&
			error.stderr === "not logged in",
	);
	assert.deepEqual(shapes(rec), [["--version"], ["auth", "status"]]);
});

test("github: failures: a rejected flag throws exit code 1 carrying the stderr and the argv, and nothing runs after it", async () => {
	const { tracker, rec } = backend({
		overrides: (args) =>
			args.includes("--parent")
				? { status: 1, stdout: "", stderr: "unknown flag: --parent" }
				: undefined,
	});
	await tracker.publishSpec(specInput());
	const before = rec.calls.length;
	await assert.rejects(
		() => tracker.publishTaskIssue(ticketInput(), [7]),
		(error) =>
			isTrackerError(error, 1) &&
			error.message.includes("unknown flag: --parent") &&
			error.message.includes("issue create --repo acme/widgets --title 2. Parse the plan once") &&
			error.stderr === "unknown flag: --parent" &&
			error.argv?.join(" ") === rec.calls.at(-1).args.join(" "),
	);
	assert.equal(rec.calls.length, before + 1);
	assert.equal(rec.calls.at(-1).args[1], "create");
});

test("github: failures: a rate-limit stderr throws exit code 1 with exactly the resume message", async () => {
	const stderr =
		"You have exceeded a secondary rate limit. Please wait a few minutes before you try again.";
	const { tracker, rec } = backend({
		overrides: (args) => (args[1] === "close" ? { status: 1, stdout: "", stderr } : undefined),
	});
	await assert.rejects(
		() => tracker.close(9, "Done: task 2 closed 2026-12-03"),
		(error) =>
			isTrackerError(error, 1) &&
			error.message === RESUME_MESSAGE &&
			error.stderr === stderr &&
			error.argv?.join(" ") === rec.calls.at(-1).args.join(" "),
	);
	const other = backend({
		overrides: (args) =>
			args[1] === "create"
				? { status: 403, stdout: "", stderr: "API rate limit exceeded" }
				: undefined,
	});
	await assert.rejects(
		() => other.tracker.publishSpec(specInput()),
		(error) => isTrackerError(error, 1) && error.message === RESUME_MESSAGE,
	);
	const abuse = backend({
		overrides: (args) =>
			args[1] === "create"
				? { status: 1, stdout: "", stderr: "abuse detection mechanism triggered" }
				: undefined,
	});
	await assert.rejects(
		() => abuse.tracker.publishSpec(specInput()),
		(error) => isTrackerError(error, 1) && error.message === RESUME_MESSAGE,
	);
});

test("github: failures: a create whose stdout holds no issue URL throws exit code 1 naming the command and the stdout", async () => {
	const { tracker } = backend({
		overrides: (args) => (args[1] === "create" ? { status: 0, stdout: "", stderr: "" } : undefined),
	});
	await assert.rejects(
		() => tracker.publishSpec(specInput()),
		(error) =>
			isTrackerError(error, 1) &&
			error.message.includes("issue create --repo acme/widgets") &&
			error.message.includes("no issue URL"),
	);
	const pull = backend({ createUrls: ["https://github.com/acme/widgets/pull/7"] });
	await assert.rejects(
		() => pull.tracker.publishSpec(specInput()),
		(error) => isTrackerError(error, 1) && error.message.includes("pull/7"),
	);
});

test("github: failures: a write killed without an exit status throws exit code 1 naming the command", async () => {
	const { tracker } = backend({
		overrides: (args) =>
			args[1] === "edit"
				? { status: null, stdout: "", stderr: "", error: spawnError("ETIMEDOUT", "timed out") }
				: undefined,
	});
	await assert.rejects(
		() => tracker.claim(9, "@me"),
		(error) =>
			isTrackerError(error, 1) &&
			error.message ===
				"gh issue edit 9 --repo acme/widgets --add-assignee @me could not run (timed out)",
	);
});
