import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Sandbox first (the tests/auto.test.mjs convention): extensions/work/index.ts
// imports extensions/fsutil.ts, which derives TORUS_STATE_DIR and
// TORUS_SCRATCH_DIR from TORUS_HOME at module load, so ambient exports from the
// running session must be gone before any import reaches it. Static imports
// hoist, hence the dynamic ones below.
const HOME = mkdtempSync(path.join(tmpdir(), "plan-grammar-test-"));
delete process.env["TORUS_STATE_DIR"];
delete process.env["TORUS_SCRATCH_DIR"];
process.env["TORUS_HOME"] = HOME;

const { parsePlan, lintPlan, taskBlockers } = await import("../extensions/plangrammar.ts");
const { parsePlanTasks } = await import("../extensions/work-state.ts");

after(() => rmSync(HOME, { recursive: true, force: true }));

// The shared fixture every tracker test reads. Line numbers are pinned twice
// on purpose: computed from the file (so the assertions name what they mean)
// and hardcoded (so a fixture edit that moves rows fails loudly here first).
const FIXTURE = readFileSync(path.join(import.meta.dirname, "fixtures", "tracker-plan.md"), "utf8");
const FIXTURE_LINES = FIXTURE.split("\n");

function lineOf(text) {
	const index = FIXTURE_LINES.indexOf(text);
	assert.notEqual(index, -1, `fixture lost the line ${JSON.stringify(text)}`);
	return index + 1;
}

const WAVE_TASK_KEYS = ["Files", "Change", "References", "Acceptance", "QA", "Executor", "Closes"];
/** Task 3 writes every detail line but Change and Acceptance as a nested bullet, so its keys carry the marker. */
const BULLETED_TASK_KEYS = [
	"Change",
	"Acceptance",
	"- Files",
	"- References",
	"- QA",
	"- Executor",
	"- Closes",
];
const PROSE = "Reads the fixture, never a live plan.";

