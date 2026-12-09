import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// torus-retro's prose is load-bearing (what a retro reads, what it may
// propose, and that it lands nothing), so its sentences are pinned the way
// tests/plan-review-contract.test.mjs pins the review surfaces; the digest
// CLI is pinned line for line on a fixture work ledger.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(path.join(root, "skills", "torus-retro", "SKILL.md"), "utf8");
const cli = path.join(root, "skills", "torus-retro", "bin", "retro.mjs");
const fixture = path.join(root, "tests", "fixtures", "retro-ledger.jsonl");
const dir = mkdtempSync(path.join(tmpdir(), "torus-retro-test-"));

after(() => {
	rmSync(dir, { recursive: true, force: true });
});

const runRetro = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

const DIGEST = `ledger retro-ledger.jsonl
events start=1 task-done=1 verified=2 blocked=1 note=1 converge=1 complete=1 malformed=1
blocked line=4 task=3: hook trap
reject line=3 round=1 lens=test coverage task=2: flaky pin
converge line=8: two clean rounds
note line=5 task=-: scrub the harness variables
`;

test("the digest counts events and lists blocked rows, REJECT verdicts, converge rows, and notes", () => {
	const run = runRetro([fixture]);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout, DIGEST);
});

test("a parsed row without an event name is malformed and an unknown event is tallied, never fatal", () => {
	const file = path.join(dir, "malformed.jsonl");
	writeFileSync(file, '{"event":"note","text":"one"}\n\n[]\n{"event":"zzz"}\n', "utf8");
	const run = runRetro([file]);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(
		run.stdout,
		"ledger malformed.jsonl\nevents note=1 zzz=1 malformed=1\nnote line=1 task=-: one\n",
	);
});

test("a missing argument is a usage error and an unreadable work ledger exits 1", () => {
	const usage = runRetro([]);
	assert.equal(usage.status, 2);
	assert.equal(usage.stderr.trim(), "usage: node retro.mjs <work ledger.jsonl>");
	const absent = path.join(dir, "absent.jsonl");
	const missing = runRetro([absent]);
	assert.equal(missing.status, 1);
	assert.equal(missing.stderr.trim(), `retro: cannot read ${absent}`);
});

test("retro skill sentences cannot drift", () => {
	assert.ok(
		skill.includes("a retro proposes, it never lands"),
		"torus-retro lost the proposes-never-lands rule",
	);
	assert.ok(
		skill.includes("A proposal without a citation is dropped."),
		"torus-retro lost the citation rule",
	);
	assert.ok(
		skill.includes("A plan with no work ledger has no retro: say so and stop."),
		"torus-retro lost the no-ledger stop",
	);
	assert.ok(skill.includes("- **Check**: a machine gate"), "torus-retro lost the check kind");
	assert.ok(skill.includes("- **Standard**: a written rule"), "torus-retro lost the standard kind");
	assert.ok(
		skill.includes("- **Steering edit**: a change to what directs the work"),
		"torus-retro lost the steering-edit kind",
	);
	assert.ok(
		skill.includes("Then stop. The user chooses which land"),
		"torus-retro lost the hand-back to the user",
	);
	assert.ok(
		skill.includes(
			"that verb turns a work ledger's falsified assumptions into `Note:` rows and decision-log entries",
		),
		"torus-retro lost the sync boundary",
	);
});
