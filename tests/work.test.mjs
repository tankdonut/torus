import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

// Dirs resolve at call time; the sandbox still keeps every write inside it.
const HOME = mkdtempSync(path.join(tmpdir(), "work-test-"));
process.env["TORUS_HOME"] = HOME;

const {
	parseSpecTasks,
	frontierTasks,
	readWorkState,
	writeWorkState,
	readLedger,
	listWorkStates,
	activeWorkFor,
	workContextBlock,
	workTitleLine,
	_workStats,
} = await import("../extensions/work-state.ts");
const {
	completionBlocker,
	approvalBlocker,
	specLintBlocker,
	registerWork,
	resolveSpec,
	appendLedgerEntry,
	ledgerAppendError,
	resolveLedgerSlug,
	_setWorkTrackerFactory,
	sessionWorkContextBlock,
} = await import("../extensions/work/index.ts");
const { setCurrentSessionId } = await import("../extensions/registry.ts");
const { projectKeyFor } = await import("../extensions/fsutil.ts");
const { writeTodos } = await import("../extensions/todo/index.ts");

/** Per-project state dir for a cwd — derived at call time so chdir tests follow along. */
function projectDir(cwd = process.cwd()) {
	return path.join(process.env["TORUS_HOME"], "state", projectKeyFor(cwd));
}

/**
 * Strip the ambient engine-child env for the duration of a chdir test: a child
 * (TORUS_ENGINE_CHILD=1) keeps the inherited TORUS_STATE_DIR pinned, so state
 * resolves from that value instead of the process cwd and a chdir would not
 * move it. Children get exactly one surface (work_note) and the registration
 * path already fakes a parent (workTools); these tests exercise parent-side
 * cwd resolution, so they must run under main-session env semantics. Restores
 * the ambient values (and the mirror projectStateDir writes during the test).
 */
function stripEngineEnv() {
	const saved = {
		TORUS_ENGINE_CHILD: process.env["TORUS_ENGINE_CHILD"],
		TORUS_STATE_DIR: process.env["TORUS_STATE_DIR"],
	};
	delete process.env["TORUS_ENGINE_CHILD"];
	delete process.env["TORUS_STATE_DIR"];
	return () => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	};
}

