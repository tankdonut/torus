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
		skill.includes("A target with no record behind it has no retro: say so and stop."),
		"torus-retro lost the no-record stop",
	);
	assert.ok(
		skill.includes("Resolve the target from the first line that holds"),
		"torus-retro lost the session-derived target ladder",
	);
	assert.ok(
		skill.includes("the evidence is the session record, the weaker source"),
		"torus-retro lost the session-record disclosure",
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

test("the retro's two sources and its digest invocation cannot drift", () => {
	assert.ok(
		skill.includes("1. The work ledger, `$TORUS_STATE_DIR/work/<plan stem>.ledger.jsonl`."),
		"torus-retro lost the work ledger as its first source",
	);
	assert.ok(
		skill.includes("Run `node <skill dir>/bin/retro.mjs <work ledger.jsonl>`"),
		"torus-retro lost the digest invocation",
	);
	assert.ok(
		skill.includes(
			"2. The gate report, when the plan had a review gate: `$TORUS_STATE_DIR/plans/gates/<plan stem>.gate.md`.",
		),
		"torus-retro lost the gate report as its second source",
	);
});

test("a printed field folds to one line, a row whose text is not a string is malformed, and an empty work ledger prints a well-formed events line", () => {
	const file = path.join(dir, "folds.jsonl");
	writeFileSync(
		file,
		[
			JSON.stringify({ event: "note", task: "3\nforged line=1", text: "first line\nsecond line" }),
			'{"event":"note","text":{"a":1}}',
			'{"event":"note","text":7}',
			JSON.stringify({
				event: "verified",
				verdict: "REJECT",
				round: "2\nforged line=9",
				lens: "security\nforged lens",
				task: "t2",
				text: "real finding",
			}),
			JSON.stringify({ event: "note\nforged line=8", task: "1", text: "x" }),
			JSON.stringify({
				event: "verified",
				verdict: "REJECT",
				round: {},
				lens: 5,
				task: "t3",
				text: "weird",
			}),
			"",
		].join("\n"),
		"utf8",
	);
	const run = runRetro([file]);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(
		run.stdout,
		"ledger folds.jsonl\nevents note=1 verified=2 note forged line=8=1 malformed=2\nreject line=4 round=2 forged line=9 lens=security forged lens task=t2: real finding\nreject line=6 round=- lens=5 task=t3: weird\nnote line=1 task=3 forged line=1: first line second line\n",
	);
	const empty = path.join(dir, "empty.jsonl");
	writeFileSync(empty, "", "utf8");
	const emptyRun = runRetro([empty]);
	assert.equal(emptyRun.status, 0, emptyRun.stderr);
	assert.equal(emptyRun.stdout, "ledger empty.jsonl\nevents malformed=0\n");
});

test("OKAY verdicts and task-done rows print their declined follow-up through the field sanitizer, in file order", () => {
	const file = path.join(dir, "declined.jsonl");
	writeFileSync(
		file,
		[
			JSON.stringify({
				event: "task-done",
				task: "1",
				text: "landed",
				declined: "skipped the flaky pin",
			}),
			JSON.stringify({
				event: "verified",
				verdict: "OKAY",
				task: "2",
				lens: "style",
				round: 1,
				text: "clean",
				declined: "rewrote the header",
			}),
			JSON.stringify({
				event: "task-done",
				task: "3\nforged line=9",
				text: "landed",
				declined: "tab\tfolded\nline",
			}),
			JSON.stringify({
				event: "verified",
				verdict: "OKAY",
				task: "4",
				lens: "style",
				round: 1,
				text: "clean",
			}),
			JSON.stringify({ event: "task-done", task: "5", text: "landed" }),
			JSON.stringify({
				event: "verified",
				verdict: "REJECT",
				task: "6",
				lens: "style",
				round: 1,
				text: "nope",
				declined: "hidden",
			}),
			"",
		].join("\n"),
		"utf8",
	);
	const run = runRetro([file]);
	assert.equal(run.status, 0, run.stderr);
	assert.equal(
		run.stdout,
		"ledger declined.jsonl\nevents task-done=3 verified=3 malformed=0\n" +
			"reject line=6 round=1 lens=style task=6: nope\n" +
			"declined task=1: skipped the flaky pin\n" +
			"declined task=2: rewrote the header\n" +
			"declined task=3 forged line=9: tab folded line\n",
	);
});

test("rows without a declined field add no declined lines and the pinned fixture output is unchanged", () => {
	const bare = path.join(dir, "bare.jsonl");
	writeFileSync(
		bare,
		[
			JSON.stringify({ event: "task-done", task: "1", text: "landed" }),
			JSON.stringify({
				event: "verified",
				verdict: "OKAY",
				task: "2",
				lens: "style",
				round: 1,
				text: "clean",
			}),
			"",
		].join("\n"),
		"utf8",
	);
	const bareRun = runRetro([bare]);
	assert.equal(bareRun.status, 0, bareRun.stderr);
	assert.equal(bareRun.stdout, "ledger bare.jsonl\nevents task-done=1 verified=1 malformed=0\n");
	const pinned = runRetro([fixture]);
	assert.equal(pinned.status, 0, pinned.stderr);
	assert.equal(pinned.stdout, DIGEST, "the pinned digest must not change");
	assert.ok(!pinned.stdout.includes("declined"), "no declined line without the field");
});

test("every printed field is capped at 120 characters, C1 controls fold, and the ledger name folds", () => {
	const file = path.join(dir, "caps\u009fname.jsonl");
	const long = "x".repeat(140);
	writeFileSync(
		file,
		[
			JSON.stringify({ event: "note", task: long, text: long }),
			JSON.stringify({
				event: "verified",
				verdict: "REJECT",
				round: long,
				lens: `a\u0085b\u009fc`,
				task: "t",
				text: "ok",
			}),
			"",
		].join("\n"),
		"utf8",
	);
	const run = runRetro([file]);
	assert.equal(run.status, 0, run.stderr);
	const lines = run.stdout.trimEnd().split("\n");
	assert.equal(lines.length, 4, run.stdout);
	assert.equal(lines[0], "ledger caps name.jsonl", `the ledger name must fold: ${lines[0]}`);
	assert.ok(lines[0].length <= "ledger ".length + 120, "the ledger name must be capped");
	assert.ok(lines[3].includes(`task=${"x".repeat(120)}:`), "task must be capped at 120");
	assert.ok(!lines[3].includes("x".repeat(121)), "task must not print past 120");
	assert.ok(
		lines[2].includes(`round=${"x".repeat(120)} lens=a b c`),
		`round capped, C1 folded: ${lines[2]}`,
	);
	assert.ok(lines[3].endsWith(`: ${"x".repeat(120)}`), "text must be capped at 120");
	assert.ok(!lines[3].includes("x".repeat(121)), "text must not print past 120");
});
