import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Sandbox first, before any import (the tests/tracker.test.mjs convention):
// TORUS_HOME derives every state path, and ambient TORUS_* exports from the
// running session must not leak in. No test here reaches the network: the
// GitHub side runs through a recording runner, the local side through temp
// repositories.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-tracker-test-"));
delete process.env.TORUS_STATE_DIR;
delete process.env.TORUS_SCRATCH_DIR;
delete process.env.TORUS_TRACKER;
process.env.TORUS_HOME = HOME;

const { LABEL_VOCABULARY, resolveLabels } = await import("../extensions/tracker/labels.ts");
const { parseSpec } = await import("../extensions/specgrammar.ts");
const { specBody, taskIssueBody } = await import("../extensions/tracker/core.ts");
const { createGithubBackend } = await import("../extensions/tracker/github.ts");
const { createLocalBackend } = await import("../extensions/tracker/local.ts");

const REPO = "acme/widgets";
const STEM = "tracker-plan";
const LABELS = resolveLabels({ warn: (line) => assert.fail(`unexpected warning: ${line}`) });
const PARSED = parseSpec(
	readFileSync(new URL("fixtures/tracker-plan.md", import.meta.url), "utf8"),
);
const TASK_1 = PARSED.waves[0].tasks[0];

const tmpDirs = [];
function tmpDir(prefix) {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

const backends = [];
after(() => {
	for (const tracker of backends) tracker.dispose();
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
	rmSync(HOME, { recursive: true, force: true });
});

/**
 * A recording runner answering from `script`: the `gh --version` and auth
 * checks, `label list`, `issue list`, `issue create`, and `issue view`
 * (a `{"labels": [...]}` body from `script.issueView`). Every argv is
 * recorded in order; a `--body-file` is read at call time and recorded
 * alongside.
 */
function recorder(script = {}) {
	const calls = [];
	const runGh = (args) => {
		const call = { args };
		const bodyFileAt = args.indexOf("--body-file");
		if (bodyFileAt !== -1) call.body = readFileSync(args[bodyFileAt + 1], "utf8");
		call.result = answer(args);
		calls.push(call);
		return call.result;
	};
	function answer(args) {
		if (args[0] === "--version") {
			return { status: 0, stdout: "gh version 2.104.0 (2026-11-16)\n", stderr: "" };
		}
		if (args[0] === "auth") return { status: 0, stdout: "", stderr: "" };
		if (args[0] === "label" && args[1] === "list") {
			return { status: 0, stdout: JSON.stringify(script.labelList ?? []), stderr: "" };
		}
		if (args[0] === "issue" && args[1] === "list") {
			return { status: 0, stdout: JSON.stringify(script.issueList ?? []), stderr: "" };
		}
		if (args[0] === "issue" && args[1] === "create") {
			return {
				status: 0,
				stdout: `https://github.com/${REPO}/issues/7\n`,
				stderr: "",
			};
		}
		if (args[0] === "issue" && args[1] === "view") {
			const labels = (script.issueView ?? []).map((name) => ({ name }));
			return { status: 0, stdout: JSON.stringify({ labels }), stderr: "" };
		}
		return { status: 0, stdout: "", stderr: "" };
	}
	return { runGh, calls };
}

function githubBackend(script = {}) {
	const rec = recorder(script);
	const tracker = createGithubBackend({
		repo: REPO,
		labels: LABELS,
		spacingMs: 0,
		runGh: rec.runGh,
	});
	backends.push(tracker);
	return { tracker, rec };
}

/** The recorded argv with every `--body-file` path replaced by a placeholder. */
function shape(args) {
	const out = [...args];
	const at = out.indexOf("--body-file");
	if (at !== -1) out[at + 1] = "<body-file>";
	return out;
}

// ---- github: applyState ----

const VIEW = (ref) => ["issue", "view", String(ref), "--repo", REPO, "--json", "labels"];

test("github: applyState reads the labels once, then edits in one call: same-group labels off, requested ones on, other labels untouched", async () => {
	const { tracker, rec } = githubBackend({ issueView: ["needs-triage", "bug", "torus:ticket"] });
	await tracker.applyState(9, { state: "ready-for-agent", category: "enhancement" });
	assert.deepEqual(
		rec.calls.slice(0, 2).map((call) => call.args),
		[["--version"], ["auth", "status"]],
	);
	assert.deepEqual(
		rec.calls.slice(2).map((call) => shape(call.args)),
		[
			VIEW(9),
			[
				"issue",
				"edit",
				"9",
				"--repo",
				REPO,
				"--remove-label",
				"needs-triage,bug",
				"--add-label",
				"ready-for-agent,enhancement",
			],
		],
	);
});

test("github: applyState replaces within one group: the other state names come off even when the issue carries several", async () => {
	const { tracker, rec } = githubBackend({ issueView: ["ready-for-agent", "ready-for-human"] });
	await tracker.applyState(9, { state: "wontfix" });
	assert.deepEqual(
		rec.calls.slice(2).map((call) => shape(call.args)),
		[
			VIEW(9),
			[
				"issue",
				"edit",
				"9",
				"--repo",
				REPO,
				"--remove-label",
				"ready-for-agent,ready-for-human",
				"--add-label",
				"wontfix",
			],
		],
	);
});

test("github: applyState skips the add half for a requested label the issue already carries, and the whole edit when nothing changes", async () => {
	const present = githubBackend({ issueView: ["wontfix"] });
	await present.tracker.applyState(9, { state: "wontfix" });
	assert.deepEqual(
		present.rec.calls.slice(2).map((call) => shape(call.args)),
		[VIEW(9)],
	);
	// Both halves empty: the read happens, the write does not.
	const unchanged = githubBackend({ issueView: ["wontfix", "bug"] });
	await unchanged.tracker.applyState(9, { state: "wontfix", category: "bug" });
	assert.deepEqual(
		unchanged.rec.calls.slice(2).map((call) => shape(call.args)),
		[VIEW(9)],
	);
	// No labels of either group are present, and wontfix is still requested:
	// only the add half remains.
	const partial = githubBackend({ issueView: ["torus:ticket"] });
	await partial.tracker.applyState(9, { state: "wontfix" });
	assert.deepEqual(
		partial.rec.calls.map((call) => shape(call.args)),
		[
			["--version"],
			["auth", "status"],
			VIEW(9),
			["issue", "edit", "9", "--repo", REPO, "--add-label", "wontfix"],
		],
	);
});

test("github: applyState keeps labels outside the two groups out of both halves and drops the remove half when no triage label is present", async () => {
	const { tracker, rec } = githubBackend({
		issueView: ["torus:ticket", "torus:spec", "documentation"],
	});
	await tracker.applyState(9, { category: "bug" });
	assert.deepEqual(
		rec.calls.slice(2).map((call) => shape(call.args)),
		[VIEW(9), ["issue", "edit", "9", "--repo", REPO, "--add-label", "bug"]],
	);
});

test("github: applyState with one field leaves the other group's labels alone: a state alone removes only state names, a category alone only category names", async () => {
	// A state alone: the category label and the label outside both groups stay.
	const stateOnly = githubBackend({ issueView: ["needs-triage", "bug", "priority:high"] });
	await stateOnly.tracker.applyState(9, { state: "needs-info" });
	assert.deepEqual(
		stateOnly.rec.calls.map((call) => shape(call.args)),
		[
			["--version"],
			["auth", "status"],
			VIEW(9),
			[
				"issue",
				"edit",
				"9",
				"--repo",
				REPO,
				"--remove-label",
				"needs-triage",
				"--add-label",
				"needs-info",
			],
		],
	);

	// A category alone: the state label stays.
	const categoryOnly = githubBackend({ issueView: ["needs-triage", "bug"] });
	await categoryOnly.tracker.applyState(9, { category: "enhancement" });
	assert.deepEqual(
		categoryOnly.rec.calls.map((call) => shape(call.args)),
		[
			["--version"],
			["auth", "status"],
			VIEW(9),
			["issue", "edit", "9", "--repo", REPO, "--remove-label", "bug", "--add-label", "enhancement"],
		],
	);

	// No label of the requested group is present, and one of the other group
	// is: the remove half is dropped and that label stays.
	const noStateLabel = githubBackend({ issueView: ["bug"] });
	await noStateLabel.tracker.applyState(9, { state: "wontfix" });
	assert.deepEqual(
		noStateLabel.rec.calls.map((call) => shape(call.args)),
		[
			["--version"],
			["auth", "status"],
			VIEW(9),
			["issue", "edit", "9", "--repo", REPO, "--add-label", "wontfix"],
		],
	);
	const noCategoryLabel = githubBackend({ issueView: ["needs-triage"] });
	await noCategoryLabel.tracker.applyState(9, { category: "bug" });
	assert.deepEqual(
		noCategoryLabel.rec.calls.map((call) => shape(call.args)),
		[
			["--version"],
			["auth", "status"],
			VIEW(9),
			["issue", "edit", "9", "--repo", REPO, "--add-label", "bug"],
		],
	);
});

test("github: an empty applyState change reads and writes nothing", async () => {
	const { tracker, rec } = githubBackend();
	await tracker.applyState(9, {});
	assert.deepEqual(rec.calls, []);
});

test("github: applyState refuses a role outside the two groups before any gh call", async () => {
	const { tracker, rec } = githubBackend({ issueView: [] });
	await assert.rejects(tracker.applyState(9, { state: "bug" }), /is not a state role/);
	await assert.rejects(tracker.applyState(9, { category: "wontfix" }), /is not a category role/);
	assert.deepEqual(rec.calls, []);
});

test("github: applyState under refuse throws naming the carried state label, and the edit never reaches gh", async () => {
	const { tracker, rec } = githubBackend({ issueView: ["needs-info", "torus:ticket"] });
	await assert.rejects(tracker.applyState(9, { state: "ready-for-agent" }, "refuse"), (error) => {
		assert.equal(error.name, "TrackerError");
		assert.equal(error.exitCode, 2);
		assert.equal(error.message, "issue #9 already carries needs-info — pass --force to replace it");
		return true;
	});
	assert.deepEqual(
		rec.calls.slice(2).map((call) => shape(call.args)),
		[VIEW(9)],
		"the label read happens, the edit does not",
	);
});

test("github: applyState under refuse throws naming the carried category label when the category conflicts", async () => {
	const { tracker } = githubBackend({ issueView: ["bug"] });
	await assert.rejects(
		tracker.applyState(9, { category: "enhancement" }, "refuse"),
		/already carries bug — pass --force to replace it/,
	);
});

test("github: applyState under refuse applies the same state label and a state where none is carried, foreign labels untouched", async () => {
	// The requested state is already on: the read happens, the edit does not.
	const same = githubBackend({ issueView: ["wontfix", "torus:ticket", "documentation"] });
	await same.tracker.applyState(9, { state: "wontfix" }, "refuse");
	assert.deepEqual(
		same.rec.calls.slice(2).map((call) => shape(call.args)),
		[VIEW(9)],
	);

	// No carried state label: the change applies, the foreign labels stay out of it.
	const fresh = githubBackend({ issueView: ["torus:ticket"] });
	await fresh.tracker.applyState(9, { state: "wontfix" }, "refuse");
	assert.deepEqual(
		fresh.rec.calls.slice(2).map((call) => shape(call.args)),
		[VIEW(9), ["issue", "edit", "9", "--repo", REPO, "--add-label", "wontfix"]],
	);
});

// ---- github: comment ----

test("github: comment posts one issue comment whose body file carries the text verbatim", async () => {
	const { tracker, rec } = githubBackend();
	await tracker.comment(9, "Need the failing command output.\n");
	assert.deepEqual(
		rec.calls.slice(2).map((call) => shape(call.args)),
		[["issue", "comment", "9", "--repo", REPO, "--body-file", "<body-file>"]],
	);
	assert.equal(rec.calls[2].body, "Need the failing command output.\n");
});

// ---- local: applyState ----

function localBackend(cwd) {
	const tracker = createLocalBackend({ cwd, stem: STEM, labels: LABELS });
	backends.push(tracker);
	return tracker;
}

function ticketFile(cwd, ref) {
	const dir = path.join(cwd, "docs", "issues", STEM);
	const prefix = `${String(ref).padStart(2, "0")}-`;
	return path.join(
		dir,
		readdirSync(dir).find((file) => file.startsWith(prefix)),
	);
}

function today() {
	const now = new Date();
	const pad = (n) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Publish the spec and ticket 1 from the shared fixture. */
async function publishOne(backend) {
	await backend.publishSpec({ plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) });
	return backend.publishTaskIssue(
		{
			plan: STEM,
			task: TASK_1.id,
			wave: TASK_1.wave,
			title: TASK_1.title,
			body: taskIssueBody(TASK_1, STEM),
		},
		[],
	);
}

test("local: a configured issuesPath relocates the store, and publish and applyState land there", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const tracker = createLocalBackend({
		cwd,
		stem: STEM,
		labels: LABELS,
		issuesPath: "state/tickets",
	});
	backends.push(tracker);
	const ref = await publishOne(tracker);
	await tracker.applyState(ref, { state: "ready-for-agent" });
	const dir = path.join(cwd, "state", "tickets", STEM);
	const file = readFileSync(
		path.join(
			dir,
			readdirSync(dir).find((name) => name.startsWith("01-")),
		),
		"utf8",
	);
	assert.match(file, /^State: ready-for-agent$/m);
	assert.ok(!existsSync(path.join(cwd, "docs")), "no default store was created");
});