function plantPlanIn(dir, name, body) {
	mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${name}.md`);
	writeFileSync(file, body, "utf-8");
	return file;
}

function plantPlan(name, body) {
	return plantPlanIn(path.join(projectDir(), "plans"), name, body);
}

/**
 * A minimal plan that passes the plan-lint grammar: a wave heading, task rows
 * with Acceptance: detail, a final verification wave with an F-task, and a
 * Stopping condition section. `approval` may be null to omit the marker (the
 * lint does not check approval — the work_start approval gate does). A task
 * row may carry its own detail lines; `finals` is the final wave's rows.
 */
function validPlanBody({
	approval = "Approval: tankdonut 2026-10-07",
	tasks = ["- [ ] 1. A"],
	finals = ["- [ ] F1. Verify the work end to end"],
} = {}) {
	const rows = [];
	if (approval !== null) rows.push(approval, "");
	rows.push("### Wave 1 — execute", "");
	for (const task of tasks) rows.push(task, "  Acceptance: the task's check passes");
	rows.push(
		"",
		"### Final verification wave",
		"",
		...finals,
		"  Acceptance: verification evidence recorded",
		"",
		"## Stopping condition",
		"",
		"All waves closed with evidence.",
	);
	return `${rows.join("\n")}\n`;
}

/**
 * validPlanBody's grammar with the first wave task's Acceptance: detail
 * stripped — a known lint failure whose offending line is computable: the
 * task row lands on line 5 with an approval marker, line 3 without.
 */
function malformedPlanBody(approval = "Approval: tankdonut 2026-10-07") {
	const rows = [];
	if (approval !== null) rows.push(approval, "");
	rows.push(
		"### Wave 1 — execute",
		"",
		"- [ ] 1. A",
		"",
		"### Final verification wave",
		"",
		"- [ ] F1. Verify the work end to end",
		"  Acceptance: verification evidence recorded",
		"",
		"## Stopping condition",
		"",
		"All waves closed with evidence.",
	);
	return `${rows.join("\n")}\n`;
}

function plantState(overrides) {
	const state = {
		slug: "s",
		specPath: "/nowhere.md",
		sessionId: "ses-a",
		status: "active",
		createdAt: 1,
		startedAt: 1,
		lastActiveAt: 1,
		completedAt: null,
		...overrides,
	};
	writeWorkState(state);
	return state;
}

test("parseSpecTasks reads column-zero rows only, both check states, skips empty titles", () => {
	const md = [
		"# plan",
		"",
		"- [ ] 1. One",
		"  - [ ] nested detail is not a task",
		"- [x] 2. Two",
		"- [X] 3. Three",
		"- [ ] ",
		"plain text",
	].join("\n");
	const { tasks, done } = parseSpecTasks(md);
	assert.equal(tasks.length, 3);
	assert.equal(done, 2);
	assert.deepEqual(
		tasks.map((t) => [t.line, t.checked, t.title]),
		[
			[3, false, "1. One"],
			[5, true, "2. Two"],
			[6, true, "3. Three"],
		],
	);
});

test("parseSpecTasks on a plan with no rows yields zero tasks", () => {
	assert.deepEqual(parseSpecTasks("# nothing\nbody\n"), { tasks: [], done: 0 });
});

test("parseSpecTasks marks `- [~]` rows blocked, not checked, and counts them in done", () => {
	const md = ["# plan", "", "- [x] 1. One", "- [~] 2. Two", "- [ ] 3. Three"].join("\n");
	const { tasks, done } = parseSpecTasks(md);
	assert.equal(done, 2);
	assert.deepEqual(
		tasks.map((t) => [t.line, t.checked, t.blocked, t.title]),
		[
			[3, true, false, "1. One"],
			[4, false, true, "2. Two"],
			[5, false, false, "3. Three"],
		],
	);
});

/** The frontier of a plan's markdown as `L<line> <title>` lines. */
function frontierOf(md) {
	return frontierTasks(parseSpecTasks(md).tasks).map((t) => `L${t.line} ${t.title}`);
}

test("frontierTasks: every open task of a plan without Blocked by lines, in file order", () => {
	assert.deepEqual(frontierOf(validPlanBody()), ["L5 1. A"]);
	assert.deepEqual(frontierOf(validPlanBody({ tasks: ["- [ ] 1. A", "- [ ] 2. B"] })), [
		"L5 1. A",
		"L7 2. B",
	]);
});

test("frontierTasks: a task blocked by an open task waits; a checked or gap-closed blocker releases it", () => {
	const md = (first) =>
		["### Wave 1 — w", "", first, "- [ ] 2. Two", "  Blocked by: 1", ""].join("\n");
	assert.deepEqual(frontierOf(md("- [ ] 1. One")), ["L3 1. One"]);
	assert.deepEqual(frontierOf(md("- [x] 1. One")), ["L4 2. Two"]);
	assert.deepEqual(frontierOf(md("- [~] 1. One")), ["L4 2. Two"], "a gap closes a task");
});

test("frontierTasks: a Blocked by id naming no task never blocks; ids match exactly", () => {
	for (const id of ["9", "#1"]) {
		const md = [
			"### Wave 1 — w",
			"",
			"- [ ] 1. One",
			"- [ ] 2. Two",
			`  Blocked by: ${id}`,
			"",
		].join("\n");
		assert.deepEqual(frontierOf(md), ["L3 1. One", "L4 2. Two"], `Blocked by: ${id}`);
	}
});

test("frontierTasks: a later wave waits behind the earliest wave with open work; rows of no numbered wave wait behind them all", () => {
	const all = [
		"### Wave 1 — w",
		"",
		"- [ ] 1. One",
		"",
		"### Wave 2 — w",
		"",
		"- [ ] 2. Two",
		"",
		"### Final verification wave",
		"",
		"- [ ] F1. Verify",
		"- [ ] 9. Loose",
		"",
	].join("\n");
	assert.deepEqual(frontierOf(all), ["L3 1. One"]);
	assert.deepEqual(frontierOf(all.replace("- [ ] 1.", "- [x] 1.")), ["L7 2. Two"]);
	const wavesClosed = all.replace("- [ ] 1.", "- [x] 1.").replace("- [ ] 2.", "- [x] 2.");
	assert.deepEqual(frontierOf(wavesClosed), ["L11 F1. Verify", "L12 9. Loose"]);
	const allClosed = wavesClosed.replace("- [ ] F1.", "- [x] F1.").replace("- [ ] 9.", "- [x] 9.");
	assert.deepEqual(frontierOf(allClosed), []);
});

test("completionBlocker: null when all checked, lists remainder otherwise, errors on no tasks", () => {
	assert.equal(completionBlocker("- [x] 1. A\n- [x] F1. Final\n"), null);
	const blocker = completionBlocker("- [x] 1. A\n- [ ] 2. B\n- [ ] 3. C\n");
	assert.match(blocker, /2 unchecked/);
	assert.match(blocker, /2\. B/);
	assert.match(blocker, /3\. C/);
	assert.match(completionBlocker("# empty\n"), /no column-zero checkbox tasks/);
});

test("completionBlocker: gap-closed rows never block; a mixed plan lists only the open row", () => {
	assert.equal(completionBlocker("- [x] 1. A\n- [~] F1. Final\n"), null);
	const blocker = completionBlocker("- [x] 1. A\n- [~] 2. B\n- [ ] 3. C\n");
	assert.match(blocker, /1 unchecked/);
	assert.match(blocker, /3\. C/);
	assert.ok(!blocker.includes("2. B"), "a gap-closed row is closed, never a blocker");
});

test("approvalBlocker: null on marker or recorded escape, blocker otherwise; checkbox-shaped fakes never count", () => {
	assert.equal(approvalBlocker("Approval: tankdonut 2026-10-07\n- [ ] 1. A\n"), null);
	assert.equal(approvalBlocker("Approval: skipped (--yes)\n- [ ] 1. A\n"), null);
	assert.equal(
		approvalBlocker("# plan\n\n- [x] 1. A\n- [x] F1. Final\n"),
		'spec lacks an approval marker (add a line "Approval: <user/date>", or "Approval: skipped (--yes)" to bind without review)',
	);
	// a checkbox row is task grammar, never an approval marker — and it still parses as a task
	assert.ok(approvalBlocker("- [ ] Approval: fake\n") !== null);
	assert.equal(parseSpecTasks("- [ ] Approval: fake\n").tasks.length, 1);
});

test("specLintBlocker: null on a grammar-valid plan, line-addressed violations otherwise, five shown with a +N more tail", () => {
	assert.equal(specLintBlocker(validPlanBody()), null);
	assert.equal(
		specLintBlocker("# nothing\n"),
		"spec lint: line 0: no wave heading; line 0: no column-zero task row; line 0: no final verification wave section; line 0: no Stopping condition section",
	);
	const rows = [
		"### Wave 1 — w",
		...Array.from({ length: 7 }, (_, i) => `- [ ] ${i + 1}. T${i + 1}`),
	].join("\n");
	const blocker = specLintBlocker(`${rows}\n`);
	assert.ok(blocker.endsWith(" + 4 more"), `trims to the first five: ${blocker}`);
	assert.equal(blocker.split("; ").length, 5, `five violations shown: ${blocker}`);
});

test("resolveSpec: exact stem beats prefix, unique prefix resolves, ambiguity errors with candidates", () => {
	plantPlan("alpha", "- [ ] 1. A\n");
	plantPlan("alpha-two", "- [ ] 1. A\n");
	plantPlan("alpha-x", "- [ ] 1. A\n");
	plantPlan("beta", "- [ ] 1. A\n");

	assert.deepEqual(resolveSpec("alpha"), {
		specPath: path.join(projectDir(), "plans", "alpha.md"),
		slug: "alpha",
	});
	const prefixed = resolveSpec("alpha-t");
	assert.equal(prefixed.error, undefined);
	if (!("error" in prefixed)) assert.equal(prefixed.slug, "alpha-two");

	const ambiguous = resolveSpec("alpha-");
	assert.ok(
		"error" in ambiguous && /alpha-two/.test(ambiguous.error) && /alpha-x/.test(ambiguous.error),
	);

	const missing = resolveSpec("nope");
	assert.ok("error" in missing && /no spec matches/.test(missing.error));
});

test("resolveSpec: absolute paths resolve when the file exists, error when missing", () => {
	const file = plantPlan("abs", "- [ ] 1. A\n");
	const resolved = resolveSpec(file);
	assert.ok(!("error" in resolved) && resolved.specPath === file);
	const failed = resolveSpec("/definitely/not/here.md");
	assert.ok("error" in failed);
});

test("resolveSpec refuses a plan filed under a foreign project state key", () => {
	const misfiled = plantPlanIn(
		path.join(process.env["TORUS_HOME"], "state", "--var-phantom-project--", "plans"),
		"misfiled",
		"- [ ] 1. A\n",
	);
	const res = resolveSpec(misfiled);
	assert.ok("error" in res, "must refuse instead of binding");
	assert.match(res.error, /different project state key/);
	assert.match(res.error, /phantom/);
	assert.match(res.error, /\$TORUS_STATE_DIR\/plans/, "names the canonical dir");
	const canonical = plantPlan("misfiled", "- [ ] 1. A\n");
	assert.ok(!("error" in resolveSpec(canonical)), "canonical path still binds");
});

test("resolveSpec by stem names a plan stranded in the dot-dashed twin dir", () => {
	// The twin diverges from the canonical dir only when the cwd's project key
	// carries dots; at a dotless checkout (/workspace, a CI runner path) twin
	// == canonical and the refusal degrades to a plain miss. chdir into a
	// dotted temp project so the twin shape is the test's own, not the
	// checkout's.
	const dotted = mkdtempSync(path.join(tmpdir(), "work.twin-"));
	const realCwd = process.cwd();
	const restoreEnv = stripEngineEnv();
	try {
		process.chdir(dotted);
		const twin = path.join(projectDir(), "plans").replaceAll(".", "-");
		plantPlanIn(twin, "2026-11-11-stranded", "- [ ] 1. A\n");
		const res = resolveSpec("2026-11-11-stranded");
		assert.ok("error" in res, "stem must not silently miss a twin-dir plan");
		assert.match(res.error, /phantom twin state dir/);
		assert.ok(res.error.includes(path.basename(twin)), `names the twin key: ${res.error}`);
		assert.ok(
			res.error.includes("2026-11-11-stranded.md"),
			`names the stranded file: ${res.error}`,
		);
		const miss = resolveSpec("never-planted-anywhere");
		assert.ok("error" in miss);
		assert.doesNotMatch(miss.error, /phantom twin/);
	} finally {
		process.chdir(realCwd);
		restoreEnv();
	}
});

test("resolveSpec sanitizes hostile slugs to the filesystem-safe charset", () => {
	const file = plantPlan("2026-10-04 we!rd slug", "- [ ] 1. A\n");
	const resolved = resolveSpec(file);
	if ("error" in resolved) throw new Error(resolved.error);
	assert.match(resolved.slug, /^[a-zA-Z0-9._-]+$/);
});

test("ledger: append then tail newest-last; corrupt lines skipped; missing file is empty", () => {
	appendLedgerEntry("t", { ts: "1", sessionId: "s", event: "note", text: "first" });
	appendLedgerEntry("t", { ts: "2", sessionId: "s", event: "task-done", text: "second" });
	assert.deepEqual(
		readLedger("t", 10).map((e) => e.text),
		["first", "second"],
	);
	appendFileSync(path.join(projectDir(), "work", "t.ledger.jsonl"), "{not json\n", "utf-8");
	assert.equal(readLedger("t", 10).length, 2);
	assert.deepEqual(
		readLedger("t", 1).map((e) => e.text),
		["second"],
	);
	assert.deepEqual(readLedger("missing-slug", 5), []);
});

test("readLedger: valid-JSON rows missing a string text/event are skipped, not cast blindly", () => {
	// The shape a child emulating work_note via bash actually wrote
	appendFileSync(
		path.join(projectDir(), "work", "t.ledger.jsonl"),
		`${JSON.stringify({ ts: "3", sessionId: "unknown", event: "verified", slug: "t", verification: "checks pass" })}\n`,
		"utf-8",
	);
	appendFileSync(
		path.join(projectDir(), "work", "t.ledger.jsonl"),
		`${JSON.stringify({ ts: "4", sessionId: "s", event: "note", text: 42 })}\n`,
		"utf-8",
	);
	appendLedgerEntry("t", { ts: "5", sessionId: "s", event: "note", text: "third" });
	assert.deepEqual(
		readLedger("t", 10).map((e) => e.text),
		["first", "second", "third"],
	);
	appendFileSync(
		path.join(projectDir(), "work", "t.ledger.jsonl"),
		`${JSON.stringify({ ts: "6", sessionId: "s", event: "verified", text: "old-shape verified row", verifiedBy: "reviewer" })}\n`,
		"utf-8",
	);
	const oldRow = readLedger("t", 10).at(-1);
	assert.equal(oldRow?.event, "verified");
	assert.equal(oldRow?.text, "old-shape verified row");
	assert.equal(oldRow?.lens, undefined);
	assert.equal(oldRow?.verdict, undefined);
	assert.equal(oldRow?.round, undefined);
});

test("readLedger: a ledger over 64KB reads only the tail window and matches the full parse", () => {
	const slug = "big-ledger";
	for (let i = 0; i < 200; i += 1) {
		appendLedgerEntry(slug, {
			ts: "2026-10-25T00:00:00.000Z",
			sessionId: "s",
			event: "note",
			text: `row ${i} ${"x".repeat(300)}`,
		});
	}
	const ledgerPath = path.join(projectDir(), "work", `${slug}.ledger.jsonl`);
	assert.ok(statSync(ledgerPath).size > 64 * 1024, "fixture must exceed the tail threshold");

	// golden: whole-file parse, the pre-window readLedger behavior
	const full = readFileSync(ledgerPath, "utf-8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line));
	assert.equal(full.length, 200);
	assert.deepEqual(
		readLedger(slug, 2).map((e) => e.text),
		full.slice(-2).map((e) => e.text),
	);
	assert.deepEqual(readLedger(slug, 2), full.slice(-2));
});

test("activeWorkFor: newest active binding for the session wins; paused/complete/other sessions skipped", () => {
	assert.equal(activeWorkFor(null), null);
	assert.equal(activeWorkFor("ses-none"), null);
	plantState({ slug: "old", sessionId: "ses-a", lastActiveAt: 100 });
	plantState({ slug: "new", sessionId: "ses-a", lastActiveAt: 200 });
	plantState({ slug: "paused", sessionId: "ses-a", status: "paused", lastActiveAt: 300 });
	plantState({ slug: "done", sessionId: "ses-a", status: "complete", lastActiveAt: 400 });
	plantState({ slug: "other", sessionId: "ses-b", lastActiveAt: 500 });
	assert.equal(activeWorkFor("ses-a")?.slug, "new");
	const listed = listWorkStates();
	assert.deepEqual(
		listed.map((s) => s.slug),
		["old", "new", "paused", "done", "other"],
	);
});

test("workTitleLine: subject and progress, missing plan silent, complete binding invisible", () => {
	assert.equal(workTitleLine(null), "");
	assert.equal(workTitleLine("ses-none"), "");
	const file = plantPlan("title-plan", "- [x] 1. A\n- [ ] 2. B\n");
	plantState({
		slug: "2026-11-05-title-plan",
		specPath: file,
		sessionId: "ses-t",
		lastActiveAt: 900,
	});
	assert.equal(workTitleLine("ses-t"), "spec title-plan: 1/2 tasks done");
	plantState({
		slug: "title-missing",
		specPath: "/nowhere.md",
		sessionId: "ses-t2",
		lastActiveAt: 999,
	});
	assert.equal(workTitleLine("ses-t2"), "");
	plantState({
		slug: "2026-11-05-title-plan",
		specPath: file,
		sessionId: "ses-t3",
		status: "complete",
		completedAt: 2,
		lastActiveAt: 901,
	});
	assert.equal(workTitleLine("ses-t3"), "");
});

test("work state round-trips through disk", () => {
	plantState({ slug: "round", sessionId: "ses-x" });
	const read = readWorkState("round");
	assert.equal(read?.specPath, "/nowhere.md");
	assert.equal(read?.status, "active");
	assert.equal(readWorkState("absent"), null);
});

test("ledgerAppendError: unknown slug errors, closed work refuses, active work allows", () => {
	assert.match(ledgerAppendError("ghost"), /no work state for slug "ghost"/);
	plantState({ slug: "paused-w", status: "paused" });
	assert.match(ledgerAppendError("paused-w"), /paused/);
	plantState({ slug: "done-w", status: "complete" });
	assert.match(ledgerAppendError("done-w"), /its ledger is closed/);
	plantState({ slug: "open-w" });
	assert.equal(ledgerAppendError("open-w"), null);
});

test("resolveLedgerSlug: paraphrased dispatch slugs resolve; ambiguity and misses name candidates", () => {
	plantState({ slug: "2026-10-04-fix-widget-thing" });
	assert.deepEqual(resolveLedgerSlug("2026-10-04-fix-widget-thing"), {
		slug: "2026-10-04-fix-widget-thing",
	});
	// the churn case: a lead paraphrases the dated stem in a dispatch text
	assert.deepEqual(resolveLedgerSlug("fix-widget-thing"), {
		slug: "2026-10-04-fix-widget-thing",
	});
	assert.deepEqual(resolveLedgerSlug("2026-10-04-fix-widget"), {
		slug: "2026-10-04-fix-widget-thing",
	});

	plantState({ slug: "2026-10-05-fix-widget" });
	const ambiguous = resolveLedgerSlug("fix-widget");
	assert.ok(
		"error" in ambiguous &&
			/ambiguous/.test(ambiguous.error) &&
			/2026-10-04-fix-widget-thing/.test(ambiguous.error) &&
			/2026-10-05-fix-widget/.test(ambiguous.error),
	);

	const miss = resolveLedgerSlug("ghost-xyz");
	assert.ok(
		"error" in miss &&
			/no work state for slug "ghost-xyz"/.test(miss.error) &&
			/known works/.test(miss.error),
	);

	// ledgerAppendError rides the same resolution, so a paraphrased slug journals fine
	assert.equal(ledgerAppendError("fix-widget-thing"), null);
});

test("workContextBlock: injects plan path, progress, next task; missing plan surfaces; complete is silent", () => {
	const file = plantPlan("ctx", "- [x] 1. A\n- [ ] 2. B\n");
	plantState({ slug: "ctx", specPath: file, sessionId: "ses-a", lastActiveAt: 2000 });
	const block = workContextBlock("ses-a");
	assert.match(block, /<torus-work>/);
	assert.match(block, /\$TORUS_STATE_DIR\/plans\/ctx\.md/);
	assert.ok(!block.includes(HOME));
	assert.match(block, /1\/2 tasks checked/);
	assert.match(block, /Next: L2 2\. B/);
	assert.match(block, /work_note/);

	plantState({ slug: "gone", specPath: "/nowhere.md", sessionId: "ses-b", lastActiveAt: 999 });
	assert.match(workContextBlock("ses-b"), /Plan MISSING/);

	plantState({ slug: "ctx", specPath: file, sessionId: "ses-c", status: "complete" });
	assert.equal(workContextBlock("ses-c"), "");
});

test("workContextBlock: gap-closed rows count as done, are skipped for next, and are noted in progress", () => {
	const file = plantPlan("ctx-gap", "- [~] 1. A\n- [x] 2. B\n- [ ] 3. C\n- [ ] 4. D\n");
	plantState({ slug: "ctx-gap", specPath: file, sessionId: "ses-gap", lastActiveAt: 3000 });
	const block = workContextBlock("ses-gap");
	assert.match(block, /2\/4 tasks checked \(1 closed with gaps/);
	assert.match(block, /Next: L3 3\. C/);
	assert.ok(!block.includes("Next: L1"), "a gap-closed row is never the next task");
});

test("workContextBlock caches the active-work lookup: the no-work case skips disk on repeat; writes invalidate", () => {
	plantState({ slug: "stale-a", sessionId: "ses-other-a", lastActiveAt: 10 });
	plantState({ slug: "stale-b", sessionId: "ses-other-b", lastActiveAt: 20 });
	plantState({ slug: "stale-c", sessionId: "ses-other-c", lastActiveAt: 30 });

	const before = _workStats().listScans;
	assert.equal(workContextBlock("ses-idle"), "", "no active work bound for this session");
	assert.equal(_workStats().listScans, before + 1, "first call scans once");

	assert.equal(workContextBlock("ses-idle"), "");
	assert.equal(_workStats().listScans, before + 1, "cached negative result: zero further scans");

	// a work_start-shaped state write is the invalidation path; the next lookup rescans
	plantState({ slug: "stale-d", sessionId: "ses-other-d", lastActiveAt: 40 });
	assert.equal(_workStats().listScans, before + 1, "the write itself does not scan");
	assert.equal(workContextBlock("ses-idle"), "");
	assert.equal(_workStats().listScans, before + 2, "invalidated entry forces one rescan");
});

/** Plant `md` as plan `<name>` bound to its own session and return that session's per-turn work block. */
function blockFor(name, md) {
	const file = plantPlan(name, md);
	plantState({ slug: name, specPath: file, sessionId: `ses-${name}`, lastActiveAt: 1000 });
	return workContextBlock(`ses-${name}`);
}

/** The block with its elapsed clock masked, so the whole text can be pinned. */
function clockless(block) {
	return block.replace(/tasks checked \([^)]*\)/, "tasks checked (T)");
}

test("workContextBlock: a plan with no Blocked by lines and one open task reads exactly as before", () => {
	const block = clockless(blockFor("ctx-plain", validPlanBody()));
	assert.equal(
		block,
		[
			"<torus-work>",
			"Active spec execution; the spec file is the contract, resume from it and the ledger, never from memory",
			"Spec: $TORUS_STATE_DIR/plans/ctx-plain.md — 0/2 tasks checked (T)",
			"Next: L5 1. A",
			"Record evidence with work_note; only work_complete (which refuses while any task is open) ends execution.",
			"</torus-work>",
		].join("\n"),
	);
});

test("workContextBlock: two open tasks of one wave both appear, the first as Next and the second as Frontier", () => {
	const block = blockFor("ctx-frontier", validPlanBody({ tasks: ["- [ ] 1. A", "- [ ] 2. B"] }));
	assert.ok(block.includes("\nNext: L5 1. A\nFrontier: L7 2. B\n"), block);
	assert.ok(!block.includes("F1."), "the final wave waits behind the open numbered wave");
});

test("workContextBlock: twelve frontier tasks print nine Frontier task lines, then a line counting the other two", () => {
	const rows = Array.from({ length: 12 }, (_, i) => `${i + 1}. T${i + 1}`);
	const block = blockFor("ctx-twelve", validPlanBody({ tasks: rows.map((row) => `- [ ] ${row}`) }));
	const frontier = block.split("\n").filter((line) => line.startsWith("Frontier:"));
	assert.equal(frontier.length, 10);
	assert.deepEqual(
		frontier.slice(0, 9),
		rows.slice(1, 10).map((row, i) => `Frontier: L${7 + 2 * i} ${row}`),
	);
	assert.equal(frontier[9], "Frontier: …and 2 more");
	assert.ok(block.includes("\nNext: L5 1. T1\n"), block);
	assert.ok(
		!block.includes("T11") && !block.includes("T12"),
		"the eleventh and twelfth are only counted",
	);
});

test("workContextBlock: only final-verification rows open keeps one Next line and prints no Frontier line", () => {
	const block = blockFor(
		"ctx-final-only",
		validPlanBody({
			tasks: ["- [x] 1. A"],
			finals: ["- [ ] F1. Verify the work end to end", "- [ ] F2. Stopping-condition QA"],
		}),
	);
	assert.deepEqual(
		block.split("\n").filter((line) => line.startsWith("Next:") || line.startsWith("Frontier:")),
		["Next: L10 F1. Verify the work end to end"],
	);
});

test("a plan edited into a blocking cycle after binding empties the frontier: the block says Blocked, a fresh work_start refuses on the lint", async () => {
	setCurrentSessionId("ses-cycle");
	const file = plantPlan("cycle", validPlanBody());
	const started = await workTools().work_start.execute("t", { spec: "cycle" });
	assert.equal(started.isError, undefined);

	writeFileSync(
		file,
		validPlanBody({ tasks: ["- [ ] 1. A\n  Blocked by: 2", "- [ ] 2. B\n  Blocked by: 1"] }),
		"utf-8",
	);
	const block = workContextBlock("ses-cycle");
	assert.ok(
		block.includes(
			"\nBlocked: 3 open task(s) wait on open blockers; check the plan's Blocked by lines\n",
		),
		block,
	);
	assert.ok(!block.includes("\nNext:"), "no task can run, so none is named next");

	const refused = await workTools().work_start.execute("t", { spec: "cycle" });
	assert.equal(refused.isError, true);
	assert.equal(
		refused.content[0].text,
		"REFUSED — spec lint: line 5: Blocked by names a task row at or after its own: 2",
	);
});

function workTools(pi = {}) {
	const tools = [];
	const ambientChild = process.env["TORUS_ENGINE_CHILD"];
	delete process.env["TORUS_ENGINE_CHILD"];
	try {
		registerWork({ registerTool: (t) => tools.push(t), on: () => {}, ...pi });
	} finally {
		if (ambientChild !== undefined) process.env["TORUS_ENGINE_CHILD"] = ambientChild;
	}
	return Object.fromEntries(tools.map((t) => [t.name, t]));
}

test("work_start refuses unmarked specs: exact REFUSED text, no state file, no start row; checkbox fakes do not count", async () => {
	setCurrentSessionId("ses-gate");
	const { work_start } = workTools();

	plantPlan("gate-unmarked", validPlanBody({ approval: null }));
	const refused = await work_start.execute("t", { spec: "gate-unmarked" });
	assert.equal(refused.isError, true);
	assert.equal(
		refused.content[0].text,
		'REFUSED — spec lacks an approval marker (add a line "Approval: <user/date>", or "Approval: skipped (--yes)" to bind without review)',
	);
	assert.equal(readWorkState("gate-unmarked"), null, "no state file on refusal");
	assert.deepEqual(readLedger("gate-unmarked", 5), [], "no start row on refusal");

	// a checkbox-shaped fake is a task row, not approval — the plan has tasks yet still refuses
	plantPlan(
		"gate-fake",
		validPlanBody({ approval: null, tasks: ["- [ ] Approval: fake", "- [ ] 1. A"] }),
	);
	const fakeRefused = await work_start.execute("t", { spec: "gate-fake" });
	assert.equal(fakeRefused.isError, true);
	assert.match(fakeRefused.content[0].text, /REFUSED — spec lacks an approval marker/);
});

test("work_start binds approved plans: marker text, skipped escape, and assumeApproved recorded in the start row", async () => {
	setCurrentSessionId("ses-gate");
	const { work_start } = workTools();

	plantPlan("gate-marked", validPlanBody());
	const marked = await work_start.execute("t", { spec: "gate-marked" });
	assert.equal(marked.isError, undefined);
	assert.ok(readWorkState("gate-marked"), "state written on bind");
	const markedRows = readLedger("gate-marked", 5);
	assert.equal(markedRows.at(-1)?.event, "start");
	assert.equal(markedRows.at(-1)?.approval, "tankdonut 2026-10-07");

	plantPlan("gate-skipped", validPlanBody({ approval: "Approval: skipped (--yes)" }));
	const skipped = await work_start.execute("t", { spec: "gate-skipped" });
	assert.equal(skipped.isError, undefined);
	assert.equal(readLedger("gate-skipped", 1).at(-1)?.approval, "skipped (--yes)");

	plantPlan("gate-assume", validPlanBody({ approval: null }));
	const assumed = await work_start.execute("t", { spec: "gate-assume", assumeApproved: true });
	assert.equal(assumed.isError, undefined);
	assert.ok(readWorkState("gate-assume"), "escape hatch still binds state");
	assert.equal(readLedger("gate-assume", 1).at(-1)?.approval, "assumed");
});

test("work_start refuses specs that fail the spec lint: exact text names the offending line, no state, no start row", async () => {
	setCurrentSessionId("ses-lint");
	const { work_start } = workTools();

	plantPlan("lint-bad", malformedPlanBody());
	const refused = await work_start.execute("t", { spec: "lint-bad" });
	assert.equal(refused.isError, true);
	assert.equal(
		refused.content[0].text,
		"REFUSED — spec lint: line 5: task row has no Acceptance: detail line",
	);
	assert.equal(readWorkState("lint-bad"), null, "no state file on lint refusal");
	assert.deepEqual(readLedger("lint-bad", 5), [], "no start row on lint refusal");
});

test("work_start binds a grammar-valid plan: slug returned, state written, start row journaled", async () => {
	setCurrentSessionId("ses-lint-ok");
	const { work_start } = workTools();

	plantPlan("lint-ok", validPlanBody());
	const out = await work_start.execute("t", { spec: "lint-ok" });
	assert.equal(out.isError, undefined);
	assert.equal(out.details.slug, "lint-ok");
	assert.match(out.content[0].text, /^Started:/);
	assert.ok(readWorkState("lint-ok"), "state written on bind");
	assert.equal(readLedger("lint-ok", 1).at(-1)?.event, "start");
});

test("assumeApproved does not bypass the spec lint: a malformed spec still refuses", async () => {
	setCurrentSessionId("ses-lint-assume");
	const { work_start } = workTools();

	plantPlan("lint-assume", malformedPlanBody(null));
	const refused = await work_start.execute("t", { spec: "lint-assume", assumeApproved: true });
	assert.equal(refused.isError, true);
	assert.equal(
		refused.content[0].text,
		"REFUSED — spec lint: line 3: task row has no Acceptance: detail line",
	);
	assert.equal(readWorkState("lint-assume"), null, "no state file on lint refusal");
});

test("the spec lint gate runs before the approval gate: a spec failing both refuses with the lint", async () => {
	setCurrentSessionId("ses-lint-order");
	const { work_start } = workTools();

	plantPlan("lint-order", malformedPlanBody(null));
	const refused = await work_start.execute("t", { spec: "lint-order" });
	assert.equal(refused.isError, true);
	assert.match(refused.content[0].text, /REFUSED — spec lint/);
	assert.ok(
		!refused.content[0].text.includes("approval marker"),
		"the lint refusal wins over the approval refusal",
	);
});

test("work_start skips gap-closed rows when reporting the next task", async () => {
	setCurrentSessionId("ses-start-gap");
	const { work_start } = workTools();
	plantPlan("start-gap", validPlanBody({ tasks: ["- [~] 1. A", "- [ ] 2. B"] }));
	const out = await work_start.execute("t", { spec: "start-gap" });
	assert.equal(out.isError, undefined);
	assert.match(out.content[0].text, /1\/3 tasks checked/);
	assert.match(out.content[0].text, /Next: L7 2\. B/);
});

test("work_start's reply names the whole frontier: Next, then a Frontier line per further task, titles unsliced", async () => {
	setCurrentSessionId("ses-frontier-reply");
	const long = `2. ${"b ".repeat(60).trim()}`;
	plantPlan("frontier-reply", validPlanBody({ tasks: ["- [ ] 1. A", `- [ ] ${long}`] }));
	const out = await workTools().work_start.execute("t", { spec: "frontier-reply" });
	assert.equal(out.isError, undefined);
	assert.ok(
		out.content[0].text.endsWith(`\nNext: L5 1. A\nFrontier: L7 ${long}`),
		out.content[0].text,
	);

	const block = workContextBlock("ses-frontier-reply");
	assert.ok(block.includes(`\nNext: L5 1. A\nFrontier: L7 ${long.slice(0, 100)}\n`), block);
});

test("work_note admits converge rows: append via the tool, tail keeps the event intact", async () => {
	plantState({ slug: "open-cv" });
	const { work_note } = workTools();

	const out = await work_note.execute("t", {
		event: "converge",
		text: "waves synthesized: what shipped, what verification proved, residual risks",
		slug: "open-cv",
	});
	assert.equal(out.isError, undefined);
	assert.match(out.content[0].text, /\[converge\] waves synthesized/);

	const rows = readLedger("open-cv", 5);
	assert.equal(rows.at(-1)?.event, "converge");
	assert.equal(
		rows.at(-1)?.text,
		"waves synthesized: what shipped, what verification proved, residual risks",
	);
	assert.deepEqual(
		readLedger("open-cv", 1).map((e) => e.event),
		["converge"],
	);
});

test("work_note verified rows carry lens, verdict, and round onto the ledger row", async () => {
	plantState({ slug: "typed-verdict" });
	const { work_note } = workTools();

	const out = await work_note.execute("t", {
		event: "verified",
		text: "security REJECT round 2 — injection at src/shell.ts:41, user input reaches a shell unquoted",
		verifiedBy: "reviewer",
		lens: "security",
		verdict: "REJECT",
		round: 2,
		slug: "typed-verdict",
	});
	assert.equal(out.isError, undefined);
	assert.match(out.content[0].text, /\[verified\] security REJECT round 2/);

	const row = readLedger("typed-verdict", 1).at(-1);
	assert.equal(row?.lens, "security");
	assert.equal(row?.verdict, "REJECT");
	assert.equal(row?.round, 2);

	// the raw JSONL line carries the typed fields, not just the parsed view
	const raw = readFileSync(path.join(projectDir(), "work", "typed-verdict.ledger.jsonl"), "utf-8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.at(-1);
	const parsed = JSON.parse(raw);
	assert.equal(parsed.lens, "security");
	assert.equal(parsed.verdict, "REJECT");
	assert.equal(parsed.round, 2);
});

test("work_note verified rows carry declined follow-ups verbatim through readLedger", async () => {
	plantState({ slug: "declined-verified" });
	const { work_note } = workTools();

	const declined =
		"unused helper at src/shell.ts:12 — deleted; stale retry note in README — reworded to match the flag";
	const out = await work_note.execute("t", {
		event: "verified",
		text: "round 1 findings retired",
		verifiedBy: "lead",
		declined,
		slug: "declined-verified",
	});
	assert.equal(out.isError, undefined);

	const row = readLedger("declined-verified", 1).at(-1);
	assert.equal(row?.declined, declined);

	// the raw JSONL line carries the field verbatim, not just the parsed view
	const raw = readFileSync(
		path.join(projectDir(), "work", "declined-verified.ledger.jsonl"),
		"utf-8",
	)
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.at(-1);
	assert.equal(JSON.parse(raw).declined, declined);
});

test("work_note task-done rows carry declined follow-ups too", async () => {
	plantState({ slug: "declined-task-done" });
	const { work_note } = workTools();

	const out = await work_note.execute("t", {
		event: "task-done",
		text: "suite green",
		verification: "npm test (exit 0)",
		declined: "bench drift flagged in review — re-measured, within noise",
		slug: "declined-task-done",
	});
	assert.equal(out.isError, undefined);
	assert.equal(
		readLedger("declined-task-done", 1).at(-1)?.declined,
		"bench drift flagged in review — re-measured, within noise",
	);
});

test("work_note rows without declined carry no declined key at all", async () => {
	plantState({ slug: "no-declined" });
	const { work_note } = workTools();

	const out = await work_note.execute("t", {
		event: "verified",
		text: "clean pass",
		verifiedBy: "lead",
		slug: "no-declined",
	});
	assert.equal(out.isError, undefined);

	const raw = readFileSync(path.join(projectDir(), "work", "no-declined.ledger.jsonl"), "utf-8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.at(-1);
	assert.equal("declined" in JSON.parse(raw), false, "no declined key on the persisted row");
	assert.equal(readLedger("no-declined", 1).at(-1)?.declined, undefined);
});

test("work_note documentation names the declined field and its free-text shape", () => {
	const { work_note } = workTools();

	assert.match(work_note.description, /declined lists each declined finding/);
	const schema = work_note.parameters.properties["declined"];
	assert.ok(schema, "declined is a documented parameter");
	assert.match(schema.description, /free text/);
	assert.match(schema.description, /semicolon-separated/);
});

test("work_note refuses a junk verdict by name", async () => {
	plantState({ slug: "junk-verdict" });
	const { work_note } = workTools();

	const refused = await work_note.execute("t", {
		event: "verified",
		text: "security MAYBE round 2",
		lens: "security",
		verdict: "MAYBE",
		round: 2,
		slug: "junk-verdict",
	});
	assert.equal(refused.isError, true);
	assert.equal(refused.content[0].text, "invalid verdict: MAYBE (OKAY or REJECT)");
	assert.deepEqual(readLedger("junk-verdict", 5), [], "no row on refusal");
});

test("work_note refuses lens/verdict/round on a non-verified event by name", async () => {
	plantState({ slug: "typed-task-done" });
	const { work_note } = workTools();

	const refused = await work_note.execute("t", {
		event: "task-done",
		text: "typed facts do not ride task-done",
		lens: "security",
		verdict: "OKAY",
		round: 1,
		slug: "typed-task-done",
	});
	assert.equal(refused.isError, true);
	assert.match(
		refused.content[0].text,
		/REFUSED — lens, verdict, and round may only ride the verified event \(got task-done\)/,
	);
	assert.deepEqual(readLedger("typed-task-done", 5), [], "no row on refusal");
});

test("work_note refuses an empty or multiline lens and a non-positive or fractional round", async () => {
	plantState({ slug: "typed-invalid" });
	const { work_note } = workTools();

	for (const lens of ["", "security\nreview"]) {
		const refused = await work_note.execute("t", {
			event: "verified",
			text: "bad lens",
			lens,
			verdict: "OKAY",
			round: 1,
			slug: "typed-invalid",
		});
		assert.equal(refused.isError, true);
		assert.equal(refused.content[0].text, "invalid lens: must be a non-empty single-line string");
	}
	for (const round of [0, 1.5, -2]) {
		const refused = await work_note.execute("t", {
			event: "verified",
			text: "bad round",
			lens: "security",
			verdict: "OKAY",
			round,
			slug: "typed-invalid",
		});
		assert.equal(refused.isError, true);
		assert.equal(refused.content[0].text, "invalid round: must be a positive integer");
	}
	assert.deepEqual(readLedger("typed-invalid", 5), [], "no row on any refusal");
});

test("work_note mirrors each ledger row into the session as one torus.work-ledger entry", async () => {
	plantState({ slug: "mirror" });
	const mirrored = [];
	const { work_note } = workTools({
		appendEntry: (customType, data) => mirrored.push({ customType, data }),
	});

	const out = await work_note.execute("t", {
		event: "task-done",
		text: "mirror row",
		slug: "mirror",
		verification: "npm test → 0 fail",
	});
	assert.equal(out.isError, undefined);

	assert.equal(mirrored.length, 1, "exactly one mirror entry per row");
	assert.equal(mirrored[0].customType, "torus.work-ledger");
	assert.deepEqual(mirrored[0].data, readLedger("mirror", 1).at(-1));

	workTools(); // drop the mirror binding for later tests
});

test("a throwing session mirror never breaks the file append", async () => {
	plantState({ slug: "mirror-throw" });
	const { work_note } = workTools({
		appendEntry: () => {
			throw new Error("session store unavailable");
		},
	});

	const out = await work_note.execute("t", {
		event: "note",
		text: "row survives mirror failure",
		slug: "mirror-throw",
	});
	assert.equal(out.isError, undefined);
	const row = readLedger("mirror-throw", 1).at(-1);
	assert.equal(row.event, "note");
	assert.equal(row.text, "row survives mirror failure");

	workTools(); // drop the throwing mirror binding
});

test("work_start with a stem resolves the plan from the project dir and writes state under the project work dir", async () => {
	setCurrentSessionId("ses-bind");
	const { work_start } = workTools();
	const file = plantPlan("proj-bind", validPlanBody());

	const out = await work_start.execute("t", { spec: "proj-bind" });
	assert.equal(out.isError, undefined);

	const dir = path.join(projectDir(), "work");
	assert.equal(existsSync(path.join(dir, "proj-bind.json")), true, "state in project work dir");
	assert.equal(
		existsSync(path.join(dir, "proj-bind.ledger.jsonl")),
		true,
		"ledger in project work dir",
	);
	assert.equal(readWorkState("proj-bind")?.specPath, file);
	assert.equal(readLedger("proj-bind", 1).at(-1)?.event, "start");
});

test("a flat-store plan, state, and ledger twin is ignored", () => {
	const flatPlans = path.join(process.env["TORUS_HOME"], "plans");
	mkdirSync(flatPlans, { recursive: true });
	const flatPlan = plantPlanIn(flatPlans, "flat-plan", "- [ ] 1. A\n");

	const resolved = resolveSpec("flat-plan");
	assert.ok("error" in resolved, "a plan in the abandoned dir must not resolve");

	const flatWork = path.join(process.env["TORUS_HOME"], "work");
	mkdirSync(flatWork, { recursive: true });
	writeFileSync(
		path.join(flatWork, "flat-work.json"),
		JSON.stringify({
			slug: "flat-work",
			specPath: flatPlan,
			sessionId: "ses-old",
			status: "active",
			createdAt: 1,
			startedAt: 1,
			lastActiveAt: 1,
			completedAt: null,
		}),
		"utf-8",
	);
	writeFileSync(
		path.join(flatWork, "flat-work.ledger.jsonl"),
		`${JSON.stringify({ ts: "1", sessionId: "ses-old", event: "note", text: "old row" })}\n`,
		"utf-8",
	);

	assert.equal(readWorkState("flat-work"), null);
	assert.ok(!listWorkStates().some((s) => s.slug === "flat-work"));
	assert.deepEqual(readLedger("flat-work", 5), []);
});

test("two project cwds with the same plan stem create separate work states and ledgers", async () => {
	const projA = mkdtempSync(path.join(tmpdir(), "work-proj-a-"));
	const projB = mkdtempSync(path.join(tmpdir(), "work-proj-b-"));
	const realCwd = process.cwd();
	const restoreEnv = stripEngineEnv();
	try {
		process.chdir(projA);
		const cwdA = process.cwd();
		plantPlan("shared-stem", validPlanBody());
		setCurrentSessionId("ses-a");
		const startedA = await workTools().work_start.execute("t", { spec: "shared-stem" });
		assert.equal(startedA.isError, undefined);
		assert.equal(
			readWorkState("shared-stem")?.specPath,
			path.join(projectDir(cwdA), "plans", "shared-stem.md"),
		);

		process.chdir(projB);
		const cwdB = process.cwd();
		plantPlan("shared-stem", validPlanBody({ tasks: ["- [ ] 1. B"] }));
		setCurrentSessionId("ses-b");
		const startedB = await workTools().work_start.execute("t", { spec: "shared-stem" });
		assert.equal(startedB.isError, undefined);
		assert.equal(
			readWorkState("shared-stem")?.specPath,
			path.join(projectDir(cwdB), "plans", "shared-stem.md"),
		);

		const stateA = JSON.parse(
			readFileSync(path.join(projectDir(cwdA), "work", "shared-stem.json"), "utf-8"),
		);
		const stateB = JSON.parse(
			readFileSync(path.join(projectDir(cwdB), "work", "shared-stem.json"), "utf-8"),
		);
		assert.equal(stateA.sessionId, "ses-a");
		assert.equal(stateB.sessionId, "ses-b");

		process.chdir(cwdA);
		assert.deepEqual(
			readLedger("shared-stem", 10).map((e) => e.event),
			["start"],
		);
		assert.equal(readWorkState("shared-stem")?.sessionId, "ses-a");
		process.chdir(cwdB);
		assert.deepEqual(
			readLedger("shared-stem", 10).map((e) => e.event),
			["start"],
		);
		assert.equal(readWorkState("shared-stem")?.sessionId, "ses-b");
	} finally {
		process.chdir(realCwd);
		restoreEnv();
	}
});

test("an explicit cross-project slug stays addressable via work_note slug resolution", async () => {
	const projA = mkdtempSync(path.join(tmpdir(), "work-proj-x-"));
	const projB = mkdtempSync(path.join(tmpdir(), "work-proj-y-"));
	const realCwd = process.cwd();
	const restoreEnv = stripEngineEnv();
	try {
		process.chdir(projA);
		plantState({ slug: "cross-proj-work", sessionId: "ses-lead" });

		process.chdir(projB);
		assert.deepEqual(resolveLedgerSlug("cross-proj-work"), { slug: "cross-proj-work" });
		assert.equal(ledgerAppendError("cross-proj-work"), null);

		setCurrentSessionId("ses-builder");
		const { work_note } = workTools();
		const out = await work_note.execute("t", {
			event: "note",
			text: "cross-project row",
			slug: "cross-proj-work",
		});
		assert.equal(out.isError, undefined);
		assert.match(out.content[0].text, /\[note\] cross-project row/);
	} finally {
		process.chdir(realCwd);
		restoreEnv();
	}
});

test("work_complete passes a gap-closed plan and lists the gaps in the report", async () => {
	setCurrentSessionId("ses-complete");
	const longTitle = `3. ${"gap ".repeat(30)}`;
	const file = plantPlan(
		"done-gaps",
		[
			"# plan",
			"",
			"Approval: tankdonut 2026-10-07",
			"",
			"- [x] 1. A",
			"- [~] 2. B",
			`- [~] ${longTitle}`,
		].join("\n"),
	);
	plantState({ slug: "done-gaps", specPath: file, sessionId: "ses-complete" });
	const { work_complete } = workTools();
	const out = await work_complete.execute("t", { summary: "everything closed, two with gaps" });
	assert.equal(out.isError, undefined, "gap-closed rows satisfy the gate");
	const text = out.content[0].text;
	assert.match(text, /WORK COMPLETE/);
	assert.match(text, /GAPS:/);
	assert.match(text, /- L6: 2\. B/);
	assert.ok(
		text.includes(`- L7: ${longTitle.slice(0, 80)}`),
		"titles slice to 80 like blocker messages",
	);
	assert.ok(!text.includes("- L5:"), "checked rows are not listed as gaps");
	assert.equal(readWorkState("done-gaps")?.status, "complete");
	assert.equal(readLedger("done-gaps", 1).at(-1)?.event, "complete");
});

const RETRO_HINT =
	"This ledger holds blocked rows or repeated rejections; a retro has material — consider running the retro skill.";

/** A fully closed plan with an active work state, ready for work_complete. */
function plantCompletedPlan(slug) {
	const file = plantPlan(
		slug,
		validPlanBody({
			tasks: ["- [x] 1. A"],
			finals: ["- [x] F1. Verify the work end to end"],
		}),
	);
	plantState({ slug, specPath: file, sessionId: "ses-complete" });
}

async function completeSlug() {
	const { work_complete } = workTools();
	const out = await work_complete.execute("t", { summary: "done" });
	assert.equal(out.isError, undefined);
	return out.content[0].text;
}

test("work_complete hints at a retro when the ledger holds a blocked row", async () => {
	setCurrentSessionId("ses-complete");
	plantCompletedPlan("retro-blocked");
	appendLedgerEntry("retro-blocked", {
		ts: "1",
		sessionId: "s",
		event: "blocked",
		text: "stuck on the registry",
	});
	const text = await completeSlug("retro-blocked");
	assert.ok(text.endsWith(RETRO_HINT), "hint is the summary's suffix");
});

test("work_complete hints at a retro on two REJECT verified rows", async () => {
	setCurrentSessionId("ses-complete");
	plantCompletedPlan("retro-rejects");
	appendLedgerEntry("retro-rejects", {
		ts: "1",
		sessionId: "s",
		event: "verified",
		text: "round 1",
		verdict: "REJECT",
	});
	appendLedgerEntry("retro-rejects", {
		ts: "2",
		sessionId: "s",
		event: "verified",
		text: "round 2",
		verdict: "REJECT",
	});
	const text = await completeSlug("retro-rejects");
	assert.ok(text.endsWith(RETRO_HINT), "hint is the summary's suffix");
});

test("work_complete stays silent on one REJECT with no blocked rows", async () => {
	setCurrentSessionId("ses-complete");
	plantCompletedPlan("retro-one-reject");
	appendLedgerEntry("retro-one-reject", {
		ts: "1",
		sessionId: "s",
		event: "verified",
		text: "round 1",
		verdict: "REJECT",
	});
	const text = await completeSlug("retro-one-reject");
	assert.ok(!text.includes(RETRO_HINT), "a lone rejection is not retro material");
});

test("work_complete stays silent on a clean ledger", async () => {
	setCurrentSessionId("ses-complete");
	plantCompletedPlan("retro-clean");
	appendLedgerEntry("retro-clean", {
		ts: "1",
		sessionId: "s",
		event: "verified",
		text: "round 1",
		verdict: "OKAY",
	});
	const text = await completeSlug("retro-clean");
	assert.ok(!text.includes(RETRO_HINT), "a clean ledger appends nothing");
});

test("work_complete counts the ledger rows instead of interpolating them", async () => {
	setCurrentSessionId("ses-complete");
	plantCompletedPlan("rows-count");
	appendLedgerEntry("rows-count", {
		ts: "1",
		sessionId: "s",
		event: "verified",
		text: "round 1",
		verdict: "OKAY",
	});
	appendLedgerEntry("rows-count", {
		ts: "2",
		sessionId: "s",
		event: "note",
		text: "a note",
	});
	const text = await completeSlug("rows-count");
	assert.ok(text.includes("LEDGER ROWS: 2"), "the summary prints the row count");
	assert.ok(!text.includes("[object Object]"), "no row object leaks into the summary");
});

test("work_note refuses declined on events other than verified and task-done", async () => {
	setCurrentSessionId("ses-declined-guard");
	const { work_note } = workTools();
	const out = await work_note.execute("t", {
		event: "note",
		text: "a plain note",
		declined: "should not ride a note",
		slug: "declined-guard",
	});
	assert.ok(out.isError, "a note row cannot carry declined");
	assert.match(out.content[0].text, /REFUSED/);
	assert.match(out.content[0].text, /verified and task-done/);
});

// ---- issue bindings (tracker backends, stubbed) ----

/** An in-memory task issue as a backend lists it. */
function trackerIssue(overrides) {
	return {
		ref: 1,
		plan: "2026-10-08-issue-work",
		task: "1",
		wave: 1,
		title: "One",
		open: true,
		gap: false,
		blockers: [],
		assignee: null,
		...overrides,
	};
}

/**
 * A stub tracker factory injected through the work entry's test-only override:
 * claims and closes are recorded, a close flips the issue's open flag live,
 * and dispose is counted. Claims under the GitHub claimant so the assertion
 * never depends on the runner's git identity.
 */
function stubTracker(issues, kind = "github") {
	const calls = { claimed: [], closed: [], disposed: 0 };
	const backend = {
		async listTaskIssues() {
			return issues.map((issue) => ({ ...issue, blockers: [...issue.blockers] }));
		},
		async claim(ref, who) {
			calls.claimed.push([ref, who]);
		},
		async readBody(ref) {
			const issue = issues.find((candidate) => candidate.ref === ref);
			return issue === undefined ? "" : `body of #${ref}`;
		},
		async close(ref, comment, evidence) {
			calls.closed.push({ ref, comment, evidence });
			const issue = issues.find((candidate) => candidate.ref === ref);
			if (issue) issue.open = false;
		},
		dispose() {
			calls.disposed += 1;
		},
	};
	_setWorkTrackerFactory(() => ({ backend, kind }));
	return calls;
}

