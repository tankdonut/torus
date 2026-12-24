import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Contract tests for skills/torus-initiative/bin/initiative-lint.mjs. The linter runs
// as a child process against fixtures derived from one canonical roadmap: each
// corrupt case mutates exactly one part of the grammar and asserts the output
// names that rule. Some violations cascade on purpose (a malformed item row is
// flagged and never registered, so references to it report "unknown item"), so
// assertions match substrings of the output, never the whole output.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const linter = path.join(root, "skills", "torus-initiative", "bin", "initiative-lint.mjs");
const dir = mkdtempSync(path.join(tmpdir(), "initiative-lint-"));

after(() => {
	rmSync(dir, { recursive: true, force: true });
});

const runLint = (args) => spawnSync(process.execPath, [linter, ...args], { encoding: "utf8" });

// Exercises all five item statuses, all five detail keys, a Depends chain
// (R1 → R2 → R3), two decision-log rows, and lanes that place every
// planned/in-flight item exactly once.
const ITEMS = `
- R1. Adopt the roadmap grammar — planned
  Note: blocked on the grammar linter landing
  Depends: R2

- R2. Ship the grammar linter — in-flight
  Plan: port the checker and cover it with contract tests
  Depends: R3
  Decision: D1

- R3. Draft the initiative grammar — done
  Evidence: skills/torus-initiative/SKILL.md merged

- R4. Diagram every extension — deferred
  Note: needs the archify skill first

- R5. Rewrite the docs site from scratch — dropped
  Decision: D2
`;

const ROADMAP = `# Initiative — canonical fixture
Created: 2026-10-30
Status: active

## Items
${ITEMS}
## Now / Next / Later

- Now: R2
- Next: R1
- Later: none

## Decision log

- D1 (2026-10-30): the roadmap grammar is normative, the linter enforces it
- D2 (2026-10-27): keep the Astro site, drop the from-scratch rewrite
`;

// Writes a variant of the canonical roadmap into the tmp dir (each [from, to]
// pair applied in order; every anchor must be present so a stale template
// fails loudly instead of silently testing the unmutated roadmap) and asserts
// the linter exits 1 naming every expected message.
function expectViolation(name, replacements, expected) {
	let content = ROADMAP;
	for (const [from, to] of replacements) {
		assert.ok(
			content.includes(from),
			`${name}: corrupt anchor "${from}" is missing from the canonical roadmap template`,
		);
		content = content.replace(from, to);
	}
	const file = path.join(dir, `${name}.md`);
	writeFileSync(file, content, "utf8");
	const run = runLint([file]);
	assert.equal(
		run.status,
		1,
		`${name}: linter must exit 1, got ${run.status}\nstdout:\n${run.stdout}`,
	);
	for (const message of expected) {
		assert.ok(
			run.stdout.includes(message),
			`${name}: expected a violation naming "${message}", got:\n${run.stdout}`,
		);
	}
}

test("canonical roadmap passes: exit 0 with an ok line", () => {
	const file = path.join(dir, "canonical.md");
	writeFileSync(file, ROADMAP, "utf8");
	const run = runLint([file]);
	assert.equal(run.status, 0, `expected exit 0, got ${run.status}\nstdout:\n${run.stdout}`);
	assert.equal(run.stdout.trim(), `ok ${file}`, "a clean file must print exactly one ok line");
});

test("the shipped example initiative lints clean", () => {
	const file = path.join(root, "skills", "torus-initiative", "assets", "INITIATIVE.example.md");
	const run = runLint([file]);
	assert.equal(
		run.status,
		0,
		`expected exit 0 for the shipped example (${file}), got ${run.status}\nstdout:\n${run.stdout}`,
	);
	assert.equal(
		run.stdout.trim(),
		`ok ${file}`,
		"the shipped example roadmap must print exactly one ok line naming it",
	);
});

test("a bad Kind value, a decision item without a Type or with a Plan, and an item row under Not yet specified are each named", () => {
	expectViolation(
		"decision-item-rules",
		[
			[
				"  Plan: port the checker and cover it with contract tests\n",
				"  Plan: port the checker and cover it with contract tests\n  Kind: decision\n  Kind: research\n",
			],
			[
				"## Now / Next / Later\n",
				"## Not yet specified\n\n- R9. A question — planned\n\n## Now / Next / Later\n",
			],
		],
		[
			'Kind must be "decision", got "research"',
			"decision item R2 missing a Type naming research|prototype|grilling|task",
			"decision item R2 carries a Plan detail; a decision item is resolved by its type, never planned",
			"Not yet specified holds no item rows: R9 looks like an item; move it to Items or write it as prose",
		],
	);
});