test("local: applyState gains State and Category lines after the existing keys, and the file reparses with its facts unchanged", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd);
	const ref = await publishOne(backend);
	await backend.applyState(ref, { state: "needs-info", category: "bug" });
	const file = readFileSync(ticketFile(cwd, ref), "utf8");
	assert.ok(
		file.startsWith(
			`Spec: ${STEM}\nTask: 1\nWave: 1\nStatus: open\nAssignee:\nState: needs-info\nCategory: bug\n\n`,
		),
		file,
	);
	// The header holds exactly one of each line, the body and comments block intact.
	assert.equal(file.split("\n").filter((line) => line.startsWith("State:")).length, 1);
	assert.equal(file.split("\n").filter((line) => line.startsWith("Category:")).length, 1);
	assert.ok(file.includes("## Comments"), file);
	const [ticket] = await backend.listTaskIssues();
	assert.deepEqual(
		{ open: ticket.open, assignee: ticket.assignee, gap: ticket.gap, blockers: ticket.blockers },
		{ open: true, assignee: null, gap: false, blockers: [] },
	);
});

test("local: applyState replaces an existing State value in place and holds exactly one State line", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd);
	const ref = await publishOne(backend);
	await backend.applyState(ref, { state: "needs-info", category: "bug" });
	await backend.applyState(ref, { state: "wontfix" });
	const file = readFileSync(ticketFile(cwd, ref), "utf8");
	assert.equal(file.split("\n").filter((line) => line.startsWith("State:")).length, 1);
	assert.ok(file.includes("\nState: wontfix\n"), file);
	assert.ok(file.includes("\nCategory: bug\n"), file);
	assert.ok(!file.includes("needs-info"), file);
});