test("work_start binds a tracker task issue: claims it, snapshots the body and frontier, keys the ledger off the plan stem", async () => {
	setCurrentSessionId("ses-issue");
	const issues = [
		trackerIssue({ ref: 12, task: "1", title: "One" }),
		trackerIssue({ ref: 13, task: "2", title: "Two", blockers: [12] }),
		trackerIssue({ ref: 14, task: "3", title: "Three" }),
		trackerIssue({ ref: 15, task: "4", title: "Closed", open: false }),
		trackerIssue({ ref: 20, plan: "other-plan", task: "1", title: "Elsewhere" }),
	];
	const calls = stubTracker(issues);
	const { work_start } = workTools();
	const out = await work_start.execute("t", { issue: 12 });
	assert.equal(out.isError, undefined, out.content?.[0]?.text);
	assert.equal(out.details.slug, "2026-10-08-issue-work", "the slug is the issue's plan stem");
	assert.deepEqual(calls.claimed, [[12, "@me"]]);
	const state = readWorkState("2026-10-08-issue-work");
	assert.equal(state?.specPath, undefined, "an issue binding carries no specPath");
	assert.deepEqual(state?.issue, {
		ref: 12,
		stem: "2026-10-08-issue-work",
		task: "1",
		title: "One",
		body: "body of #12",
		frontier: [
			{ ref: 13, task: "2", title: "Two", blocked: true },
			{ ref: 14, task: "3", title: "Three", blocked: false },
		],
	});
	const rows = readLedger("2026-10-08-issue-work", 5);
	assert.equal(rows.length, 1);
	assert.equal(rows[0]?.event, "start");
	assert.equal(rows[0]?.approval, "claim #12");
	assert.equal(calls.disposed, 2, "both the read and the write backend are disposed");
	_setWorkTrackerFactory(null);
});

