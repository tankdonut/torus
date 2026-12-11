import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// plan-splice checks a plan against the checkout it names: every Target block
// present byte for byte in its file, and every path:line reference in the
// plan's prose resolving to a real, non-blank line. plan-lint runs the anchor
// half when given --repo. The fixtures are a five-line file whose third line
// is blank, so each failure mode has one exact line to name.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const splice = path.join(root, "skills", "torus-plan", "bin", "plan-splice.mjs");
const lint = path.join(root, "skills", "torus-plan", "bin", "plan-lint.mjs");
const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

function fixture() {
	const dir = mkdtempSync(path.join(tmpdir(), "plan-splice-"));
	const repo = path.join(dir, "repo");
	mkdirSync(path.join(repo, "skills"), { recursive: true });
	writeFileSync(path.join(repo, "skills", "a.md"), "one\ntwo\n\nfour\nfive\n");
	const plan = path.join(dir, "plan.md");
	return { dir, repo, plan };
}

const BLOCKS_PLAN = `# Plan — blocks

Target: skills/a.md
\`\`\`md
one
\`\`\`

Target: skills/a.md
\`\`\`md
not in the file
\`\`\`

Target: skills/new.md
\`\`\`md
later
\`\`\`
`;

const ANCHORS_PLAN = [
	"# Plan — anchors",
	"",
	"Seen at `skills/a.md:1` and `skills/a.md:2-4`.",
	"Out of range: `skills/a.md:9`.",
	"Blank edge: `skills/a.md:2-3`.",
	"Bare ref binds back: see `skills/a.md:1`, then `:5` and `:3`.",
	"New file: `skills/new.md:1` is created by the task below.",
	"Unknown file: `skills/gone.md:1`.",
	"",
	"- [ ] 1. A task",
	"  Files: skills/new.md (new)",
	"  Acceptance: nothing",
	"",
].join("\n");

const LINT_PLAN = [
	"# Plan — lint with references",
	"",
	"## Stopping condition",
	"",
	"Nothing.",
	"",
	"### Wave 1 — one",
	"",
	"References `skills/a.md:9` is out of range.",
	"",
	"- [ ] 1. A task",
	"  Acceptance: nothing",
	"",
	"### Final verification wave",
	"",
	"- [ ] F1. Review",
	"",
].join("\n");

test("blocks: every Target block present prints ok N blocks; a missing block names its file, ordinal, and plan line", () => {
	const { repo, plan } = fixture();
	writeFileSync(plan, BLOCKS_PLAN);
	const bad = run(splice, ["blocks", plan, repo]);
	assert.equal(bad.status, 1, bad.stderr);
	assert.equal(bad.stderr, "");
	assert.match(bad.stdout, /^missing skills\/a\.md 2 \(plan line 8\)$/m);
	assert.match(bad.stdout, /^missing skills\/new\.md 1 \(plan line 13\)$/m);
	writeFileSync(
		plan,
		BLOCKS_PLAN.replace("not in the file", "two")
			.replace("Target: skills/new.md", "Target: skills/a.md")
			.replace("later", "four"),
	);
	const good = run(splice, ["blocks", plan, repo]);
	assert.equal(good.status, 0, good.stderr);
	assert.equal(good.stdout.trim(), "ok 3 blocks");
});

test("anchors: in-range references pass; out-of-range, blank-edge, and unknown-file references are reported with their plan line", () => {
	const { repo, plan } = fixture();
	writeFileSync(plan, ANCHORS_PLAN);
	const bad = run(splice, ["anchors", plan, repo]);
	assert.equal(bad.status, 1);
	const lines = bad.stdout.trim().split("\n");
	assert.equal(lines.length, 4, bad.stdout);
	assert.match(lines[0], /plan\.md:4: skills\/a\.md:9 past the end of the file \(5 lines\)$/);
	assert.match(lines[1], /plan\.md:5: skills\/a\.md:2-3 opens or closes on a blank line$/);
	assert.match(lines[2], /plan\.md:6: skills\/a\.md:3 opens or closes on a blank line$/);
	assert.match(lines[3], /plan\.md:8: skills\/gone\.md:1 no such file in the checkout$/);
	writeFileSync(
		plan,
		ANCHORS_PLAN.replace("Out of range: `skills/a.md:9`.", "In range: `skills/a.md:5`.")
			.replace("Blank edge: `skills/a.md:2-3`.", "Solid: `skills/a.md:1-2`.")
			.replace("then `:5` and `:3`.", "then `:5` and `:1`.")
			.replace("Unknown file: `skills/gone.md:1`.", ""),
	);
	const good = run(splice, ["anchors", plan, repo]);
	assert.equal(good.status, 0, good.stdout);
	assert.equal(good.stdout.trim(), "ok 7 anchors");
});

test("plan-lint --repo resolves the plan's references after the grammar; without --repo nothing changes", () => {
	const { repo, plan } = fixture();
	writeFileSync(plan, LINT_PLAN);
	const plain = run(lint, [plan]);
	assert.equal(plain.status, 0, plain.stdout);
	assert.equal(plain.stdout.trim(), `ok ${plan}`);
	const withRepo = run(lint, ["--repo", repo, plan]);
	assert.equal(withRepo.status, 1, withRepo.stdout);
	assert.equal(
		withRepo.stdout.trim(),
		`${plan}:9: skills/a.md:9 past the end of the file (5 lines)`,
	);
	const usage = run(lint, ["--repo"]);
	assert.equal(usage.status, 2);
	assert.match(usage.stderr, /--repo <root>/);
});

test("avoid: every word the glossary lists under _Avoid_ is listed with its plan line for a sense judgment", () => {
	const { repo, plan } = fixture();
	writeFileSync(
		path.join(repo, "GLOSSARY.md"),
		"# torus\n\n**work ledger**:\nThe record.\n_Avoid_: journal, log, bare ledger\n\n**plan**:\nThe file.\n_Avoid_: blueprint, spec\n",
	);
	writeFileSync(
		plan,
		"# Plan\n\nVerdicts land as ledger rows; the work ledger is fine. A `spec` in code is skipped.\n\n```\nspec in a fence\n```\n",
	);
	const out = run(splice, ["avoid", plan, path.join(repo, "GLOSSARY.md")]);
	assert.equal(out.status, 0, out.stderr);
	assert.equal(
		out.stdout.trim(),
		`${plan}:3: ledger (work ledger)\n1 avoid words to judge, 1 qualified uses, 0 headword senses to judge`,
	);
});