test("local: a hand-written file that predates the State and Category keys parses unchanged, and applyState adds the lines without losing a hand edit", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd);
	await backend.publishSpec({ plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) });
	const dir = path.join(cwd, "docs", "issues", STEM);
	const legacy = `Spec: ${STEM}\nTask: 1\nWave: 1\nStatus: open\nAssignee: Ada\n\nDelivers: a hand-written ticket\n\nBlocked by: #1\n\n## Comments\n\n- 2026-01-01 an older note\n`;
	writeFileSync(path.join(dir, "01-legacy.md"), legacy);
	const [ticket] = await backend.listTaskIssues();
	assert.equal(ticket.assignee, "Ada");
	assert.deepEqual(ticket.blockers, [1]);
	await backend.applyState(1, { state: "ready-for-agent" });
	const file = readFileSync(path.join(dir, "01-legacy.md"), "utf8");
	assert.ok(
		file.includes(
			"Assignee: Ada\nState: ready-for-agent\n\nDelivers: a hand-written ticket\n\nBlocked by: #1\n",
		),
		file,
	);
	const [after] = await backend.listTaskIssues();
	assert.equal(after.assignee, "Ada");
	assert.deepEqual(after.blockers, [1]);
});

test("local: an empty applyState change leaves the file byte for byte", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd);
	const ref = await publishOne(backend);
	const before = readFileSync(ticketFile(cwd, ref), "utf8");
	await backend.applyState(ref, {});
	assert.equal(readFileSync(ticketFile(cwd, ref), "utf8"), before);
});