test("work_start refuses when both or neither of spec and issue are given", async () => {
	setCurrentSessionId("ses-issue-forms");
	const calls = stubTracker([]);
	const { work_start } = workTools();
	const both = await work_start.execute("t", { spec: "whatever", issue: 12 });
	assert.equal(both.isError, true);
	assert.match(both.content[0].text, /exactly one of spec, issue, or session work/);
	assert.match(both.content[0].text, /got spec and issue$/);
	const neither = await work_start.execute("t", {});
	assert.equal(neither.isError, true);
	assert.match(neither.content[0].text, /got none$/);
	assert.deepEqual(calls.claimed, [], "no claim on a malformed call");
	_setWorkTrackerFactory(null);
});

test("work_start refuses an unknown ref, a closed ref, and a tracker that is off", async () => {
	setCurrentSessionId("ses-issue-refs");
	stubTracker([
		trackerIssue({ ref: 12 }),
		trackerIssue({ ref: 13, open: false, task: "2", title: "Closed" }),
	]);
	const { work_start } = workTools();
	const unknown = await work_start.execute("t", { issue: 99 });
	assert.equal(unknown.isError, true);
	assert.match(unknown.content[0].text, /no task issue #99/);
	const closed = await work_start.execute("t", { issue: 13 });
	assert.equal(closed.isError, true);
	assert.match(closed.content[0].text, /#13 \(Closed\) is already closed/);
	_setWorkTrackerFactory(null);
	_setWorkTrackerFactory(() => null);
	const off = await work_start.execute("t", { issue: 12 });
	assert.equal(off.isError, true);
	assert.match(off.content[0].text, /REFUSED — the tracker is off/);
	_setWorkTrackerFactory(null);
});

test("the work block renders an issue binding: task line, Next, Frontier with states, footer", async () => {
	setCurrentSessionId("ses-issue-block");
	const plan = "2026-10-09-issue-block";
	stubTracker([
		trackerIssue({ ref: 12, task: "1", title: "One", plan }),
		trackerIssue({ ref: 13, task: "2", title: "Two", blockers: [12], plan }),
		trackerIssue({ ref: 14, task: "3", title: "Three", plan }),
	]);
	const { work_start } = workTools();
	const out = await work_start.execute("t", { issue: 12 });
	assert.equal(out.isError, undefined);
	const block = workContextBlock("ses-issue-block");
	const at = block.indexOf("Active task-issue execution");
	assert.ok(at !== -1, block);
	const lines = block.slice(at).split("\n");
	assert.deepEqual(lines.slice(0, 5), [
		"Active task-issue execution; the issue body is the contract, resume from it and the ledger, never from memory",
		"Task issue: #12 — One",
		"Next: 1. One",
		"Frontier: 2. Two (blocked)",
		"Frontier: 3. Three (open)",
	]);
	assert.ok(
		lines.includes(
			"Record evidence with work_note; only work_complete (which refuses while any task is open) ends execution.",
		),
		"the work_note footer closes the block",
	);
	_setWorkTrackerFactory(null);
});

test("the issue block caps the frontier at nine lines, then counts the rest", async () => {
	setCurrentSessionId("ses-issue-cap");
	const issues = [trackerIssue({ ref: 1, task: "1", title: "Bound" })];
	for (let n = 2; n <= 12; n += 1) {
		issues.push(trackerIssue({ ref: n, task: String(n), title: `T${n}` }));
	}
	stubTracker(issues);
	const { work_start } = workTools();
	const out = await work_start.execute("t", { issue: 1 });
	assert.equal(out.isError, undefined);
	const block = workContextBlock("ses-issue-cap");
	const frontier = block.split("\n").filter((line) => line.startsWith("Frontier:"));
	assert.equal(frontier.length, 10);
	assert.equal(frontier.at(-1), "Frontier: …and 2 more");
	_setWorkTrackerFactory(null);
});

test("workTitleLine titles an issue binding from the snapshot", async () => {
	setCurrentSessionId("ses-issue-title");
	stubTracker([trackerIssue({ ref: 12, task: "2", title: "Two" })]);
	const { work_start } = workTools();
	await work_start.execute("t", { issue: 12 });
	assert.equal(workTitleLine("ses-issue-title"), "spec issue-work: task 2 open");
	_setWorkTrackerFactory(null);
});

test("work_complete closes the bound issue with the ledger as evidence, and refuses once it is closed", async () => {
	setCurrentSessionId("ses-issue-complete");
	const issues = [trackerIssue({ ref: 12, task: "1", title: "One" })];
	const calls = stubTracker(issues);
	const { work_start, work_complete } = workTools();
	const started = await work_start.execute("t", { issue: 12 });
	assert.equal(started.isError, undefined, started.content?.[0]?.text);
	appendLedgerEntry("2026-10-08-issue-work", {
		ts: "1",
		sessionId: "ses-issue-complete",
		event: "note",
		text: "halfway there",
	});
	const done = await work_complete.execute("t", { summary: "ship it" });
	assert.equal(done.isError, undefined, done.content?.[0]?.text);
	assert.ok(done.content[0].text.includes("WORK COMPLETE"), done.content[0].text);
	assert.ok(done.content[0].text.includes("ISSUE: #12 One"), done.content[0].text);
	assert.equal(calls.closed.length, 1);
	const closed = calls.closed[0];
	assert.equal(closed.ref, 12);
	assert.match(closed.comment, /^Done: task 1 closed \d{4}-\d{2}-\d{2}$/);
	assert.ok(closed.evidence.includes("ship it"), "the complete row rides the evidence");
	assert.ok(closed.evidence.includes("halfway there"), "the whole ledger travels as evidence");
	assert.equal(readWorkState("2026-10-08-issue-work")?.status, "complete");
	assert.equal(issues[0].open, false, "the backend saw the close");
	assert.equal(workContextBlock("ses-issue-complete"), "", "completion stops the work block");

	// Another actor closes the issue before the session completes: refusal.
	setCurrentSessionId("ses-issue-complete-2");
	const issues2 = [trackerIssue({ ref: 30, task: "5", title: "Five" })];
	stubTracker(issues2);
	const started2 = await work_start.execute("t", { issue: 30 });
	assert.equal(started2.isError, undefined);
	issues2[0].open = false;
	const refused = await work_complete.execute("t", { summary: "late" });
	assert.equal(refused.isError, true);
	assert.match(refused.content[0].text, /#30 \(Five\) is already closed/);
	_setWorkTrackerFactory(null);
});

test("work_start binds a real local-backend task issue end to end, and work_complete closes it in the store", async () => {
	const { resolveTrackerConfig } = await import("../extensions/tracker/config.ts");
	const { createLocalBackend } = await import("../extensions/tracker/local.ts");
	const repo = mkdtempSync(path.join(tmpdir(), "work-issue-repo-"));
	const realCwd = process.cwd();
	const restoreEnv = stripEngineEnv();
	delete process.env["TORUS_TRACKER"];
	try {
		const config = await resolveTrackerConfig({ cwd: repo, stderr: () => {} });
		assert.equal(config.kind, "local");
		const backend = createLocalBackend({
			cwd: repo,
			stem: "2026-10-08-issue-work",
			labels: config.labels,
			issuesPath: config.issuesPath,
		});
		await backend.publishSpec({
			plan: "2026-10-08-issue-work",
			title: "Issue work",
			body: "spec body",
		});
		await backend.publishTaskIssue(
			{
				plan: "2026-10-08-issue-work",
				task: "1",
				wave: 1,
				title: "One",
				body: "Delivers: One\n\nOne's contract",
			},
			[],
		);
		await backend.publishTaskIssue(
			{
				plan: "2026-10-08-issue-work",
				task: "2",
				wave: 1,
				title: "Two",
				body: "Delivers: Two\n\nTwo's contract",
			},
			[1],
		);
		backend.dispose();

		process.chdir(repo);
		setCurrentSessionId("ses-issue-local");
		const { work_start, work_complete } = workTools();
		const started = await work_start.execute("t", { issue: 1 });
		assert.equal(started.isError, undefined, started.content?.[0]?.text);
		assert.equal(started.details.slug, "2026-10-08-issue-work");
		const state = readWorkState("2026-10-08-issue-work");
		assert.ok(
			state?.issue?.body.includes("One's contract"),
			"the file's body block is the snapshot body",
		);
		assert.deepEqual(state?.issue?.frontier, [{ ref: 2, task: "2", title: "Two", blocked: true }]);

		const done = await work_complete.execute("t", { summary: "local close" });
		assert.equal(done.isError, undefined, done.content?.[0]?.text);
		const store = path.join(repo, "docs", "issues", "2026-10-08-issue-work");
		const one = readdirSync(store).find((name) => name.startsWith("01-"));
		assert.ok(one !== undefined, "the ticket file exists");
		const text = readFileSync(path.join(store, one), "utf-8");
		assert.ok(text.includes("Status: closed"), "the close landed in the store");
		assert.ok(text.includes("```text"), "the evidence lands as a fenced block");
		assert.ok(text.includes("local close"), "the ledger's complete row rides the evidence");
	} finally {
		process.chdir(realCwd);
		restoreEnv();
	}
});

// ---- session bindings (the session's own program: no spec file, no task issue) ----

/** The clock the session-binding tests run under: local 27 December 2026, 10:00. */
const SESSION_CLOCK = new Date(2026, 11, 27, 10, 0, 0).getTime();

/** The dated slug a session binding derives for `name` under SESSION_CLOCK. */
const dated = (name) => `2026-12-27-${name}`;

test("work_start binds session work: a dated slug, specPath null, and the start row's provenance text", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-session-bind");
	const { work_start } = workTools();

	const out = await work_start.execute("t", {
		session: "smoke-run",
		objective: "prove the binding",
	});
	assert.equal(out.isError, undefined, out.content?.[0]?.text);
	assert.equal(
		out.details.slug,
		dated("smoke-run"),
		"the slug is today's date plus the short name",
	);
	assert.match(out.content[0].text, /^Started: /);
	assert.match(out.content[0].text, /\nObjective: prove the binding\n/);

	const state = readWorkState(dated("smoke-run"));
	assert.equal(
		state?.specPath,
		null,
		"a session binding carries an explicit null, not a spec path",
	);
	assert.equal(state?.issue, undefined, "and no issue snapshot");
	assert.equal(state?.status, "active");
	assert.equal(state?.sessionId, "ses-session-bind");
	const rows = readLedger(dated("smoke-run"), 5);
	assert.deepEqual(
		rows.map((row) => [row.event, row.text]),
		[["start", "session work started (directive is the approval)"]],
	);

	const before = listWorkStates().length;
	const blank = await work_start.execute("t", { session: "  " });
	assert.equal(blank.isError, true);
	assert.equal(blank.content[0].text, "REFUSED — session work needs a short name");
	assert.equal(listWorkStates().length, before, "the refusal wrote no state");
});

test("work_start refuses every mix of session with spec or issue: the exactly-one-of refusal names all three", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-session-forms");
	const calls = stubTracker([trackerIssue({ ref: 12 })]);
	const { work_start } = workTools();
	const before = listWorkStates().length;
	const head = "REFUSED — pass exactly one of spec, issue, or session work: ";
	const cases = [
		[{ spec: "whatever", session: "smoke-run" }, "got spec and session"],
		[{ issue: 12, session: "smoke-run" }, "got issue and session"],
		[{ spec: "whatever", issue: 12, session: "smoke-run" }, "got spec, issue, and session"],
	];
	for (const [params, tail] of cases) {
		const refused = await work_start.execute("t", params);
		assert.equal(refused.isError, true, JSON.stringify(params));
		assert.equal(refused.content[0].text, head + tail, JSON.stringify(params));
	}
	assert.deepEqual(calls.claimed, [], "no claim while the binding mode is ambiguous");
	assert.equal(listWorkStates().length, before, "no state while the binding mode is ambiguous");
	_setWorkTrackerFactory(null);
});

test("work_start resumes session work by short name: a fresh session id rebinds the dated slug", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	// the earlier run, bound on another day by another session, with a builder's row beside its start
	const slug = "2026-12-24-resume-run";
	plantState({
		slug,
		specPath: null,
		sessionId: "ses-session-earlier",
		createdAt: 1,
		startedAt: 1,
		lastActiveAt: 1,
	});
	appendLedgerEntry(slug, {
		ts: "1",
		sessionId: "ses-session-earlier",
		event: "start",
		text: "session work started (directive is the approval)",
	});
	appendLedgerEntry(slug, { ts: "2", sessionId: "builder", event: "note", text: "builder gotcha" });

	setCurrentSessionId("ses-session-fresh");
	const { work_start } = workTools();
	const out = await work_start.execute("t", { session: "resume-run" });
	assert.equal(out.isError, undefined, out.content?.[0]?.text);
	assert.equal(
		out.details.slug,
		slug,
		"today's date is 2026-12-27: the earlier dated slug resumes",
	);
	assert.match(out.content[0].text, /^Resumed: /);
	const state = readWorkState(slug);
	assert.equal(state?.sessionId, "ses-session-fresh");
	assert.equal(state?.specPath, null);
	assert.equal(state?.status, "active");
	assert.equal(state?.startedAt, 1, "elapsed time spans runs");
	assert.deepEqual(
		readLedger(slug, 5).map((row) => [row.event, row.text]),
		[
			["start", "session work started (directive is the approval)"],
			["note", "builder gotcha"],
			["start", "session work started (directive is the approval)"],
		],
	);
	assert.equal(readWorkState(dated("resume-run")), null, "no second, today-dated state");
});