test("item row with a status outside the grammar is rejected", () => {
	// R2 never registers, so its Depends referrer and its Now entry also report
	// "unknown item" — the cascade is intended, the assertion targets the root.
	expectViolation(
		"invalid-status",
		[["— in-flight", "— wip"]],
		['item R2 has invalid status "wip" (expected planned|in-flight|done|deferred|dropped)'],
	);
});

test("duplicate item id is rejected", () => {
	expectViolation(
		"duplicate-item-id",
		[["- R4. Diagram every extension", "- R1. Diagram every extension"]],
		["duplicate item id R1"],
	);
});

test("in-flight item without a Plan detail is rejected", () => {
	expectViolation(
		"inflight-missing-plan",
		[["  Plan: port the checker and cover it with contract tests\n", ""]],
		["in-flight item R2 missing Plan detail"],
	);
});

test("done item without an Evidence detail is rejected", () => {
	expectViolation(
		"done-missing-evidence",
		[["  Evidence: skills/torus-initiative/SKILL.md merged\n", ""]],
		["done item R3 missing Evidence detail"],
	);
});

test("deferred item without a Note detail is rejected", () => {
	expectViolation(
		"deferred-missing-note",
		[["  Note: needs the archify skill first\n", ""]],
		["deferred item R4 missing Note detail"],
	);
});

test("dropped item without a Decision detail is rejected", () => {
	expectViolation(
		"dropped-missing-decision",
		[["  Decision: D2\n", ""]],
		["dropped item R5 missing Decision detail"],
	);
});

test("Depends reference to a missing item is rejected", () => {
	expectViolation(
		"dangling-depends-ref",
		[["  Depends: R2\n", "  Depends: R99\n"]],
		["Depends references unknown item R99"],
	);
});

test("Depends line with only spaces is rejected", () => {
	expectViolation(
		"depends-only-spaces",
		[["  Depends: R2", "  Depends:    "]],
		["Depends must list at least one item reference"],
	);
});

test("Decision reference to a missing log row is rejected", () => {
	expectViolation(
		"dangling-decision-ref",
		[["  Decision: D1\n", "  Decision: D9\n"]],
		["Decision references unknown decision D9"],
	);
});

test("Now list holding a done item is rejected", () => {
	expectViolation(
		"lane-holds-done-item",
		[["- Now: R2", "- Now: R3"]],
		["Now list references done item R3"],
	);
});

test("planned item absent from all three lanes is rejected", () => {
	expectViolation(
		"item-absent-from-lanes",
		[["- Next: R1", "- Next: none"]],
		["item R1 planned but absent from Now/Next/Later"],
	);
});

test("item listed in two lanes is rejected", () => {
	expectViolation(
		"item-in-two-lanes",
		[["- Later: none", "- Later: R1"]],
		["item R1 is already listed under Next; listed again under Later"],
	);
});

test("a second row for the same lane is rejected", () => {
	expectViolation(
		"duplicate-lane-row",
		[["- Later: none", "- Later: none\n- Later: R1"]],
		['duplicate "Later:" row in Now / Next / Later'],
	);
});

test("lane section missing its Next row is rejected", () => {
	// R1 leaves the lanes, so it is also reported absent — the cascade is
	// intended, the assertion targets the missing row.
	expectViolation(
		"missing-next-row",
		[["- Next: R1\n", ""]],
		['Now / Next / Later must have a "Next:" row'],
	);
});

test("lane row referencing a missing item is rejected", () => {
	// R2 leaves the lanes, so it is also reported absent — the cascade is
	// intended, the assertion targets the unknown reference.
	expectViolation(
		"unknown-item-in-lane",
		[["- Now: R2", "- Now: R9"]],
		["Now list references unknown item R9"],
	);
});

test("space-separated references in a lane row are rejected", () => {
	expectViolation(
		"lane-space-separated-refs",
		[["- Now: R2", "- Now: R1 R2"]],
		['Now list has invalid item reference "R1 R2"'],
	);
});

test("missing Now / Next / Later section is rejected", () => {
	expectViolation(
		"missing-lane-section",
		[["## Now / Next / Later\n", ""]],
		['missing "## Now / Next / Later" section'],
	);
});

test("a second Now / Next / Later section is rejected", () => {
	// The extra section's lanes contradict the first (R3 is done); only the
	// first section is linted, the duplicate itself is the violation.
	expectViolation(
		"duplicate-lane-section",
		[["## Decision log", "## Now / Next / Later\n\n- Now: R3\n\n## Decision log"]],
		['duplicate "## Now / Next / Later" section'],
	);
});

test("missing Items section is rejected", () => {
	// The item rows move nowhere: they fall into the header block, so the
	// lane rows below report unknown items in the cascade.
	expectViolation("missing-items-section", [["## Items\n", ""]], ['missing "## Items" section']);
});