test("local: applyState refuses a role outside the two groups and writes nothing", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd);
	const ref = await publishOne(backend);
	const before = readFileSync(ticketFile(cwd, ref), "utf8");
	await assert.rejects(backend.applyState(ref, { state: "enhancement" }), /is not a state role/);
	assert.equal(readFileSync(ticketFile(cwd, ref), "utf8"), before);
});

test("local: applyState under refuse throws naming the carried State and writes nothing", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd);
	const ref = await publishOne(backend);
	await backend.applyState(ref, { state: "needs-info" });
	const before = readFileSync(ticketFile(cwd, ref), "utf8");
	await assert.rejects(backend.applyState(ref, { state: "ready-for-agent" }, "refuse"), (error) => {
		assert.equal(error.name, "TrackerError");
		assert.equal(error.exitCode, 2);
		assert.equal(
			error.message,
			`issue #${ref} already carries needs-info — pass --force to replace it`,
		);
		return true;
	});
	assert.equal(readFileSync(ticketFile(cwd, ref), "utf8"), before, "the file is untouched");
});

test("local: applyState under refuse applies where no line or the same value is held, and a conflicting Category refuses with the State left alone", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd);
	const ref = await publishOne(backend);
	// No State line yet: the change applies without a conflict.
	await backend.applyState(ref, { state: "needs-info" }, "refuse");
	assert.ok(readFileSync(ticketFile(cwd, ref), "utf8").includes("\nState: needs-info\n"));
	// The same value is held: no conflict either.
	await backend.applyState(ref, { state: "needs-info" }, "refuse");
	// A conflicting Category refuses on its own header; the State line stays.
	await backend.applyState(ref, { category: "bug" });
	await assert.rejects(
		backend.applyState(ref, { category: "enhancement" }, "refuse"),
		/already carries bug — pass --force to replace it/,
	);
	const file = readFileSync(ticketFile(cwd, ref), "utf8");
	assert.ok(file.includes("\nState: needs-info\n"), file);
	assert.ok(file.includes("\nCategory: bug\n"), file);
});