test("a short name that matches two works, or one work that is not session work, refuses instead of guessing", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-session-collide");
	const { work_start } = workTools();

	plantState({ slug: "2026-12-02-fork-run", specPath: null, sessionId: "ses-a", lastActiveAt: 1 });
	plantState({ slug: "2026-12-20-fork-run", specPath: null, sessionId: "ses-b", lastActiveAt: 2 });
	const ambiguous = await work_start.execute("t", { session: "fork-run" });
	assert.equal(ambiguous.isError, true);
	assert.match(ambiguous.content[0].text, /^ambiguous work slug "fork-run" — candidates: /);
	assert.ok(ambiguous.content[0].text.includes("2026-12-02-fork-run"));
	assert.ok(ambiguous.content[0].text.includes("2026-12-20-fork-run"));

	// a spec binding and an issue binding answer to the same short name: the session path must not clobber either
	plantState({ slug: "spec-owned", specPath: "/nowhere.md", sessionId: "ses-c", lastActiveAt: 3 });
	plantState({
		slug: "2026-12-21-issue-owned",
		issue: {
			ref: 7,
			stem: "2026-12-21-issue-owned",
			task: "1",
			title: "One",
			body: "",
			frontier: [],
		},
		sessionId: "ses-d",
		lastActiveAt: 4,
	});
	const specOwned = await work_start.execute("t", { session: "spec-owned" });
	assert.equal(specOwned.isError, true);
	assert.match(
		specOwned.content[0].text,
		/^REFUSED — work "spec-owned" is a spec binding, not session work/,
	);
	assert.equal(readWorkState("spec-owned")?.specPath, "/nowhere.md");
	assert.deepEqual(readLedger("spec-owned", 5), []);
	const issueOwned = await work_start.execute("t", { session: "issue-owned" });
	assert.equal(issueOwned.isError, true);
	assert.match(
		issueOwned.content[0].text,
		/^REFUSED — work "2026-12-21-issue-owned" is a task-issue binding, not session work/,
	);
	assert.equal(readWorkState("2026-12-21-issue-owned")?.issue?.ref, 7);
	assert.deepEqual(readLedger("2026-12-21-issue-owned", 5), []);
});

