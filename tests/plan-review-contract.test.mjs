import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The repo's review surfaces encode their protocols as load-bearing
// sentences: the protocol IS the prose. torus-plan-review (the plan gate,
// adapted from google/elephant-goldfish-model) and lens-review (the landed
// change-set review loop) both depend on their exact wording, and
// torus-execute routes its final verification through lens-review by name.
// tests/skills-spec.test.mjs pins the structural contract of every skill;
// this test pins the sentences the review surfaces' behavior depends on plus
// that routing sentence, so an edit that rewords a rule fails loudly instead
// of silently changing the gate, the review loop, or the wiring between
// them. Each pinned substring is copied from the live
// file, which is the authority; if a phrase legitimately changes, update the
// pin in the same commit and say why in the diff.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(path.join(root, "skills", "torus-plan-review", "SKILL.md"), "utf8");
const planSkill = readFileSync(path.join(root, "skills", "torus-plan", "SKILL.md"), "utf8");
const lensSkill = readFileSync(path.join(root, "skills", "lens-review", "SKILL.md"), "utf8");
const executeSkill = readFileSync(path.join(root, "skills", "torus-execute", "SKILL.md"), "utf8");

test("lens protocol sentences cannot drift", () => {
	assert.ok(
		skill.includes("the context vacuum is the test, the plan must stand alone"),
		"torus-plan-review lost the context-vacuum instruction",
	);
	assert.ok(
		skill.includes("A task whose builder must first make a design choice cannot start"),
		"torus-plan-review lost the zero-decision rule",
	);
	assert.ok(
		skill.includes("proposed files are not findings"),
		"torus-plan-review lost the anchor-check exemption for proposed files",
	);
});

test("comprehension glossary step cannot drift", () => {
	assert.ok(
		skill.includes("the root `GLOSSARY.md` path when the checkout has one"),
		"torus-plan-review lost the glossary-reading step of the Comprehension lens",
	);
	assert.ok(
		skill.includes("A term the plan defines or the glossary defines raises no finding"),
		"torus-plan-review lost the glossary-defined-terms rule",
	);
	assert.ok(
		skill.includes("a term neither defines raises the finding above"),
		"torus-plan-review lost the undefined-term rule",
	);
	assert.ok(
		skill.includes("the glossary lists under _Avoid_"),
		"torus-plan-review lost the Avoid-list check",
	);
	assert.ok(
		skill.includes("is a Major that quotes both texts"),
		"torus-plan-review lost the contradiction severity",
	);
	assert.ok(
		skill.includes("Judge each occurrence by its sense, not its spelling"),
		"torus-plan-review lost the sense-over-spelling rule",
	);
	assert.ok(
		skill.includes("its absence is not a finding"),
		"torus-plan-review lost the no-glossary passthrough",
	);
	assert.ok(
		skill.includes("the lens reads it before classifying each project-specific term"),
		"torus-plan-review lost the instruction to read the glossary the dispatch names",
	);
	assert.ok(
		skill.includes("or a term the plan defines contrary to the glossary"),
		"torus-plan-review lost the contrary-to-glossary trigger",
	);
	assert.ok(
		skill.includes(
			"a word that is itself a glossary entry is classified as that entry wherever it carries that entry's sense, and is an _Avoid_ finding only where it stands in for the entry that rejects it",
		),
		"torus-plan-review lost the sense-over-spelling elaboration",
	);
	assert.ok(
		skill.includes("A dispatch that names no glossary file is reviewed as before"),
		"torus-plan-review lost the reviewed-as-before clause",
	);
});

test("triage contest rule cannot drift", () => {
	assert.ok(
		skill.includes('"this was intentional" is not evidence'),
		"torus-plan-review lost the contest evidence standard",
	);
});

test("convergence rules cannot drift", () => {
	assert.ok(
		skill.includes(
			"A fix after a REJECT voids the round: the next round re-runs the mechanical pass and the lenses",
		),
		"torus-plan-review lost the rework rule",
	);
	assert.ok(
		skill.includes("An applied fix does not settle a finding"),
		"torus-plan-review lost the re-open rule for failed fixes",
	);
	assert.ok(skill.includes("Hard cap: 3 rounds"), "torus-plan-review lost the round cap");
});