// ---- local: comment ----

test("local: comment appends a dated bullet with the text verbatim, a multi-line text continuing indented under the bullet", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd);
	const ref = await publishOne(backend);
	const date = today();
	await backend.comment(ref, "Single line, verbatim.\n");
	await backend.comment(ref, "line one\nline two\n\nline four\n");
	const file = readFileSync(ticketFile(cwd, ref), "utf8");
	assert.ok(
		file.endsWith(
			`\n\n## Comments\n\n- ${date} Single line, verbatim.\n- ${date} line one\n  line two\n\n  line four\n`,
		),
		file,
	);
});

// ---- round trip ----

test("local: a write/read round trip over applyState and comment reparses without loss", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd);
	const ref = await publishOne(backend);
	await backend.applyState(ref, { state: "ready-for-agent", category: "enhancement" });
	await backend.claim(ref, "Ada");
	await backend.comment(ref, "handoff note");
	await backend.applyState(ref, { state: "ready-for-human" });
	await backend.comment(ref, "second note");
	const [ticket] = await backend.listTaskIssues();
	assert.deepEqual(
		{
			ref: ticket.ref,
			plan: ticket.plan,
			task: ticket.task,
			wave: ticket.wave,
			open: ticket.open,
			gap: ticket.gap,
			assignee: ticket.assignee,
			blockers: ticket.blockers,
			parent: ticket.parent,
		},
		{
			ref,
			plan: STEM,
			task: "1",
			wave: 1,
			open: true,
			gap: false,
			assignee: "Ada",
			blockers: [],
			parent: 0,
		},
	);
	const file = readFileSync(ticketFile(cwd, ref), "utf8");
	assert.equal(file.split("\n").filter((line) => line.startsWith("State:")).length, 1);
	assert.ok(file.includes("\nState: ready-for-human\n"), file);
	assert.ok(file.includes("\nCategory: enhancement\n"), file);
	assert.ok(
		file.endsWith(`\n\n## Comments\n\n- ${today()} handoff note\n- ${today()} second note\n`),
		file,
	);
});

// ---- vocabulary sanity ----

test("the five-group vocabulary resolves with the defaults this suite asserts against", () => {
	assert.equal(LABEL_VOCABULARY.length, 15);
	assert.deepEqual(LABELS.state, {
		"needs-triage": "needs-triage",
		"needs-info": "needs-info",
		"ready-for-agent": "ready-for-agent",
		"ready-for-human": "ready-for-human",
		wontfix: "wontfix",
	});
	assert.deepEqual(LABELS.category, { bug: "bug", enhancement: "enhancement" });
});