test("the work block for session work carries slug, objective, status, ledger tail, and the todo pointer: no checkbox parse, no frontier", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-session-block");
	const handlers = new Map();
	const { work_start } = workTools({ on: (name, handler) => handlers.set(name, handler) });
	const out = await work_start.execute("t", { session: "block-run", objective: "prove the block" });
	assert.equal(out.isError, undefined, out.content?.[0]?.text);
	appendLedgerEntry(dated("block-run"), {
		ts: "1",
		sessionId: "builder",
		event: "note",
		text: "builder gotcha",
	});

	const event = { messages: [] };
	handlers.get("context")(event);
	assert.equal(event.messages.length, 1, "one injected block per turn");
	const block = event.messages[0].content[0].text;
	const at = block.indexOf("Active session work");
	assert.ok(at !== -1, block);
	assert.deepEqual(block.slice(at).split("\n").slice(0, 7), [
		"Active session work; the in-session directive is the contract and the ledger is the evidence, resume from them, never from memory",
		`Work: ${dated("block-run")} (session binding, active)`,
		"Objective: prove the block",
		"task structure: the session todo list — rebuild open items from this ledger's task rows on rebind",
		"Ledger tail:",
		"- [start] session work started (directive is the approval)",
		"- [note] builder gotcha",
	]);
	assert.ok(
		block.endsWith(
			"Record evidence with work_note; only work_complete (which refuses while the todo list holds an open item or the ledger lacks a verified OKAY row) ends execution.\n</torus-work>",
		),
		block,
	);
	assert.ok(!/^(Next|Frontier|Blocked):/m.test(block), "no frontier of its own");
	assert.ok(!block.includes("tasks checked"), "no checkbox parse");
	assert.ok(!block.includes("Plan MISSING"), "a missing spec is not this binding's alarm");

	// a spec binding keeps its own block through the same handler
	plantPlan("spec-block", validPlanBody());
	setCurrentSessionId("ses-spec-block");
	const specBound = await work_start.execute("t", { spec: "spec-block" });
	assert.equal(specBound.isError, undefined);
	const specEvent = { messages: [] };
	handlers.get("context")(specEvent);
	assert.match(specEvent.messages[0].content[0].text, /\nNext: L5 1\. A\n/);
});