test("report grammar and verdict vocabulary cannot drift", () => {
	assert.ok(
		skill.includes("Never write column-zero checkbox rows or lines starting with"),
		"torus-plan-review lost the report grammar guard (checkbox rows and Approval: lines)",
	);
	assert.ok(skill.includes("GATE PASS"), "torus-plan-review lost the GATE PASS verdict");
	assert.ok(skill.includes("GATE BLOCKED"), "torus-plan-review lost the GATE BLOCKED verdict");
});

test("torus-plan wiring reference cannot drift", () => {
	assert.ok(
		planSkill.includes("run `torus-plan-review` on the saved plan"),
		"torus-plan lost the review-gate wiring invocation",
	);
});

test("torus-execute F1 wiring reference cannot drift", () => {
	assert.ok(
		executeSkill.includes("runs the `lens-review` skill over it"),
		"torus-execute lost the F1 lens-review routing",
	);
	assert.ok(
		executeSkill.includes("A prose-only range keeps the single reviewer dispatch"),
		"torus-execute lost the prose-only F1 fallback",
	);
});

test("lens-review verdict contract cannot drift", () => {
	assert.ok(
		lensSkill.includes(
			"each finding carrying severity (`Blocker`, `Major`, or `Nit`), `file:line`, what would fix it, and a stable ID `<lens>-<round>-<n>`",
		),
		"lens-review lost the severity/ID verdict contract",
	);
	assert.ok(
		lensSkill.includes("A lens REJECTs on any Blocker or Major; Nits never block."),
		"lens-review lost the REJECT-on-Blocker-or-Major rule",
	);
});

test("lens-review typed verdict rows cannot drift", () => {
	assert.ok(
		lensSkill.includes(
			"Verified rows SHOULD carry the same facts as typed params: `lens` (the lens name), `verdict` (`OKAY` or `REJECT`), and `round` (the review round)",
		),
		"lens-review lost the typed-row guidance for lens verdicts",
	);
	assert.ok(
		lensSkill.includes(
			"that answer MUST end with a single machine-greppable line `VERDICT: <OKAY|REJECT>` summarizing the aggregate verdict, so an unattended driver can gate on it",
		),
		"lens-review lost the unbound-path VERDICT line requirement",
	);
	assert.ok(
		lensSkill.includes(
			"the text names the lens, its verdict, the round, and the top blocking finding",
		),
		"lens-review lost the prose row-text requirement",
	);
});

test("lens-review triage dispositions cannot drift", () => {
	assert.ok(
		lensSkill.includes("Triage belongs to the author session, never to a lens"),
		"lens-review lost the triage-ownership rule",
	);
	for (const disposition of ["FIX", "CONTEST", "ESCALATE", "DECLINE"]) {
		assert.ok(
			lensSkill.includes(`**${disposition}**:`),
			`lens-review lost the ${disposition} disposition`,
		);
	}
	assert.ok(
		lensSkill.includes('"this was intentional" is not evidence'),
		"lens-review lost the contest evidence standard",
	);
	assert.ok(
		lensSkill.includes("Never edit a lens's severity; contest the finding instead."),
		"lens-review lost the severity-immutability rule",
	);
});

test("lens-review convergence rules cannot drift", () => {
	assert.ok(
		lensSkill.includes(
			"A round is clean when no unsettled Blocker or Major comes back and every lens ran.",
		),
		"lens-review lost the clean-round definition",
	);
	assert.ok(
		lensSkill.includes(
			"A clean round converges when the repository's checks pass on the same diff and no fix has changed it since that round reviewed it",
		),
		"lens-review lost the diff-scoped convergence bar",
	);
	assert.ok(
		lensSkill.includes("the next round re-runs the checks and the lenses"),
		"lens-review lost the rework rule",
	);
	assert.ok(lensSkill.includes("Hard cap: 3 rounds"), "lens-review lost the round cap");
	assert.ok(
		lensSkill.includes("Residue after the cap closes as named accepted trade-offs"),
		"lens-review lost the residue rule",
	);
});