test("the fixture parses into its title, sections, two waves, a final wave, and per-task detail", () => {
	const plan = parsePlan(FIXTURE);

	assert.equal(plan.title, "Tracker fixture");
	assert.deepEqual(
		[...plan.sections.keys()],
		["Destination", "Affected user & ideal state", "Constraints", "Stopping condition", "Waves"],
	);
	assert.match(plan.sections.get("Destination") ?? "", /\S/);
	assert.match(
		plan.sections.get("Affected user & ideal state") ?? "",
		/^\| User \| Today \| After \|\n\| --- \| --- \| --- \|\n\| /,
	);
	assert.match(plan.sections.get("Constraints") ?? "", /(^|\n)- /);
	assert.match(plan.sections.get("Stopping condition") ?? "", /eight tasks/);
	const waves = plan.sections.get("Waves") ?? "";
	assert.match(waves, /^[^\n]+\n\n### Wave 1 — /);
	assert.match(waves, /\n### Wave 2 — /);

	assert.deepEqual(
		plan.waves.map((w) => w.id),
		[1, 2],
	);
	assert.deepEqual(
		plan.waves[0].tasks.map((t) => t.id),
		["1", "2", "3"],
	);

	assert.equal(plan.tasks.length, 8);
	assert.equal(plan.finalTasks.length, 3);
	assert.deepEqual(
		plan.tasks.map((t) => t.id),
		["1", "2", "3", "4", "5", "F1", "F2", "F3"],
	);
	assert.deepEqual(
		plan.tasks.map((t) => t.line),
		plan.tasks.map((t) => t.line).sort((a, b) => a - b),
		"flat tasks are in file order",
	);

	const finalWaveLine = lineOf("### Final verification wave");
	assert.equal(finalWaveLine, 82);
	assert.equal(plan.finalWaveLine, finalWaveLine);
	assert.deepEqual(plan.finalTasks, plan.tasks.slice(5));
	for (const task of plan.finalTasks) {
		assert.equal(task.wave, null);
		assert.deepEqual(task.detail, {});
	}

	const [wave1, wave2] = plan.waves;
	assert.equal(wave1.id, 1);
	assert.equal(wave2?.id, 2);
	const task4 = wave2?.tasks[0];
	const task4Line = lineOf("- [x] 4. Sync checkbox state");
	assert.equal(task4Line, 62);
	assert.equal(task4?.id, "4");
	assert.equal(task4?.line, task4Line);
	assert.equal(task4?.wave, 2);
	assert.equal(task4?.state, "done");

	// The gap reason is the lowercase `blocked by:` key torus-execute writes.
	const task5 = wave2?.tasks[1];
	assert.equal(task5?.id, "5");
	assert.equal(task5?.line, lineOf("- [~] 5. Surface gap reasons"));
	assert.equal(task5?.state, "gap");
	assert.equal(task5?.detail["blocked by"], "fixture gap");

	const [task1, task2, task3] = plan.tasks;
	assert.equal(task1?.id, "1");
	assert.equal(task1?.title, "Write the shared fixture");
	assert.doesNotMatch(task1?.title ?? "", /^\d+\./);
	assert.equal(task1?.wave, 1);
	assert.equal(task1?.state, "open");
	assert.ok(
		task1?.detail["Acceptance"]?.startsWith("node skills/torus-plan/bin/plan-lint.mjs"),
		`Acceptance carries the check, not the key: ${task1?.detail["Acceptance"]}`,
	);
	assert.deepEqual(Object.keys(task1?.detail ?? {}), WAVE_TASK_KEYS);
	assert.equal(task1?.detail["Files"], "tests/fixtures/tracker-plan.md");
	assert.equal(task1?.detail["Executor"], "builder");
	assert.ok(
		task1?.detail["Change"]?.endsWith("extensions/plangrammar.ts:103-149."),
		`task 1 Change: ${task1?.detail["Change"]}`,
	);
	assert.deepEqual(Object.keys(task2?.detail ?? {}), WAVE_TASK_KEYS);
	assert.deepEqual(Object.keys(task3?.detail ?? {}), BULLETED_TASK_KEYS);
	assert.deepEqual(Object.keys(task4?.detail ?? {}), WAVE_TASK_KEYS);
	assert.deepEqual(Object.keys(task5?.detail ?? {}), ["blocked by", ...WAVE_TASK_KEYS]);

	// The prose line under each task is detail-block content but never a key.
	for (const task of plan.tasks) {
		assert.ok(
			!Object.values(task.detail).includes(PROSE),
			`line ${task.line}: prose became a value`,
		);
		assert.ok(!Object.keys(task.detail).includes(PROSE), `line ${task.line}: prose became a key`);
	}

	// path:line tokens and ports survive the parser untouched (redaction is a
	// ticket-body concern, not the parser's).
	assert.ok(
		task2?.detail["Change"]?.includes("extensions/work/index.ts:28"),
		`task 2 Change: ${task2?.detail["Change"]}`,
	);
	assert.ok(
		task3?.detail["- QA"]?.includes("localhost:3000"),
		`task 3 QA: ${task3?.detail["- QA"]}`,
	);

	assert.deepEqual(lintPlan(FIXTURE), []);
});

test("a plan without a final verification wave parses with no final tasks and lints at line 0", () => {
	const md = FIXTURE.replace("### Final verification wave", "### Wrap-up");
	const plan = parsePlan(md);

	assert.equal(plan.finalWaveLine, null);
	assert.deepEqual(plan.finalTasks, []);
	assert.deepEqual(
		plan.waves.map((w) => w.tasks.length),
		[3, 2],
	);
	assert.deepEqual(
		plan.tasks.map((t) => t.id),
		["1", "2", "3", "4", "5", "F1", "F2", "F3"],
		"the F rows still parse, now outside every wave",
	);
	assert.ok(plan.tasks.slice(5).every((t) => t.wave === null));

	assert.deepEqual(lintPlan(md), [{ line: 0, message: "no final verification wave section" }]);
});

test("CRLF, CR, and BOM twins of the fixture parse to the same line numbers as the LF original", () => {
	const expected = parsePlan(FIXTURE);
	const task4Line = lineOf("- [x] 4. Sync checkbox state");

	for (const [name, md] of [
		["CRLF", FIXTURE.replace(/\n/g, "\r\n")],
		["CR", FIXTURE.replace(/\n/g, "\r")],
		["BOM", `\uFEFF${FIXTURE}`],
		["BOM + CRLF", `\uFEFF${FIXTURE.replace(/\n/g, "\r\n")}`],
	]) {
		const plan = parsePlan(md);
		assert.deepEqual(plan, expected, `${name} twin parses differently`);
		assert.equal(plan.tasks[3]?.line, task4Line, `${name} twin: task 4 line`);
		assert.equal(
			plan.finalWaveLine,
			lineOf("### Final verification wave"),
			`${name} twin: final wave`,
		);
		assert.deepEqual(lintPlan(md), [], `${name} twin lints dirty`);
	}
});

test("an indented checkbox row is never a task and never throws", () => {
	const plan = parsePlan("# plan\n\n  - [ ] 1. nested detail is not a task\n");
	assert.deepEqual(plan.tasks, []);
	assert.deepEqual(plan.waves, []);
	assert.equal(plan.finalWaveLine, null);
	assert.ok(
		lintPlan("# plan\n\n  - [ ] 1. nested detail is not a task\n").some(
			(v) => v.line === 0 && v.message === "no column-zero task row",
		),
	);

	const between = parsePlan(
		"# plan\n\n- [ ] 1. One\n  - [ ] nested detail is not a task\n- [ ] 2. Two\n",
	);
	assert.deepEqual(
		between.tasks.map((t) => [t.id, t.line, t.title]),
		[
			["1", 3, "One"],
			["2", 5, "Two"],
		],
	);
	assert.deepEqual(between.tasks[0]?.detail, {});
});

test("deeper-indented lines under a key continue its value with their list or fence shape, and prose at the key's indent ends the continuation", () => {
	const plan = parsePlan(
		[
			"### Wave 1 — w",
			"",
			"- [ ] 1. One",
			"  Change: export the constants. Cases:",
			"    - (a) exits 0 gives ok",
			"      - nested reason",
			"  Acceptance: none",
			"  QA: run:",
			"    ```sh",
			"    status: null is content",
			"    ```",
			"",
			"    and expect the row.",
			"  prose at the key's indent is skipped",
			"    and so is anything after it",
			"  Tests:",
			"    - a bare key keeps its list without a leading blank",
			"  - Closes: GAP-1",
			"",
		].join("\n"),
	);
	assert.deepEqual(plan.waves[0].tasks[0].detail, {
		Change: "export the constants. Cases:\n- (a) exits 0 gives ok\n  - nested reason",
		Acceptance: "none",
		QA: "run:\n```sh\nstatus: null is content\n```\n\nand expect the row.",
		Tests: "- a bare key keeps its list without a leading blank",
		"- Closes": "GAP-1",
	});
});

test("rows outside every wave heading land only in the flat task list", () => {
	const plan = parsePlan("- [ ] 1. loose\n\n### Wave 1 — w\n\n- [ ] 2. in wave\n");
	assert.deepEqual(
		plan.tasks.map((t) => [t.id, t.line, t.wave]),
		[
			["1", 1, null],
			["2", 5, 1],
		],
	);
	assert.deepEqual(
		plan.waves.map((w) => w.tasks.map((t) => t.id)),
		[["2"]],
	);
	assert.deepEqual(plan.finalTasks, []);
	assert.equal(plan.title, "");
});

test("a row without an id prefix keeps its whole text as the title", () => {
	const plan = parsePlan("- [ ] Approval: fake\n");
	assert.deepEqual(plan.tasks, [
		{ id: "", line: 1, wave: null, title: "Approval: fake", state: "open", detail: {} },
	]);
	assert.deepEqual(parsePlanTasks("- [ ] Approval: fake\n"), {
		tasks: [
			{
				line: 1,
				id: "",
				checked: false,
				blocked: false,
				wave: null,
				blockers: [],
				title: "Approval: fake",
			},
		],
		done: 0,
	});
});

test("parsePlanTasks keeps its shape over the parser: titles as row text, done counts checked and blocked", () => {
	const { tasks, done } = parsePlanTasks(FIXTURE);
	assert.equal(tasks.length, 8);
	assert.equal(done, 2);
	assert.deepEqual(
		tasks.map((t) => [t.line, t.checked, t.blocked, t.title]),
		[
			[32, false, false, "1. Write the shared fixture"],
			[41, false, false, "2. Parse the plan once"],
			[50, false, false, "3. Render the tracker"],
			[62, true, false, "4. Sync checkbox state"],
			[71, false, true, "5. Surface gap reasons"],
			[84, false, false, "F1. Plan-compliance review"],
			[85, false, false, "F2. Stopping-condition QA"],
			[86, false, false, "F3. Ideal-state fidelity"],
		],
	);
	assert.deepEqual(
		tasks.map((t) => [t.id, t.wave, t.blockers]),
		[
			["1", 1, []],
			["2", 1, []],
			["3", 1, []],
			["4", 2, []],
			["5", 2, []],
			["F1", null, []],
			["F2", null, []],
			["F3", null, []],
		],
	);
});

test("lint line numbers are exact: a task without Acceptance at its row, a final wave without an F row at its heading", () => {
	const noAcceptance = FIXTURE.replace("  Acceptance: npm run typecheck exits 0\n", "");
	const rowLine = noAcceptance.split("\n").indexOf("- [ ] 2. Parse the plan once") + 1;
	assert.equal(rowLine, 41);
	assert.deepEqual(lintPlan(noAcceptance), [
		{ line: rowLine, message: "task row has no Acceptance: detail line" },
	]);

	const noFTasks = FIXTURE_LINES.filter((line) => !/^- \[ \] F\d\. /.test(line)).join("\n");
	const headingLine = noFTasks.split("\n").indexOf("### Final verification wave") + 1;
	assert.equal(headingLine, 82);
	assert.deepEqual(lintPlan(noFTasks), [
		{ line: headingLine, message: "final verification wave has no F-task row" },
	]);

	// Missing everything: line-0 violations only, in this order.
	assert.deepEqual(lintPlan("# nothing\n"), [
		{ line: 0, message: "no wave heading" },
		{ line: 0, message: "no column-zero task row" },
		{ line: 0, message: "no final verification wave section" },
		{ line: 0, message: "no Stopping condition section" },
	]);
	assert.ok(lintPlan("").every((v) => v.line === 0));
});

test("taskBlockers returns the ids a Blocked by line names in written order, and nothing for a row without the line", () => {
	const md = [
		"### Wave 1 — w",
		"",
		"- [ ] 1. One",
		"  Acceptance: none",
		"- [ ] 2. Two",
		"  Blocked by: 1",
		"  Acceptance: none",
		"- [ ] 3. Three",
		"  Blocked by: 2, 1",
		"  Acceptance: none",
		"- [~] 4. Four",
		"  blocked by: the lowercase key is the gap reason, not a task edge",
		"  Acceptance: none",
		"",
	].join("\n");
	const plan = parsePlan(md);
	assert.deepEqual(
		plan.tasks.map((t) => t.id),
		["1", "2", "3", "4"],
	);
	assert.deepEqual(taskBlockers(plan.tasks[0]), []);
	assert.deepEqual(taskBlockers(plan.tasks[1]), ["1"]);
	assert.deepEqual(taskBlockers(plan.tasks[2]), ["2", "1"]);
	// The gap row's lowercase `blocked by` is another key: never read as a task edge.
	assert.deepEqual(taskBlockers(plan.tasks[3]), []);
	assert.equal(
		plan.tasks[3].detail["blocked by"],
		"the lowercase key is the gap reason, not a task edge",
	);
	assert.deepEqual(
		parsePlanTasks(md).tasks.map((t) => t.blockers),
		[[], ["1"], ["2", "1"], []],
		"parsePlanTasks carries the same ids on each task",
	);
});

test("Blocked by ids parse the same with or without the space after the comma, and empty items drop", () => {
	const third = (value) =>
		parsePlan(
			[
				"- [ ] 1. One",
				"  Acceptance: none",
				"- [ ] 2. Two",
				"  Acceptance: none",
				"- [ ] 3. Three",
				`  Blocked by: ${value}`,
				"  Acceptance: none",
				"",
			].join("\n"),
		).tasks[2];
	assert.deepEqual(taskBlockers(third("1, 2")), ["1", "2"]);
	assert.deepEqual(taskBlockers(third("1,2")), ["1", "2"]);
	assert.deepEqual(taskBlockers(third("1, , 2,")), ["1", "2"]);
});