test("the compaction fold renders session work as the per-turn block does: the todo pointer, a five-row ledger tail, no Plan MISSING", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-session-fold");
	const { work_start } = workTools();
	const out = await work_start.execute("t", { session: "fold-run", objective: "prove the fold" });
	assert.equal(out.isError, undefined, out.content?.[0]?.text);
	const slug = dated("fold-run");
	// six builder rows beside the start row: only the newest five fit the session tail
	for (let n = 1; n <= 6; n += 1) {
		appendLedgerEntry(slug, {
			ts: String(n),
			sessionId: "builder",
			event: "note",
			text: `builder note ${n}`,
		});
	}

	const block = workContextBlock("ses-session-fold");
	assert.ok(block.startsWith("<torus-work>\nActive session work;"), block);
	assert.ok(!block.includes("Plan MISSING"), "a session binding has no spec to miss");
	assert.ok(!block.includes("tasks checked"), "no checkbox parse");
	assert.ok(!/^(Next|Frontier|Blocked):/m.test(block), "no frontier of its own");
	const at = block.indexOf("Work: ");
	assert.ok(at !== -1, block);
	assert.deepEqual(block.slice(at).split("\n").slice(0, 9), [
		`Work: ${slug} (session binding, active)`,
		"Objective: prove the fold",
		"task structure: the session todo list — rebuild open items from this ledger's task rows on rebind",
		"Ledger tail:",
		"- [note] builder note 2",
		"- [note] builder note 3",
		"- [note] builder note 4",
		"- [note] builder note 5",
		"- [note] builder note 6",
	]);
	assert.equal(
		block,
		sessionWorkContextBlock("ses-session-fold"),
		"the fold block and the per-turn block are one text",
	);

	// no objective: the line is absent, and the two surfaces still agree
	setCurrentSessionId("ses-session-fold-bare");
	const bare = await work_start.execute("t", { session: "bare-run" });
	assert.equal(bare.isError, undefined, bare.content?.[0]?.text);
	const bareBlock = workContextBlock("ses-session-fold-bare");
	assert.ok(
		bareBlock.includes(`\nWork: ${dated("bare-run")} (session binding, active)\ntask structure:`),
		bareBlock,
	);
	assert.ok(!bareBlock.includes("Objective:"), bareBlock);
	assert.equal(bareBlock, sessionWorkContextBlock("ses-session-fold-bare"));
});

test("workTitleLine names session work by its slug", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-session-title");
	const { work_start } = workTools();
	const out = await work_start.execute("t", { session: "title-run" });
	assert.equal(out.isError, undefined, out.content?.[0]?.text);
	assert.equal(workTitleLine("ses-session-title"), `session work ${dated("title-run")}`);
});

test("the fold block for a spec or issue binding is unchanged: its own header, two ledger rows, no session lines", async () => {
	plantPlan("fold-spec", validPlanBody());
	setCurrentSessionId("ses-fold-spec");
	const specBound = await workTools().work_start.execute("t", { spec: "fold-spec" });
	assert.equal(specBound.isError, undefined, specBound.content?.[0]?.text);
	for (let n = 1; n <= 3; n += 1) {
		appendLedgerEntry("fold-spec", {
			ts: String(n),
			sessionId: "s",
			event: "note",
			text: `spec note ${n}`,
		});
	}
	assert.equal(
		clockless(workContextBlock("ses-fold-spec")),
		[
			"<torus-work>",
			"Active spec execution; the spec file is the contract, resume from it and the ledger, never from memory",
			"Spec: $TORUS_STATE_DIR/plans/fold-spec.md — 0/2 tasks checked (T)",
			"Next: L5 1. A",
			"Ledger tail:",
			"- [note] spec note 2",
			"- [note] spec note 3",
			"Record evidence with work_note; only work_complete (which refuses while any task is open) ends execution.",
			"</torus-work>",
		].join("\n"),
	);

	const plan = "2026-10-09-fold-issue";
	stubTracker([
		trackerIssue({ ref: 12, task: "1", title: "One", plan }),
		trackerIssue({ ref: 13, task: "2", title: "Two", blockers: [12], plan }),
		trackerIssue({ ref: 14, task: "3", title: "Three", plan }),
	]);
	setCurrentSessionId("ses-fold-issue");
	const issueBound = await workTools().work_start.execute("t", { issue: 12 });
	assert.equal(issueBound.isError, undefined, issueBound.content?.[0]?.text);
	for (let n = 1; n <= 3; n += 1) {
		appendLedgerEntry(plan, {
			ts: String(n),
			sessionId: "s",
			event: "note",
			text: `issue note ${n}`,
		});
	}
	assert.equal(
		workContextBlock("ses-fold-issue"),
		[
			"<torus-work>",
			"Active task-issue execution; the issue body is the contract, resume from it and the ledger, never from memory",
			"Task issue: #12 — One",
			"Next: 1. One",
			"Frontier: 2. Two (blocked)",
			"Frontier: 3. Three (open)",
			"Ledger tail:",
			"- [note] issue note 2",
			"- [note] issue note 3",
			"Record evidence with work_note; only work_complete (which refuses while any task is open) ends execution.",
			"</torus-work>",
		].join("\n"),
	);
	_setWorkTrackerFactory(null);
});

test("work_complete on session work refuses while the todo list holds open items and no OKAY verdict is journaled, naming both", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-session-complete");
	const { work_start, work_complete } = workTools();
	const out = await work_start.execute("t", { session: "complete-run" });
	assert.equal(out.isError, undefined, out.content?.[0]?.text);
	writeTodos("ses-session-complete", [
		{ content: "bind the session work", status: "completed" },
		{ content: "land the gate", status: "in_progress" },
		{ content: "run the lens review", status: "pending" },
	]);

	const refused = await work_complete.execute("t", { summary: "too early" });
	assert.equal(refused.isError, true);
	assert.equal(
		refused.content[0].text,
		[
			"REFUSED — the session todo list still has 2 open item(s):",
			"- land the gate",
			"- run the lens review",
			"the ledger holds no verified row with verdict OKAY attributed to this run (verifiedBy present, appended after the latest start row) — the lens-review final verification journals one",
		].join("\n"),
	);
	assert.equal(readWorkState(dated("complete-run"))?.status, "active");
	assert.equal(
		readLedger(dated("complete-run"), 1).at(-1)?.event,
		"start",
		"no complete row on refusal",
	);
});

test("work_complete closes session work once the todo list is closed and the OKAY verdict is journaled: a REJECT never counts", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-session-complete");
	const handlers = new Map();
	const { work_start, work_complete } = workTools({
		on: (name, handler) => handlers.set(name, handler),
	});
	await work_start.execute("t", { session: "complete-run" });
	const slug = dated("complete-run");
	writeTodos("ses-session-complete", [
		{ content: "bind the session work", status: "completed" },
		{ content: "land the gate", status: "completed" },
		{ content: "run the lens review", status: "completed" },
	]);
	appendLedgerEntry(slug, {
		ts: "1",
		sessionId: "ses-session-complete",
		event: "verified",
		text: "security round 1",
		verdict: "REJECT",
	});

	const rejected = await work_complete.execute("t", { summary: "not yet" });
	assert.equal(rejected.isError, true);
	assert.equal(
		rejected.content[0].text,
		"REFUSED — the ledger holds no verified row with verdict OKAY attributed to this run (verifiedBy present, appended after the latest start row) — the lens-review final verification journals one",
		"a REJECT row is not a passing verdict",
	);

	appendLedgerEntry(slug, {
		ts: "2",
		sessionId: "ses-session-complete",
		event: "verified",
		text: "lens review round 2",
		verdict: "OKAY",
		verifiedBy: "reviewer",
	});
	const done = await work_complete.execute("t", { summary: "gate landed" });
	assert.equal(done.isError, undefined, done.content?.[0]?.text);
	assert.equal(
		done.content[0].text,
		["WORK COMPLETE", `WORK: ${slug} (session work)`, "ELAPSED: 0s", "LEDGER ROWS: 4"].join("\n"),
		"both start rows, both verdict rows: the ledger spans the rebind",
	);
	assert.equal(done.details.complete, true);
	assert.equal(readWorkState(slug)?.status, "complete");
	assert.equal(readLedger(slug, 1).at(-1)?.event, "complete");
	const after = { messages: [] };
	handlers.get("context")(after);
	assert.equal(after.messages.length, 0, "completion stops the work block");
});