test("lens-review conformance lens and smell baseline cannot drift", () => {
	assert.ok(
		lensSkill.includes(
			"Four independent lenses (security, correctness, test coverage, conformance)",
		),
		"lens-review lost the fourth lens in its opening",
	);
	assert.ok(
		lensSkill.includes("Dispatch the lenses the scale step names at once"),
		"lens-review lost the scaled dispatch",
	);
	assert.ok(
		lensSkill.includes(
			"Walk from the criteria to the diff, the opposite direction from the correctness lens",
		),
		"lens-review lost the conformance lens's direction of read",
	);
	assert.ok(
		lensSkill.includes("Every finding quotes the line of the criteria it answers"),
		"lens-review lost the quote-the-line rule",
	);
	assert.ok(
		lensSkill.includes(
			"behavior the change-set adds that no line asked for, a Must NOT list included when the criteria carry one",
		),
		"lens-review lost the scope-creep finding of the conformance lens",
	);
	assert.ok(
		lensSkill.includes("A claim the diff leaves undelivered is the conformance lens's finding"),
		"lens-review lost the boundary between the correctness and conformance lenses",
	);
	assert.ok(
		lensSkill.includes("A documented standard of the host repository wins"),
		"lens-review lost the repository-overrides rule of the smell baseline",
	);
	assert.ok(
		lensSkill.includes(
			"reports it as a Nit with the hunk quoted, so a smell alone never makes the lens REJECT",
		),
		"lens-review lost the judgement-call severity of the smell baseline",
	);
	assert.ok(
		lensSkill.includes("Anything the repository's tooling already enforces is skipped"),
		"lens-review lost the tooling exemption of the smell baseline",
	);
	for (const smell of [
		"Mysterious Name",
		"Duplicated Code",
		"Feature Envy",
		"Data Clumps",
		"Primitive Obsession",
		"Repeated Switches",
		"Shotgun Surgery",
		"Divergent Change",
		"Speculative Generality",
		"Message Chains",
		"Middle Man",
		"Refused Bequest",
	]) {
		assert.ok(lensSkill.includes(`**${smell}**`), `lens-review lost the ${smell} smell`);
	}
	assert.ok(
		lensSkill.includes("Merge the verdicts yourself"),
		"lens-review lost the verdict merge",
	);
	assert.ok(
		executeSkill.includes(
			"fan out the lenses the skill's scale step names for the range, four for a full change-set, the criteria for the conformance lens being the landed tasks' lines",
		),
		"torus-execute lost the scaled fan-out of F1",
	);
});

test("the planning interview, the new-seam rule, the blocking-edge grammar and the breakdown check cannot drift", () => {
	assert.ok(
		planSkill.includes("grill in rounds through `torus_ask`"),
		"torus-plan lost the rounds interview",
	);
	assert.ok(
		planSkill.includes(
			"Of new seams, prefer the highest, the one nearest the surface a user or a caller touches, and the fewest",
		),
		"torus-plan lost the rule for choosing among new seams",
	);
	assert.ok(
		planSkill.includes("a task with it waits for the tasks it names as well"),
		"torus-plan lost the blocking-edge grammar",
	);
	assert.ok(
		planSkill.includes("merge, split, or re-edge until the user accepts both"),
		"torus-plan lost the breakdown check before approval",
	);
});

test("torus-execute routes by the frontier and lands each dispatched batch one at a time", () => {
	assert.ok(
		executeSkill.includes(
			"A task whose `Blocked by:` line names another open task of its wave is not dispatched until that task lands",
		),
		"torus-execute lost the rule that a task blocked inside its wave waits",
	);
	assert.ok(
		executeSkill.includes("never merge while siblings dispatched with it still run"),
		"torus-execute lost the landing rule scoped to the dispatched batch",
	);
});

test("the Seams wiring from torus-plan through torus-execute to torus-tdd cannot drift", () => {
	assert.ok(
		planSkill.includes("One that is new, or open in shape, is asked as an owner-decision (step 2)"),
		"torus-plan lost the owner-decision rule for a new or open seam",
	);
	assert.ok(
		planSkill.includes(
			"A seam the repository already fixes is read from its evidence and written down",
		),
		"torus-plan lost the evidence rule for a seam the repository fixes",
	);
	assert.ok(
		executeSkill.includes(
			"the [torus-tdd](../torus-tdd/SKILL.md) skill through the delegation's `skills` parameter",
		),
		"torus-execute lost the torus-tdd skill in builder dispatches",
	);
});