test("header without a Created line is rejected", () => {
	expectViolation(
		"missing-created",
		[["Created: 2026-10-30\n", ""]],
		['header block must contain a "Created: <yyyy-mm-dd>" line'],
	);
});

test("title without the em-dash suffix is rejected", () => {
	expectViolation(
		"missing-title-suffix",
		[["# Initiative — canonical fixture", "# Initiative"]],
		['first line must be an H1 starting with "# Initiative —"'],
	);
});

test("header without a Status line is rejected", () => {
	expectViolation(
		"missing-status",
		[["Status: active\n", ""]],
		['header block must contain a "Status: active|completed|parked" line'],
	);
});

test("Status value outside the grammar is rejected", () => {
	expectViolation(
		"invalid-status-value",
		[["Status: active", "Status: wip"]],
		['Status must be one of active|completed|parked, got "wip"'],
	);
});

test("Created value that is not a calendar date is rejected", () => {
	expectViolation(
		"invalid-created",
		[["Created: 2026-10-30", "Created: Oct 30"]],
		['Created must be a yyyy-mm-dd date, got "Oct 30"'],
	);
});

test("Items section present but with zero item rows is rejected", () => {
	expectViolation(
		"items-section-empty",
		[[ITEMS, ""]],
		["Items section must contain at least one item row"],
	);
});

test("empty file is rejected at line 1", () => {
	const file = path.join(dir, "empty-file.md");
	writeFileSync(file, "", "utf8");
	const run = runLint([file]);
	assert.equal(run.status, 1, `expected exit 1, got ${run.status}\nstdout:\n${run.stdout}`);
	assert.ok(
		run.stdout.includes(`${file}:1: file is empty`),
		`expected "${file}:1: file is empty", got:\n${run.stdout}`,
	);
});

test("missing Decision log section is rejected", () => {
	expectViolation(
		"missing-decision-log",
		[["## Decision log\n", ""]],
		['missing "## Decision log" section'],
	);
});

test("decision row without a yyyy-mm-dd date is rejected", () => {
	// D1 never registers, so R2's Decision detail also reports an unknown
	// decision — the cascade is intended, the assertion targets the shape.
	expectViolation(
		"decision-row-bad-shape",
		[["- D1 (2026-10-30)", "- D1 (garbage)"]],
		['decision row must be "- D<n> (<yyyy-mm-dd>): <text>"'],
	);
});

test("decision row with an impossible calendar date is rejected", () => {
	expectViolation(
		"decision-row-bad-date",
		[["- D1 (2026-10-30)", "- D1 (2026-02-30)"]],
		["decision D1 date must be a yyyy-mm-dd date"],
	);
});

test("no arguments: exit 2 with usage on stderr", () => {
	const run = runLint([]);
	assert.equal(run.status, 2, `expected exit 2, got ${run.status}`);
	assert.equal(
		run.stderr.trim(),
		"usage: node initiative-lint.mjs <file>...",
		"a missing argv must print the usage line on stderr",
	);
	assert.equal(run.stdout, "", "nothing is reported on stdout when usage fails");
});

test("nonexistent file: exit 1 with file not found at line 0", () => {
	const missing = path.join(dir, "does-not-exist.md");
	const run = runLint([missing]);
	assert.equal(run.status, 1, `expected exit 1, got ${run.status}\nstdout:\n${run.stdout}`);
	assert.ok(
		run.stdout.includes(`${missing}:0: file not found`),
		`expected "<path>:0: file not found", got:\n${run.stdout}`,
	);
});

test("violations print as full file:line: message lines", () => {
	const name = "line-numbered-violation";
	const file = path.join(dir, `${name}.md`);
	const duplicateLine = ROADMAP.split("\n").indexOf("- R4. Diagram every extension — deferred") + 1;
	expectViolation(
		name,
		[["- R4. Diagram every extension", "- R1. Diagram every extension"]],
		[`${file}:${duplicateLine}: duplicate item id R1`],
	);
});

test("multiple files: clean files still get their ok line", () => {
	const content = ROADMAP.replace("Status: active", "Status: wip");
	assert.ok(
		content !== ROADMAP,
		'corrupt anchor "Status: active" is missing from the canonical roadmap template',
	);
	const clean = path.join(dir, "multi-clean.md");
	const corrupt = path.join(dir, "multi-corrupt.md");
	writeFileSync(clean, ROADMAP, "utf8");
	writeFileSync(corrupt, content, "utf8");
	const run = runLint([clean, corrupt]);
	assert.equal(run.status, 1, `expected exit 1, got ${run.status}\nstdout:\n${run.stdout}`);
	assert.ok(
		run.stdout.includes(`ok ${clean}`),
		`expected an ok line for the clean file, got:\n${run.stdout}`,
	);
	assert.ok(
		run.stdout.includes('Status must be one of active|completed|parked, got "wip"'),
		`expected the corrupt file's violation, got:\n${run.stdout}`,
	);
});