test("work_complete on session work with no todo state refuses while the ledger holds a task row no task-done row closes", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-session-bare");
	const { work_start, work_complete } = workTools();
	await work_start.execute("t", { session: "bare-run" });
	const slug = dated("bare-run");
	appendLedgerEntry(slug, {
		ts: "1",
		sessionId: "ses-session-bare",
		event: "note",
		task: "3. Add the session param",
		text: "waiting on the schema",
	});
	appendLedgerEntry(slug, {
		ts: "2",
		sessionId: "s",
		event: "verified",
		text: "round 1",
		verdict: "OKAY",
	});

	const refused = await work_complete.execute("t", { summary: "no list" });
	assert.equal(refused.isError, true);
	assert.equal(
		refused.content[0].text,
		"REFUSED — the session todo list is empty and the ledger holds 1 task row(s) no task-done row closes:\n- 3. Add the session param\nrebuild them as open items, or journal how each closed\nthe ledger holds no verified row with verdict OKAY attributed to this run (verifiedBy present, appended after the latest start row) — the lens-review final verification journals one",
	);

	// the id prefix of the task closes it: a task-done row names the same task
	appendLedgerEntry(slug, {
		ts: "3",
		sessionId: "ses-session-bare",
		event: "task-done",
		task: "3",
		text: "session param landed",
		verification: "npm test (exit 0)",
	});
	appendLedgerEntry(slug, {
		ts: "4",
		sessionId: "ses-session-bare",
		event: "verified",
		text: "lens pass",
		verdict: "OKAY",
		verifiedBy: "reviewer",
	});
	const done = await work_complete.execute("t", { summary: "journal stands in for the list" });
	assert.equal(done.isError, undefined, done.content?.[0]?.text);
	assert.match(done.content[0].text, /^WORK COMPLETE\n/);
	assert.equal(readWorkState(slug)?.status, "complete");
});

test("work_complete refuses an OKAY row without a verifiedBy attribution, and a resumed work's inherited verdict never counts", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-attrib");
	const { work_start, work_complete } = workTools();
	await work_start.execute("t", { session: "attrib-run" });
	const slug = dated("attrib-run");
	writeTodos("ses-attrib", [{ content: "the only task", status: "completed" }]);
	appendLedgerEntry(slug, {
		ts: "2",
		sessionId: "ses-attrib",
		event: "verified",
		text: "unattributed pass",
		verdict: "OKAY",
	});
	const unattributed = await work_complete.execute("t", { summary: "not mine" });
	assert.equal(unattributed.isError, true);
	assert.match(unattributed.content[0].text, /attributed to this run/);

	appendLedgerEntry(slug, {
		ts: "3",
		sessionId: "ses-attrib",
		event: "verified",
		text: "attributed pass",
		verdict: "OKAY",
		verifiedBy: "reviewer",
	});
	const done = await work_complete.execute("t", { summary: "mine now" });
	assert.equal(done.isError, undefined, done.content?.[0]?.text);
});

test("work_start refuses to reopen completed session work, and a resumed work's inherited verdict never satisfies the new run's gate", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	const { work_start, work_complete } = workTools();
	const finished = dated("prior-run");
	plantState({ slug: finished, specPath: null, status: "complete", sessionId: "ses-old" });
	appendLedgerEntry(finished, {
		ts: "1",
		sessionId: "ses-old",
		event: "start",
		text: "session work started (directive is the approval)",
	});
	appendLedgerEntry(finished, {
		ts: "2",
		sessionId: "ses-old",
		event: "verified",
		text: "inherited lens pass",
		verdict: "OKAY",
		verifiedBy: "reviewer",
	});

	const refused = await work_start.execute("t", { session: "prior-run" });
	assert.equal(refused.isError, true);
	assert.match(refused.content[0].text, /is complete/);
	assert.equal(
		readWorkState(finished)?.status,
		"complete",
		"a refused rebind leaves the state closed",
	);

	// an active prior work resumes, but its pre-rebind OKAY row predates the new start row
	const resumedSlug = dated("resumed-run");
	plantState({ slug: resumedSlug, specPath: null, status: "active", sessionId: "ses-old" });
	appendLedgerEntry(resumedSlug, {
		ts: "1",
		sessionId: "ses-old",
		event: "start",
		text: "session work started (directive is the approval)",
	});
	appendLedgerEntry(resumedSlug, {
		ts: "2",
		sessionId: "ses-old",
		event: "verified",
		text: "inherited lens pass",
		verdict: "OKAY",
		verifiedBy: "reviewer",
	});
	setCurrentSessionId("ses-new");
	const resumed = await work_start.execute("t", { session: "resumed-run" });
	assert.equal(resumed.isError, undefined, resumed.content?.[0]?.text);
	const blocked = await work_complete.execute("t", { summary: "too early" });
	assert.equal(blocked.isError, true);
	assert.match(blocked.content[0].text, /attributed to this run/);
});

test("work_complete's task-row accounting runs with a non-empty todo list: done means the task-done closure AND a completed or dropped todo item", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-taskrows");
	const { work_start, work_complete } = workTools();
	await work_start.execute("t", { session: "taskrows-run" });
	const slug = dated("taskrows-run");
	writeTodos("ses-taskrows", [
		{ content: "bind the session work", status: "completed" },
		{ content: "land the gate", status: "completed" },
	]);
	appendLedgerEntry(slug, {
		ts: "2",
		sessionId: "ses-taskrows",
		event: "blocked",
		task: "3. stray task",
		text: "blocked mid-run",
	});
	appendLedgerEntry(slug, {
		ts: "3",
		sessionId: "ses-taskrows",
		event: "verified",
		text: "lens pass",
		verdict: "OKAY",
		verifiedBy: "reviewer",
	});

	// the todo list is all completed and matches neither the stray row's task-done (absent) nor its content
	const skipped = await work_complete.execute("t", { summary: "not yet" });
	assert.equal(skipped.isError, true);
	assert.match(skipped.content[0].text, /3\. stray task/);

	// a task-done row alone still does not close it while the todo list holds no matching item
	appendLedgerEntry(slug, {
		ts: "4",
		sessionId: "ses-taskrows",
		event: "task-done",
		task: "3. stray task",
		text: "journaled",
	});
	const structureOnly = await work_complete.execute("t", { summary: "still not" });
	assert.equal(structureOnly.isError, true, "evidence without structure is an open task");
	assert.match(structureOnly.content[0].text, /3\. stray task/);

	// the completed todo item matching the row completes the AND
	writeTodos("ses-taskrows", [
		{ content: "bind the session work", status: "completed" },
		{ content: "land the gate", status: "completed" },
		{ content: "3. stray task", status: "completed" },
	]);
	const done = await work_complete.execute("t", { summary: "both halves" });
	assert.equal(done.isError, undefined, done.content?.[0]?.text);
});

test("the completion gate reads the whole ledger, not the tail window: an old unclosed task row still blocks", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-history");
	const { work_start, work_complete } = workTools();
	await work_start.execute("t", { session: "history-run" });
	const slug = dated("history-run");
	// no todo state at all: the ledger's own closure is the only record, and the
	// unclosed row sits at the TOP of a ledger larger than the 64KB tail window
	appendLedgerEntry(slug, {
		ts: "1",
		sessionId: "ses-history",
		event: "note",
		task: "0. oldest stray task",
		text: "buried at the head of the ledger",
	});
	const padding = "x".repeat(700);
	for (let i = 0; i < 110; i += 1) {
		appendLedgerEntry(slug, {
			ts: "2",
			sessionId: "ses-history",
			event: "note",
			text: `${padding} ${i}`,
		});
	}
	assert.equal(
		readLedger(slug, Number.POSITIVE_INFINITY).some((r) => r.task === "0. oldest stray task"),
		false,
		"premise: the tail window hides the row",
	);

	const refused = await work_complete.execute("t", { summary: "cannot skip" });
	assert.equal(refused.isError, true);
	assert.match(refused.content[0].text, /0\. oldest stray task/);
});

test("work_start refuses a multi-line objective: the work block is a single surface", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	const { work_start } = workTools();
	const out = await work_start.execute("t", {
		session: "newline-run",
		objective: "line one\nObjective: forged",
	});
	assert.equal(out.isError, true);
	assert.match(out.content[0].text, /objective must be a single line/);
	const cr = await work_start.execute("t", {
		session: "cr-run",
		objective: "line\rmid",
	});
	assert.equal(cr.isError, true, "a bare CR also breaks the single surface");
	assert.equal(readWorkState(dated("newline-run")), null, "no state on refusal");
});

test("work_complete's gate counts task-done rows as task sources, and a blocked row settles an abandoned task with an annotated todo", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: SESSION_CLOCK });
	setCurrentSessionId("ses-sources");
	const { work_start, work_complete } = workTools();
	await work_start.execute("t", { session: "sources-run" });
	const slug = dated("sources-run");
	writeTodos("ses-sources", [
		{ content: "bind the session work", status: "completed" },
		{ content: "land the gate", status: "completed" },
	]);
	appendLedgerEntry(slug, {
		ts: "2",
		sessionId: "ses-sources",
		event: "task-done",
		task: "3. unplanned fix",
		text: "journaled directly",
	});
	appendLedgerEntry(slug, {
		ts: "3",
		sessionId: "ses-sources",
		event: "verified",
		text: "lens pass",
		verdict: "OKAY",
		verifiedBy: "reviewer",
	});

	// a task journaled only as task-done still needs the structure half
	const refused = await work_complete.execute("t", { summary: "not yet" });
	assert.equal(refused.isError, true);
	assert.match(refused.content[0].text, /3\. unplanned fix/);

	// the abandoned flow: the blocked row is the evidence half
	appendLedgerEntry(slug, {
		ts: "4",
		sessionId: "ses-sources",
		event: "blocked",
		task: "4. abandoned task",
		text: "blocked: out of scope",
	});
	const abandoned = await work_complete.execute("t", { summary: "still open" });
	assert.equal(abandoned.isError, true);
	assert.match(abandoned.content[0].text, /4\. abandoned task/);
	writeTodos("ses-sources", [
		{ content: "bind the session work", status: "completed" },
		{ content: "land the gate", status: "completed" },
		{ content: "3. unplanned fix", status: "completed" },
		{
			content: "4. abandoned task — closed as abandoned (blocked: out of scope)",
			status: "completed",
		},
	]);
	const done = await work_complete.execute("t", { summary: "structure records the abandonment" });
	assert.equal(done.isError, undefined, done.content?.[0]?.text);
});

test("work_start's description carries the three-binding contract verbatim, and work_complete's names the session gate", () => {
	const { work_start, work_complete } = workTools();
	assert.equal(
		work_start.description,
		'Bind a torus spec file (spec), a tracker task issue (issue), or this session\'s own work (session) as active work — exactly one of the three. Spec binding: approval gate refuses unless the spec carries a column-zero "Approval: <user/date>" line (or the recorded escape "Approval: skipped (--yes)"); assumeApproved binds without one and is journaled. Issue binding: claims the open task issue through the tracker backend (refuses when the tracker is off, the number is unknown, or the issue is closed) and snapshots its body and the plan\'s other open task issues as the frontier — the claim is the approval. Session binding: opens a dated work ledger for this session\'s own authorized multi-batch program — the in-session directive is the approval, the session todo list is the task structure, and the ledger is the evidence. All bindings inject a work block into every turn until work_complete. Rebinding an existing work resumes it (elapsed time spans runs). Parent sessions only — delegated children never rebind work.',
	);
	for (const name of ["spec", "issue", "session", "objective", "assumeApproved"]) {
		const schema = work_start.parameters.properties[name];
		assert.ok(schema, `${name} is a documented parameter`);
		assert.match(schema.description, /\S/);
	}
	assert.match(
		work_complete.description,
		/A session binding is gated on the record it keeps: refuses while the session todo list holds an open item/,
	);
});