test("the smell baseline's cost and crowding brakes and the conformance hand-off cannot drift", () => {
	assert.ok(
		lensSkill.includes("titles its finding `possible <smell>`"),
		"lens-review lost the smell-finding title rule",
	);
	assert.ok(
		lensSkill.includes("reports at most three smell findings per file and names the rest by count"),
		"lens-review lost the per-file cap that keeps smell Nits from crowding a round",
	);
	assert.ok(
		lensSkill.includes(
			"runs the baseline on every round unless the host repository's conventions limit it to the first",
		),
		"lens-review lost the first-round-only cost brake",
	);
	assert.ok(
		lensSkill.includes("whose code reads wrong against the line's own wording"),
		"lens-review lost the conformance lens's share of the code-reads-wrong finding",
	);
});

test("the builder dispatch carries the worktree facts and the F1 split cannot drift", () => {
	assert.ok(
		executeSkill.includes("every test-writing task carries one"),
		"torus-execute lost the rule that a Seams line rides every test-writing task",
	);
	assert.ok(
		executeSkill.includes("may carry no `.husky/_`, so a builder's commit can pass no hook"),
		"torus-execute lost the no-hook worktree fact",
	);
	assert.ok(
		executeSkill.includes(
			"the reviewer reads the Constraints and the Must NOT list; conformance reads each task's delivery lines",
		),
		"torus-execute lost the F1 split between the reviewer and the conformance lens",
	);
});

test("the review scales to the change-set and the lens stage is always full", () => {
	assert.ok(
		lensSkill.includes("Scale the review to the change-set"),
		"lens-review lost the scale step",
	);
	assert.ok(
		lensSkill.includes(
			"A change-set of at most three files with at most 80 changed lines that adds no file and touches no manifest or configuration page is small: dispatch two lenses, correctness and test coverage.",
		),
		"lens-review lost the small-change-set rule",
	);
	assert.ok(
		lensSkill.includes("Every other change-set is full: dispatch all four lenses."),
		"lens-review lost the full-change-set rule",
	);
	assert.ok(
		lensSkill.includes(
			"A review bound to the `torus auto` lens stage is always full: its driver counts four verdict rows.",
		),
		"lens-review lost the always-full rule for the lens stage",
	);
});

test("the plan standards for generated text and LLM-gated QA lines cannot drift", () => {
	assert.ok(
		planSkill.includes(
			"When a task generates a file from text the plan carries, that text is the only wording",
		),
		"torus-plan lost the generated-text standard",
	);
	assert.ok(
		planSkill.includes("asserts only what the tested text guarantees"),
		"torus-plan lost the LLM-verdict QA standard",
	);
	assert.ok(
		skill.includes("the author session applies every edited range to a throwaway clone"),
		"torus-plan-review lost the splice-before-the-next-round standard",
	);
	assert.ok(
		skill.includes("is fixed before a lens sees it"),
		"torus-plan-review lost the rule that a bad fix is corrected before the next round",
	);
});

test("the gate converges on a mechanical pass and one clean lens round", () => {
	assert.ok(
		skill.includes("Run the mechanical pass on the saved plan before any lens dispatches"),
		"torus-plan-review lost the mechanical pass",
	);
	assert.ok(
		skill.includes("Converged means ONE clean round on a text whose mechanical pass is green"),
		"torus-plan-review lost the one-clean-round convergence rule",
	);
	assert.ok(
		lensSkill.includes(
			"A clean round converges when the repository's checks pass on the same diff and no fix has changed it since that round reviewed it",
		),
		"lens-review lost the mechanical-pass convergence rule",
	);
});

test("every word of the glossary step is covered by a pin", () => {
	const start = skill.indexOf("A dispatch that names a glossary file");
	const paragraph = skill.slice(start, skill.indexOf("\n", start));
	const tokens = [
		...new Set(
			paragraph
				.toLowerCase()
				.replace(/[`*_]/g, " ")
				.split(/[^a-z']+/)
				.filter((token) => token.length > 2),
		),
	];
	const pins = [
		...(skill === ""
			? []
			: readFileSync(path.join(root, "tests", "plan-review-contract.test.mjs"), "utf8").matchAll(
					/includes\(\s*"((?:[^"\\]|\\.)*)"/g,
				)),
	].map((m) => m[1].toLowerCase());
	const uncovered = tokens.filter(
		(token) => !pins.some((pin) => new RegExp(`(^|[^a-z'])${token}([^a-z']|$)`).test(pin)),
	);
	assert.deepEqual(
		uncovered,
		[],
		`the glossary step's words no pin carries: ${uncovered.join(", ")}`,
	);
});