// Same fixture machinery as expectViolation, asserting the opposite: the
// variant must lint clean (exit 0, whatever the ok line prints).
function expectClean(name, replacements = []) {
	let content = ROADMAP;
	for (const [from, to] of replacements) {
		assert.ok(
			content.includes(from),
			`${name}: clean anchor "${from}" is missing from the canonical roadmap template`,
		);
		content = content.replace(from, to);
	}
	const file = path.join(dir, `${name}.md`);
	writeFileSync(file, content, "utf8");
	const run = runLint([file]);
	assert.equal(
		run.status,
		0,
		`${name}: linter must exit 0, got ${run.status}\nstdout:\n${run.stdout}`,
	);
}

// Turns the canonical R1/R2 pair into decision items with the given types;
// R1 keeps its Depends: R2 unless the type details say otherwise.
function asDecisionItems(type1, details1, type2, details2) {
	return [
		[
			"- R1. Adopt the roadmap grammar — planned\n  Note: blocked on the grammar linter landing\n  Depends: R2",
			`- R1. Settle the storage question — planned\n  Kind: decision\n  Type: ${type1}${details1}`,
		],
		[
			"- R2. Ship the grammar linter — in-flight\n  Plan: port the checker and cover it with contract tests\n  Depends: R3\n  Decision: D1",
			`- R2. Grill the storage options — planned\n  Kind: decision\n  Type: ${type2}${details2}`,
		],
	];
}

const DEPENDS_ON_R2 = "\n  Depends: R2";

const RESEARCH_MESSAGE =
	"a research-type decision item always blocks the grilling item where its findings are discussed";
const FOG_MESSAGE = "the map is not done while Not yet specified holds work";

const EMPTY_NOT_YET_SPECIFIED = [
	"## Now / Next / Later",
	"## Not yet specified\n\n## Now / Next / Later",
];

const FOGGY_NOT_YET_SPECIFIED = [
	"## Now / Next / Later",
	"## Not yet specified\n\nSomething is still vague about the migration path.\n\n## Now / Next / Later",
];

test("a completed roadmap whose Not yet specified section holds prose is rejected", () => {
	expectViolation(
		"completed-with-fog",
		[["Status: active", "Status: completed"], FOGGY_NOT_YET_SPECIFIED],
		[FOG_MESSAGE],
	);
});

test("a completed roadmap without the section, or with an empty one, passes", () => {
	expectClean("completed-no-section", [["Status: active", "Status: completed"]]);
	expectClean("completed-empty-section", [
		["Status: active", "Status: completed"],
		EMPTY_NOT_YET_SPECIFIED,
	]);
});

test("a research decision item depending on the grilling item passes", () => {
	expectClean(
		"research-blocks-grilling",
		asDecisionItems("research", DEPENDS_ON_R2, "grilling", ""),
	);
});

test("a research decision item with no Depends, or with a non-grilling Depends, is rejected", () => {
	expectViolation("research-no-depends", asDecisionItems("research", "", "grilling", ""), [
		RESEARCH_MESSAGE,
	]);
	expectViolation(
		"research-depends-on-task",
		asDecisionItems("research", DEPENDS_ON_R2, "task", ""),
		[RESEARCH_MESSAGE],
	);
});

test("items without Type: research are unaffected by the research rule", () => {
	expectClean(
		"prototype-and-grilling-no-depends",
		asDecisionItems("prototype", "", "grilling", ""),
	);
});

test("an initiative shaped like the real onboarding one lints clean", () => {
	const file = path.join(dir, "real-shape.md");
	writeFileSync(
		file,
		`# Initiative — onboarding flow
Created: 2026-12-01
Status: active

## Items

- R1. Cut first-run onboarding to one screen — planned
  Plan: draft the copy and the single-screen flow

## Now / Next / Later

- Now: R1
- Next: none
- Later: none

## Decision log

- D1 (2026-12-01): adopt the roadmap grammar for the onboarding initiative
`,
		"utf8",
	);
	const run = runLint([file]);
	assert.equal(run.status, 0, `expected exit 0, got ${run.status}\nstdout:\n${run.stdout}`);
});

test("a UTF-8 BOM and CRLF line endings are normalized away", () => {
	const file = path.join(dir, "bom-crlf.md");
	writeFileSync(file, `\uFEFF${ROADMAP.replaceAll("\n", "\r\n")}`, "utf8");
	const run = runLint([file]);
	assert.equal(run.status, 0, `expected exit 0, got ${run.status}\nstdout:\n${run.stdout}`);
	assert.equal(
		run.stdout.trim(),
		`ok ${file}`,
		"a normalized file must still print exactly one ok line",
	);
});
