import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Sandbox first: TORUS_HOME derives every state path, and the fake engine
// routes engine-child spawns (the serve.test.mjs pattern). Ambient TORUS_*
// exports from the running session must not leak into the sandbox.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-auto-test-"));
delete process.env.TORUS_STATE_DIR;
delete process.env.TORUS_SCRATCH_DIR;
process.env.TORUS_HOME = HOME;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.TORUS_ROOT = REPO_ROOT;

const ENGINE_DIR = mkdtempSync(path.join(tmpdir(), "torus-auto-engines-"));
const ARGS_ENGINE = path.join(ENGINE_DIR, "args-engine.sh");
writeFileSync(
	ARGS_ENGINE,
	'#!/bin/sh\nprintf \'%s\\n\' "$@" > "$TORUS_ARGS_DIR/spawn-$$.txt"\necho \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"usage":{"input":10,"output":20}}}\'\nexit 0\n',
	"utf8",
);
chmodSync(ARGS_ENGINE, 0o755);
const ARGS_DIR = path.join(ENGINE_DIR, "argv");
mkdirSync(ARGS_DIR, { recursive: true });
process.env.TORUS_ENGINE_BIN = ARGS_ENGINE;
process.env.TORUS_ARGS_DIR = ARGS_DIR;

const {
	composeExecuteOneShotTask,
	composeGateTask,
	composePlanTask,
	defaultStageRunner,
	runAutoCli,
	startAuto,
	AutoRefusal,
} = await import("../extensions/auto/index.ts");
const { projectStateDir } = await import("../extensions/fsutil.ts");

after(() => {
	rmSync(HOME, { recursive: true, force: true });
	rmSync(ENGINE_DIR, { recursive: true, force: true });
});

function freshArgsDir() {
	rmSync(ARGS_DIR, { recursive: true, force: true });
	mkdirSync(ARGS_DIR, { recursive: true });
}

function fixtureDir(name) {
	const dir = mkdtempSync(path.join(tmpdir(), `torus-auto-${name}-`));
	mkdirSync(path.join(dir, "fixture"), { recursive: true });
	return path.join(dir, "fixture");
}

const PLAN_FILE = "/plans/2026-01-01-fake-plan.md";

/** A driven checkout the execute stage accepts: a repository on `main` with one commit. */
function gitRepoOnMain(dir) {
	execFileSync("git", ["init", "-q", "-b", "main", dir]);
	writeFileSync(path.join(dir, "file.txt"), "one\n");
	execFileSync("git", ["-C", dir, "add", "-A"]);
	execFileSync("git", [
		"-C",
		dir,
		"-c",
		"user.email=t@x",
		"-c",
		"user.name=t",
		"commit",
		"-qm",
		"init",
	]);
}

/** Injected runner recording stage order; later tests override per-stage results. */
function fakeRunner(results = {}, record = []) {
	return async (stage, ctx) => {
		record.push({ stage, ctx });
		const result = results[stage];
		if (result === "hang") return new Promise(() => {});
		if (typeof result === "function") return result(ctx);
		return result ?? { ok: true };
	};
}

const BASE_OPTIONS = () => ({
	objective: "fix the flaky test",
	cwd: fixtureDir("opts"),
	stageTimeoutMs: 5_000,
});

test("stages chain plan→gate→execute→lens with the plan artifact threaded through ctx", async () => {
	const record = [];
	const planPath = path.join(path.join(HOME, "state", "x", "plans"), "2026-01-01-fake-plan.md");
	const report = await startAuto({
		...BASE_OPTIONS(),
		runStage: fakeRunner(
			{
				plan: { ok: true, artifact: planPath },
				gate: (ctx) => {
					assert.equal(ctx.planPath, planPath);
					assert.equal(ctx.planStem, "2026-01-01-fake-plan");
					return { ok: true, verdict: "PASS", artifact: `${planPath}.gate.md` };
				},
				execute: (ctx) => {
					assert.equal(ctx.planPath, planPath);
					assert.equal(ctx.planStem, "2026-01-01-fake-plan");
					return { ok: true };
				},
				lens: (ctx) => {
					assert.equal(ctx.planStem, "2026-01-01-fake-plan");
					return { ok: true, verdict: "OKAY" };
				},
			},
			record,
		),
	});
	assert.deepEqual(
		record.map((r) => r.stage),
		["plan", "gate", "execute", "lens"],
	);
	assert.equal(report.ok, true);
	assert.equal(report.exitCode, 0);
	assert.deepEqual(
		report.stages.map((s) => [s.stage, s.ok]),
		[
			["plan", true],
			["gate", true],
			["execute", true],
			["lens", true],
		],
	);
	for (const stage of report.stages) {
		assert.equal(typeof stage.durationMs, "number");
		assert.ok(stage.durationMs >= 0);
	}
});

test("GATE BLOCKED fails the stage named and stops the chain with exitCode 1", async () => {
	const record = [];
	const report = await startAuto({
		...BASE_OPTIONS(),
		runStage: fakeRunner(
			{
				plan: { ok: true, artifact: path.join(HOME, PLAN_FILE) },
				gate: { ok: false, verdict: "BLOCKED", error: "gate-blocked" },
			},
			record,
		),
	});
	assert.deepEqual(
		record.map((r) => r.stage),
		["plan", "gate"],
		"execute and lens must not run after a blocked gate",
	);
	assert.equal(report.ok, false);
	assert.equal(report.exitCode, 1);
	const gate = report.stages.find((s) => s.stage === "gate");
	assert.equal(gate.ok, false);
	assert.equal(gate.error, "gate-blocked");
	assert.equal(gate.verdict, "BLOCKED");
});

test("a hung stage fails named stage-timeout and stops the chain", async () => {
	const record = [];
	const report = await startAuto({
		...BASE_OPTIONS(),
		stageTimeoutMs: 50,
		runStage: fakeRunner({ plan: "hang" }, record),
	});
	assert.deepEqual(
		record.map((r) => r.stage),
		["plan"],
	);
	assert.equal(report.ok, false);
	assert.equal(report.exitCode, 1);
	const plan = report.stages[0];
	assert.equal(plan.ok, false);
	assert.equal(plan.error, "stage-timeout");
	assert.ok(plan.durationMs < 5_000, "timeout path must not wait the injected hang out");
});

test("missing cwd refuses named (no default)", async () => {
	await assert.rejects(
		startAuto({ objective: "x" }),
		(err) => err instanceof AutoRefusal && /--cwd is required/.test(err.message),
	);
	await assert.rejects(
		startAuto({ cwd: fixtureDir("empty"), objective: "" }),
		(err) => err instanceof AutoRefusal && /objective or --plan/.test(err.message),
	);
});

test("an objective is not required when --plan starts the chain at gate", async () => {
	const record = [];
	const planPath = path.join(HOME, PLAN_FILE);
	mkdirSync(path.dirname(planPath), { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const report = await startAuto({
		cwd: fixtureDir("planless"),
		planPath,
		runStage: fakeRunner(
			{
				gate: (ctx) => {
					assert.equal(ctx.planPath, planPath);
					return { ok: true, verdict: "PASS" };
				},
				execute: { ok: true },
				lens: { ok: true, verdict: "OKAY" },
			},
			record,
		),
	});
	assert.deepEqual(
		record.map((r) => r.stage),
		["gate", "execute", "lens"],
	);
	assert.equal(report.ok, true);
});

test("refusals name a missing or non-absolute plan file", async () => {
	await assert.rejects(
		startAuto({ ...BASE_OPTIONS(), planPath: "relative/plan.md" }),
		(err) => err instanceof AutoRefusal && /absolute/.test(err.message),
	);
	await assert.rejects(
		startAuto({ ...BASE_OPTIONS(), planPath: path.join(HOME, "nope.md") }),
		(err) => err instanceof AutoRefusal && /plan file not found/.test(err.message),
	);
});

// ---------------------------------------------------------------------------
// Default-runner legs. The gate/lens legs point TORUS_ROOT at a stub
// launcher so the root one-shot spawn contract runs against a controlled
// child; the plan leg uses the real repo launcher path with the fake engine.
// ---------------------------------------------------------------------------

/** A stub torus launcher: reacts to the prompt, writes the stage signal. */
function stubLauncher(_dir, body) {
	const stubRoot = mkdtempSync(path.join(tmpdir(), "torus-auto-stubroot-"));
	mkdirSync(path.join(stubRoot, "runtime", "bin"), { recursive: true });
	const launcher = path.join(stubRoot, "runtime", "bin", "torus.mjs");
	writeFileSync(launcher, `#!/usr/bin/env node\n${body}\n`, "utf8");
	chmodSync(launcher, 0o755);
	return { stubRoot, launcher };
}

/** Poll until the pid is gone; the pid-liveness assert for killed stubs. */
async function assertChildDead(pid) {
	assert.ok(Number.isInteger(pid) && pid > 0, "the stub must have recorded its pid");
	for (let i = 0; i < 100; i += 1) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.ok(false, "the one-shot child must be killed, not left running");
}

function withStubRoot(stubRoot, fn) {
	const prev = process.env.TORUS_ROOT;
	process.env.TORUS_ROOT = stubRoot;
	return Promise.resolve(fn()).finally(() => {
		if (prev === undefined) delete process.env.TORUS_ROOT;
		else process.env.TORUS_ROOT = prev;
	});
}

test("gate polls the machine signal: GATE PASS passes, GATE BLOCKED fails named", async () => {
	// A fresh fixture per case: the gate report must never leak a stale
	// verdict from the previous case into the next poll.
	const writeGate = (verdict) => `
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
const gateDir = path.join(process.env.TORUS_STATE_DIR, "plans", "gates");
mkdirSync(gateDir, { recursive: true });
writeFileSync(path.join(gateDir, stem + ".gate.md"), ${JSON.stringify(verdict)} + "\\n");
`;
	for (const [verdict, expectedOk, expectedError] of [
		["GATE PASS", true, undefined],
		["GATE BLOCKED", false, "gate-blocked"],
	]) {
		const fixture = fixtureDir("gate");
		const stateDir = projectStateDir();
		const plansDir = path.join(stateDir, "plans");
		const planPath = path.join(plansDir, "2026-01-01-gate-plan.md");
		mkdirSync(plansDir, { recursive: true });
		writeFileSync(planPath, "# Plan\n");
		const { stubRoot } = stubLauncher(path.join(HOME, "stub"), writeGate(verdict));
		await withStubRoot(stubRoot, async () => {
			process.env.TORUS_STATE_DIR = stateDir;
			const runner = defaultStageRunner(stateDir);
			const result = await runner("gate", {
				objective: "x",
				cwd: fixture,
				invocationDir: process.cwd(),
				stateDir,
				stageTimeoutMs: 15_000,
				skills: [],
				planPath,
				planStem: "2026-01-01-gate-plan",
				abort: () => {},
			});
			assert.equal(result.ok, expectedOk, JSON.stringify(result));
			assert.equal(result.verdict, verdict === "GATE PASS" ? "PASS" : "BLOCKED");
			assert.equal(result.error, expectedError);
			assert.equal(result.artifact, path.join(plansDir, "gates", "2026-01-01-gate-plan.gate.md"));
		});
		rmSync(stubRoot, { recursive: true, force: true });
		rmSync(path.join(HOME, "state"), { recursive: true, force: true });
	}
});

test("gate resolution reads the recorded verdict from the record file", async () => {
	// The conductor's torus_verdict marker on the gate-stage record is the
	// primary signal: the stub records BLOCKED and writes a report with no
	// GATE line, so only the record can produce the verdict.
	const fixture = fixtureDir("gate-record");
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-record-plan.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const body = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
const gateDir = path.join(process.env.TORUS_STATE_DIR, "plans", "gates");
mkdirSync(gateDir, { recursive: true });
appendFileSync(process.env.TORUS_RUN_LOG, '<torus:verdict value="BLOCKED" ts="2026-01-01T00:00:00.000Z"/>\\n');
writeFileSync(path.join(gateDir, stem + ".gate.md"), "lenses converged; triage recorded; no GATE line\\n");
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	await withStubRoot(stubRoot, async () => {
		process.env.TORUS_STATE_DIR = stateDir;
		const runner = defaultStageRunner(stateDir);
		const result = await runner("gate", {
			objective: "x",
			cwd: fixture,
			invocationDir: process.cwd(),
			stateDir,
			stageTimeoutMs: 15_000,
			skills: [],
			planPath,
			planStem: "2026-01-01-record-plan",
			abort: () => {},
		});
		assert.equal(result.ok, false, JSON.stringify(result));
		assert.equal(result.error, "gate-blocked");
		assert.equal(result.verdict, "BLOCKED");
		assert.equal(result.artifact, path.join(plansDir, "gates", "2026-01-01-record-plan.gate.md"));
	});
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});

test("gate resolution falls back to the report ending line", async () => {
	// A record file with no marker (prose only, what a conductor without
	// the verdict tool leaves behind) must not block the report line: the
	// report's ending GATE BLOCKED resolves the stage.
	const fixture = fixtureDir("gate-report-fallback");
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-fallback-plan.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const body = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
const gateDir = path.join(process.env.TORUS_STATE_DIR, "plans", "gates");
mkdirSync(gateDir, { recursive: true });
appendFileSync(process.env.TORUS_RUN_LOG, "  conductor prose without a marker\\n");
writeFileSync(path.join(gateDir, stem + ".gate.md"), "...review prose...\\nGATE BLOCKED\\n");
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	await withStubRoot(stubRoot, async () => {
		process.env.TORUS_STATE_DIR = stateDir;
		const runner = defaultStageRunner(stateDir);
		const result = await runner("gate", {
			objective: "x",
			cwd: fixture,
			invocationDir: process.cwd(),
			stateDir,
			stageTimeoutMs: 15_000,
			skills: [],
			planPath,
			planStem: "2026-01-01-fallback-plan",
			abort: () => {},
		});
		assert.equal(result.ok, false, JSON.stringify(result));
		assert.equal(result.error, "gate-blocked");
		assert.equal(result.verdict, "BLOCKED");
		assert.equal(result.artifact, path.join(plansDir, "gates", "2026-01-01-fallback-plan.gate.md"));
	});
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});

test("the lens one-shot does not inherit an ambient TORUS_RUN_LOG", async () => {
	// Lens and execute pass no runLog, so spawnOneShot's else-branch must strip
	// the parent's ambient value: a verdict call from such a one-shot would
	// otherwise land on a foreign record. The gate stage's positive case (the
	// child DOES see the designated record) is pinned by the gate-record test
	// above, whose stub appends to process.env.TORUS_RUN_LOG.
	const fixture = fixtureDir("lens-env");
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-lens-plan.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const dumpFile = path.join(HOME, "lens-env-dump.json");
	const ambientRecord = path.join(HOME, "ambient-record.log");
	writeFileSync(ambientRecord, "");
	process.env.TORUS_RUN_LOG = ambientRecord;
	let stubRoot;
	try {
		const body = `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(dumpFile)}, JSON.stringify({ runLog: process.env.TORUS_RUN_LOG ?? null }) + "\\n");
console.log("review prose");
console.log("VERDICT: OKAY");
`;
		({ stubRoot } = stubLauncher(path.join(HOME, "stub"), body));
		await withStubRoot(stubRoot, async () => {
			process.env.TORUS_STATE_DIR = stateDir;
			const runner = defaultStageRunner(stateDir);
			const result = await runner("lens", {
				objective: "x",
				cwd: fixture,
				invocationDir: process.cwd(),
				stateDir,
				stageTimeoutMs: 15_000,
				skills: [],
				planPath,
				planStem: "2026-01-01-lens-plan",
				abort: () => {},
			});
			assert.equal(result.ok, true, JSON.stringify(result));
			const dump = JSON.parse(readFileSync(dumpFile, "utf8"));
			assert.equal(
				dump.runLog,
				null,
				"the lens one-shot must not inherit the parent's TORUS_RUN_LOG",
			);
		});
	} finally {
		delete process.env.TORUS_RUN_LOG;
	}
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(dumpFile, { force: true });
	rmSync(ambientRecord, { force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});

test("gate resolves from the record alone within the exit grace window", async () => {
	// A conductor that stops between the two writes (record, report) leaves the
	// record as the last word: after the child exits, the resolution skips the
	// report-freshness cross-check for the grace window instead of failing
	// named or burning the stage timeout. No report file exists in this case.
	// The stub pre-creates the gates dir — the precondition the real
	// conductor's recordVerdict guarantees (unit-pinned in
	// tests/verdict-tool.test.mjs) — because the stub appends directly.
	const fixture = fixtureDir("gate-grace");
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-grace-plan.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const body = `
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
mkdirSync(path.join(process.env.TORUS_STATE_DIR, "plans", "gates"), { recursive: true });
appendFileSync(process.env.TORUS_RUN_LOG, '<torus:verdict value="BLOCKED" ts="2026-01-01T00:00:00.000Z"/>\\n');
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	await withStubRoot(stubRoot, async () => {
		process.env.TORUS_STATE_DIR = stateDir;
		const runner = defaultStageRunner(stateDir);
		const result = await runner("gate", {
			objective: "x",
			cwd: fixture,
			invocationDir: process.cwd(),
			stateDir,
			stageTimeoutMs: 15_000,
			skills: [],
			planPath,
			planStem: "2026-01-01-grace-plan",
			abort: () => {},
		});
		assert.equal(result.ok, false, JSON.stringify(result));
		assert.equal(result.verdict, "BLOCKED");
		assert.equal(
			result.error,
			"gate-blocked",
			"the grace window must resolve the record, not stage-timeout",
		);
		assert.equal(result.artifact, path.join(plansDir, "gates", "2026-01-01-grace-plan.gate.md"));
	});
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});

test("lens accepts four typed OKAY rows, waits past three, and rejects a typed REJECT row", async () => {
	// A fresh fixture per case: ledger rows from the previous case must not
	// count toward the next acceptance.
	const appendRows = (rows) => `
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
const workDir = path.join(process.env.TORUS_STATE_DIR, "work");
mkdirSync(workDir, { recursive: true });
const ledger = path.join(workDir, stem + ".ledger.jsonl");
appendFileSync(ledger, ${JSON.stringify(rows)}.map(r => JSON.stringify(r)).join("\\n") + "\\n");
`;
	const okRows = ["security", "correctness", "test coverage", "conformance"].map((lens, index) => ({
		event: "verified",
		verdict: "OKAY",
		lens,
		round: index + 1,
	}));
	const cases = [
		[okRows, true, undefined, "OKAY"],
		// Three lenses' verdicts are one short of a round: the stage waits for
		// the fourth and fails named when the child exits without it.
		[okRows.slice(0, 3), false, "lens-verdict-missing", undefined],
		[
			{ event: "verified", verdict: "REJECT", lens: "conformance", round: 1 },
			false,
			"lens-reject",
			"REJECT",
		],
	];
	for (const [rows, expectedOk, expectedError, expectedVerdict] of cases) {
		const fixture = fixtureDir("lens");
		const stateDir = projectStateDir();
		const plansDir = path.join(stateDir, "plans");
		const planPath = path.join(plansDir, "2026-01-01-lens-plan.md");
		mkdirSync(plansDir, { recursive: true });
		writeFileSync(planPath, "# Plan\n");
		const { stubRoot } = stubLauncher(path.join(HOME, "stub"), appendRows([rows].flat()));
		await withStubRoot(stubRoot, async () => {
			process.env.TORUS_STATE_DIR = stateDir;
			const runner = defaultStageRunner(stateDir);
			const result = await runner("lens", {
				objective: "x",
				cwd: fixture,
				invocationDir: process.cwd(),
				stateDir,
				stageTimeoutMs: 15_000,
				skills: [],
				planPath,
				planStem: "2026-01-01-lens-plan",
				abort: () => {},
			});
			assert.equal(result.ok, expectedOk, JSON.stringify(result));
			assert.equal(result.error, expectedError);
			assert.equal(result.verdict, expectedVerdict);
		});
		rmSync(stubRoot, { recursive: true, force: true });
		rmSync(path.join(HOME, "state"), { recursive: true, force: true });
	}
});

test("lens falls back to the one-shot's final VERDICT line when the ledger stays empty", async () => {
	const fixture = fixtureDir("lens-stdout");
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-lens-plan.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const body = `
console.log("...review prose...");
console.log("VERDICT: OKAY");
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	await withStubRoot(stubRoot, async () => {
		process.env.TORUS_STATE_DIR = stateDir;
		const runner = defaultStageRunner(stateDir);
		const result = await runner("lens", {
			objective: "x",
			cwd: fixture,
			invocationDir: process.cwd(),
			stateDir,
			stageTimeoutMs: 15_000,
			skills: [],
			planPath,
			planStem: "2026-01-01-lens-plan",
			abort: () => {},
		});
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.equal(result.verdict, "OKAY");
	});
	rmSync(stubRoot, { recursive: true, force: true });
});

test("lens resolution is unchanged: ledger-first with the stdout grep as the fallback", async () => {
	// Regression pin for the resolution order: a typed ledger REJECT wins
	// over a stdout VERDICT: OKAY line, and the stdout grep fires only when
	// the ledger carries no rows. A future reorder fails here.
	const rejectRowThenOkay = `
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
console.log("VERDICT: OKAY");
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
const workDir = path.join(process.env.TORUS_STATE_DIR, "work");
mkdirSync(workDir, { recursive: true });
const ledger = path.join(workDir, stem + ".ledger.jsonl");
appendFileSync(ledger, JSON.stringify({ event: "verified", verdict: "REJECT", lens: "conformance", round: 1 }) + "\\n");
`;
	const okayOnly = `
console.log("...review prose...");
console.log("VERDICT: OKAY");
`;
	for (const [body, expectedOk, expectedError, expectedVerdict, artifactSuffix] of [
		[rejectRowThenOkay, false, "lens-reject", "REJECT", ".ledger.jsonl"],
		[okayOnly, true, undefined, "OKAY", "stdout.jsonl"],
	]) {
		const fixture = fixtureDir("lens-order");
		const stateDir = projectStateDir();
		const plansDir = path.join(stateDir, "plans");
		const planPath = path.join(plansDir, "2026-01-01-lens-order.md");
		mkdirSync(plansDir, { recursive: true });
		writeFileSync(planPath, "# Plan\n");
		const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
		await withStubRoot(stubRoot, async () => {
			process.env.TORUS_STATE_DIR = stateDir;
			const runner = defaultStageRunner(stateDir);
			const result = await runner("lens", {
				objective: "x",
				cwd: fixture,
				invocationDir: process.cwd(),
				stateDir,
				stageTimeoutMs: 15_000,
				skills: [],
				planPath,
				planStem: "2026-01-01-lens-order",
				abort: () => {},
			});
			assert.equal(result.ok, expectedOk, JSON.stringify(result));
			assert.equal(result.error, expectedError);
			assert.equal(result.verdict, expectedVerdict);
			assert.ok(
				String(result.artifact).endsWith(artifactSuffix),
				`the artifact must name the ${artifactSuffix} signal: ${result.artifact}`,
			);
		});
		rmSync(stubRoot, { recursive: true, force: true });
		rmSync(path.join(HOME, "state"), { recursive: true, force: true });
	}
});

test("unknown skills fail a one-shot stage named before any spawn", async () => {
	// resolveSkillPaths refuses an unknown name driver-side, before the
	// launcher child is ever spawned: the argv dump must stay empty.
	freshArgsDir();
	const fixture = fixtureDir("skills");
	const stateDir = projectStateDir();
	const runner = defaultStageRunner(stateDir);
	const result = await runner("gate", {
		objective: "x",
		cwd: fixture,
		invocationDir: process.cwd(),
		stateDir,
		stageTimeoutMs: 5_000,
		skills: ["no-such-skill"],
		planPath: path.join(stateDir, "plans", "2026-01-01-skill-plan.md"),
		planStem: "2026-01-01-skill-plan",
		abort: () => {},
	});
	assert.equal(result.ok, false);
	assert.match(result.error, /unknown-skill/);
	assert.equal(
		readdirSync(ARGS_DIR).length,
		0,
		"the refusal must happen before any engine spawn (empty argv dump)",
	);
});

// Contract: the plan task text carries the ABSOLUTE driver-state plans
// path (the file the driver polls), never a $TORUS_STATE_DIR literal — a
// literal would make the child resolve its own (re-pinned) state root and
// write the plan where the driver never looks.
test("the plan task names the absolute driver-state plans path, not a $TORUS_STATE_DIR literal", () => {
	const stateDir = projectStateDir();
	const task = composePlanTask("fix the flaky test", stateDir, "");
	assert.ok(
		task.includes(`${path.join(stateDir, "plans")}/<yyyy-mm-dd>-<slug>.md`),
		`task must carry the absolute plans path: ${task}`,
	);
	assert.doesNotMatch(task, /\$TORUS_STATE_DIR/);
});

// Contract: the gate prompt bounds the conductor to unattended operation
// (no user to answer questions) and names the ABSOLUTE gate report path —
// the file the driver polls — never a $TORUS_STATE_DIR literal.
test("the gate prompt carries the no-questions directive and the absolute gate-report path", () => {
	const stateDir = projectStateDir();
	const planPath = path.join(stateDir, "plans", "2026-01-01-gate-plan.md");
	const prompt = composeGateTask(planPath, stateDir);
	assert.match(prompt, /UNATTENDED one-shot run: there is no user to answer questions/);
	assert.ok(
		prompt.includes(
			`${path.join(stateDir, "plans", "gates", "2026-01-01-gate-plan.gate.md")} (absolute path)`,
		),
		`prompt must carry the absolute gate-report path: ${prompt}`,
	);
	assert.doesNotMatch(prompt, /\$TORUS_STATE_DIR/);
});

test("composeGateTask instructs the conductor to record the verdict", () => {
	const stateDir = projectStateDir();
	const planPath = path.join(stateDir, "plans", "2026-01-01-gate-plan.md");
	const prompt = composeGateTask(planPath, stateDir);
	assert.match(
		prompt,
		/BEFORE writing the report, record the final gate verdict through the torus_verdict tool with PASS or BLOCKED/,
		"the conductor must be ordered to record the verdict before landing the report",
	);
	assert.match(
		prompt,
		/The report must still end with GATE PASS or GATE BLOCKED\./,
		"the report ending line must stay required",
	);
});

// Contract: the execute one-shot prompt loads the torus-execute skill (the
// `/skill:` line comes first, so the launcher expands it), then carries the
// bind-first task verbatim (the unattended driver gates the stage on the work
// state file flipping to complete, so the session's first action must be
// work_start, and work_complete is what flips the signal), then the
// unattended paragraph naming the driven checkout's absolute path.
test("the execute one-shot prompt leads with the skill line, carries the bind-first directive, and names the driven checkout", () => {
	const planPath = path.join(projectStateDir(), "plans", "2026-01-01-execute-plan.md");
	const drivenCwd = path.join(tmpdir(), "driven-clone");
	const prompt = composeExecuteOneShotTask(planPath, drivenCwd);
	assert.ok(
		prompt.startsWith(`/skill:torus-execute ${planPath}\n\n`),
		`skill line first: ${prompt}`,
	);
	assert.match(prompt, /\n\nYour FIRST tool action MUST be work_start\(/);
	assert.ok(prompt.includes(planPath), `prompt must carry the absolute plan path: ${prompt}`);
	assert.match(prompt, /Do not read, verify, or implement anything before work_start succeeds/);
	assert.match(prompt, /call work_complete/);
	assert.match(prompt, /the stage is not done until it succeeds\.\n\n/);
	const unattended = prompt.slice(prompt.lastIndexOf("\n\n") + 2);
	assert.ok(
		unattended.startsWith(
			"This is an UNATTENDED one-shot run: there is no user to answer questions",
		),
		`unattended paragraph last: ${unattended}`,
	);
	assert.ok(
		unattended.includes(`The driven checkout is ${drivenCwd}, an absolute path`),
		unattended,
	);
	assert.match(unattended, /pass it as `repoPath` to every worktree tool call/);
	assert.match(unattended, /run the wave gate there/);
});

// Integration leg: one real delegation end-to-end through runDelegation with
// the fake engine (it records argv and settles immediately) and the driver's
// plan-artifact poll. Honest shortcut documented: the plan file is planted by
// the test after the engine spawn is observed — a real plan child would write
// it from the directive task; this leg proves the delegation + poll wiring,
// the unit tests above prove the stage logic.
test("plan stage drives a real delegation and polls for the new plan artifact", async () => {
	freshArgsDir();
	const fixture = fixtureDir("plan");
	const stateDir = projectStateDir();
	process.env.TORUS_STATE_DIR = stateDir;
	const plansDir = path.join(stateDir, "plans");
	mkdirSync(plansDir, { recursive: true });
	const runner = defaultStageRunner(stateDir);
	const ctx = {
		objective: "document the fixture file's purpose",
		cwd: fixture,
		invocationDir: process.cwd(),
		stateDir,
		stageTimeoutMs: 30_000,
		skills: [],
		planStem: "",
		abort: () => {},
	};
	const pending = runner("plan", ctx);
	// Wait for the engine spawn, then plant the plan file as the artifact.
	let spawned = false;
	for (let i = 0; i < 500 && !spawned; i += 1) {
		spawned = readdirSync(ARGS_DIR).length > 0;
		if (!spawned) await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.ok(spawned, "fake engine must have been spawned");
	await new Promise((resolve) => setTimeout(resolve, 50));
	const planFile = path.join(plansDir, "2026-01-01-fixture-plan.md");
	writeFileSync(planFile, "# Plan — fixture\n");
	const result = await pending;
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.artifact, planFile);
	// The rpc attempt dies on the fake engine and the JSON fallback spawns
	// again; every argv dump combined must show the json-mode one-shot with
	// the composed directive task reaching the engine.
	const argvDumps = readdirSync(ARGS_DIR).map((f) => readFileSync(path.join(ARGS_DIR, f), "utf8"));
	const joined = argvDumps.join("\n");
	assert.match(joined, /--mode\njson/);
	assert.match(joined, /torus-spec\/SKILL\.md/);
	assert.match(joined, /planning only/);
	assert.doesNotMatch(joined, /Task: \/skill:/);
	// The composed task must name the ABSOLUTE driver-state plans path, so
	// the child writes the exact file the driver polls regardless of its
	// own environment — never a $TORUS_STATE_DIR literal.
	assert.ok(
		joined.includes(path.join(plansDir, "<yyyy-mm-dd>-<slug>.md")),
		`task must carry the absolute plans path under ${plansDir}`,
	);
	assert.doesNotMatch(joined, /\$TORUS_STATE_DIR\/plans/);
	assert.match(
		joined,
		/--append-system-prompt\n\/tmp\/torus-builder-/,
		"the child runs the builder agent's system prompt",
	);
});

// Failure leg: the delegation settles ok but no plan file ever appears —
// the stage must fail named as soon as the settle grace expires, not spin
// silently to the stage timeout.
test("a settled delegation without a plan artifact fails named before the stage timeout", async () => {
	freshArgsDir();
	const fixture = fixtureDir("plan-missing");
	const stateDir = projectStateDir();
	process.env.TORUS_STATE_DIR = stateDir;
	mkdirSync(path.join(stateDir, "plans"), { recursive: true });
	const runner = defaultStageRunner(stateDir);
	const ctx = {
		objective: "document the fixture file's purpose",
		cwd: fixture,
		invocationDir: process.cwd(),
		stateDir,
		stageTimeoutMs: 60_000,
		planSettleGraceMs: 300,
		skills: [],
		planStem: "",
		abort: () => {},
	};
	const started = Date.now();
	const result = await runner("plan", ctx);
	const durationMs = Date.now() - started;
	assert.equal(result.ok, false);
	assert.equal(result.error, "plan-artifact-missing");
	assert.ok(
		durationMs < 10_000,
		`settled-without-artifact must fail well under the 60s timeout, took ${durationMs}ms`,
	);
});

test("runAutoCli refuses parse errors with exit 2 (unknown flag, missing value, bad timeout)", async () => {
	// Parse refusals must take the same exit-2 path as startup refusals,
	// not escape runAutoCli and exit 1 from the launcher's catch.
	assert.equal(await runAutoCli(["objective", "--bogus"]), 2);
	assert.equal(await runAutoCli(["objective", "--cwd"]), 2);
	assert.equal(
		await runAutoCli(["objective", "--cwd", fixtureDir("cli-refusal"), "--stage-timeout-ms", "0"]),
		2,
	);
});

test("the launcher exits 2 on a parse refusal", () => {
	const run = spawnSync(
		process.execPath,
		[path.join(REPO_ROOT, "runtime", "bin", "torus.mjs"), "auto", "objective", "--bogus"],
		{ encoding: "utf8", env: { ...process.env, TORUS_ROOT: REPO_ROOT } },
	);
	assert.equal(run.status, 2, `stdout=${run.stdout} stderr=${run.stderr}`);
	assert.match(run.stderr, /unknown flag: --bogus/);
	// The refusal carries the full AUTO_USAGE flag table: the --pr and
	// --pr-title rows must appear alongside the rest or the CLI's only
	// user-facing route to those flags is undocumented on failure.
	assert.match(run.stderr, /^ {2}--pr\s+open a PR from the executed work \(after lens passes\)$/m);
	assert.match(run.stderr, /^ {2}--pr-title <t>\s+PR title override/m);
});

test("runAutoCli refuses a missing --cwd with exit 2 and names the flag", async () => {
	const code = await runAutoCli(["just an objective"]);
	assert.equal(code, 2);
});

test("a stale gate report is ignored: the poll waits for the fresh verdict", async () => {
	// The previous run's verdict sits in the gate file before the stage
	// starts; the stub writes its FRESH report only after a tick. The
	// poll must refuse the stale mtime and accept the fresh write.
	const fixture = fixtureDir("gate-stale-fresh");
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-stale-plan.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const gateFile = path.join(plansDir, "gates", "2026-01-01-stale-plan.gate.md");
	mkdirSync(path.dirname(gateFile), { recursive: true });
	writeFileSync(gateFile, "GATE BLOCKED\n");
	const body = `
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
const gateDir = path.join(process.env.TORUS_STATE_DIR, "plans", "gates");
mkdirSync(gateDir, { recursive: true });
await new Promise((resolve) => setTimeout(resolve, 400));
writeFileSync(path.join(gateDir, stem + ".gate.md"), "GATE PASS\\n");
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	await withStubRoot(stubRoot, async () => {
		process.env.TORUS_STATE_DIR = stateDir;
		const runner = defaultStageRunner(stateDir);
		const result = await runner("gate", {
			objective: "x",
			cwd: fixture,
			invocationDir: process.cwd(),
			stateDir,
			stageTimeoutMs: 10_000,
			skills: [],
			planPath,
			planStem: "2026-01-01-stale-plan",
			abort: () => {},
		});
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.equal(result.verdict, "PASS", "the fresh verdict must win over the stale one");
	});
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});

test("a never-refreshing stale gate report times out named and kills the one-shot child", async () => {
	const fixture = fixtureDir("gate-stale-dead");
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-stale-plan.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const gateFile = path.join(plansDir, "gates", "2026-01-01-stale-plan.gate.md");
	mkdirSync(path.dirname(gateFile), { recursive: true });
	writeFileSync(gateFile, "GATE PASS\n");
	// The child records its pid and never writes anything: the stage must
	// fail named on the body-side deadline AND kill the child (no orphan).
	const body = `
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const pidDir = process.env.TORUS_STATE_DIR;
mkdirSync(pidDir, { recursive: true });
writeFileSync(path.join(pidDir, "stub-pid.txt"), String(process.pid));
setInterval(() => {}, 1_000);
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	await withStubRoot(stubRoot, async () => {
		process.env.TORUS_STATE_DIR = stateDir;
		const runner = defaultStageRunner(stateDir);
		const result = await runner("gate", {
			objective: "x",
			cwd: fixture,
			invocationDir: process.cwd(),
			stateDir,
			stageTimeoutMs: 800,
			skills: [],
			planPath,
			planStem: "2026-01-01-stale-plan",
			abort: () => {},
		});
		assert.equal(result.ok, false, JSON.stringify(result));
		assert.equal(result.error, "stage-timeout");
		const pid = Number(readFileSync(path.join(stateDir, "stub-pid.txt"), "utf8").trim());
		assert.ok(Number.isInteger(pid) && pid > 0, "the stub must have recorded its pid");
		let dead = false;
		for (let i = 0; i < 100 && !dead; i += 1) {
			try {
				process.kill(pid, 0);
			} catch {
				dead = true;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.ok(dead, "the one-shot child must be killed, not left running");
	});
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});

test("gate kills the one-shot on the first fresh verdict: an intermediate BLOCKED report must not be overwritten by a live child", async () => {
	// The empirical race: the conductor writes an INTERMEDIATE report
	// (GATE BLOCKED), the poll resolves the stage on it, and the still-
	// running convergence loop later overwrites the report with a
	// different verdict. The stage must kill the child when it resolves,
	// so the on-disk artifact stays coherent with the recorded outcome.
	const fixture = fixtureDir("gate-intermediate");
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-inter-plan.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const body = `
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const stateDir = process.env.TORUS_STATE_DIR;
mkdirSync(stateDir, { recursive: true });
writeFileSync(path.join(stateDir, "stub-pid.txt"), String(process.pid));
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
const gateDir = path.join(stateDir, "plans", "gates");
mkdirSync(gateDir, { recursive: true });
const gateFile = path.join(gateDir, stem + ".gate.md");
writeFileSync(gateFile, "GATE BLOCKED\\n");
setTimeout(() => { writeFileSync(gateFile, "GATE PASS\\n"); }, 2_000);
setInterval(() => {}, 1_000);
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	await withStubRoot(stubRoot, async () => {
		process.env.TORUS_STATE_DIR = stateDir;
		const runner = defaultStageRunner(stateDir);
		const result = await runner("gate", {
			objective: "x",
			cwd: fixture,
			invocationDir: process.cwd(),
			stateDir,
			stageTimeoutMs: 10_000,
			skills: [],
			planPath,
			planStem: "2026-01-01-inter-plan",
			abort: () => {},
		});
		assert.equal(result.ok, false, JSON.stringify(result));
		assert.equal(result.error, "gate-blocked");
		assert.equal(result.verdict, "BLOCKED");
		const pid = Number(readFileSync(path.join(stateDir, "stub-pid.txt"), "utf8").trim());
		await assertChildDead(pid);
		const onDisk = readFileSync(
			path.join(plansDir, "gates", "2026-01-01-inter-plan.gate.md"),
			"utf8",
		);
		assert.ok(onDisk.includes("GATE BLOCKED"), "the recorded verdict must stay on disk");
		assert.ok(!onDisk.includes("GATE PASS"), "a dead child must not overwrite the report");
	});
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});

test("lens kills the one-shot on the first fresh verdict: no rows land after the stage resolves", {
	timeout: 15_000,
}, async () => {
	// Same-shape race for the lens poll: four OKAY rows resolve the stage;
	// a still-running child appending a later REJECT row would contradict
	// the recorded outcome. The kill must prevent it.
	const fixture = fixtureDir("lens-intermediate");
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-inter-lens.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const body = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const stateDir = process.env.TORUS_STATE_DIR;
mkdirSync(stateDir, { recursive: true });
writeFileSync(path.join(stateDir, "stub-pid.txt"), String(process.pid));
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
const workDir = path.join(stateDir, "work");
mkdirSync(workDir, { recursive: true });
const ledger = path.join(workDir, stem + ".ledger.jsonl");
const okay = (round) => JSON.stringify({ event: "verified", verdict: "OKAY", lens: "l" + round, round });
appendFileSync(ledger, [1, 2, 3, 4].map(okay).join("\\n") + "\\n");
setTimeout(() => {
	appendFileSync(ledger, JSON.stringify({ event: "verified", verdict: "REJECT", lens: "late", round: 5 }) + "\\n");
}, 2_000);
setInterval(() => {}, 1_000);
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	await withStubRoot(stubRoot, async () => {
		process.env.TORUS_STATE_DIR = stateDir;
		const runner = defaultStageRunner(stateDir);
		const result = await runner("lens", {
			objective: "x",
			cwd: fixture,
			invocationDir: process.cwd(),
			stateDir,
			stageTimeoutMs: 10_000,
			skills: [],
			planPath,
			planStem: "2026-01-01-inter-lens",
			abort: () => {},
		});
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.equal(result.verdict, "OKAY");
		const pid = Number(readFileSync(path.join(stateDir, "stub-pid.txt"), "utf8").trim());
		await assertChildDead(pid);
		const ledgerText = readFileSync(
			path.join(stateDir, "work", "2026-01-01-inter-lens.ledger.jsonl"),
			"utf8",
		);
		assert.ok(!ledgerText.includes("REJECT"), "a dead child must not append rows after resolution");
	});
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});

test("torus auto --help prints usage without touching the engine", () => {
	const run = spawnSync(
		process.execPath,
		[path.join(REPO_ROOT, "runtime", "bin", "torus.mjs"), "auto", "--help"],
		{ encoding: "utf8", env: { ...process.env, TORUS_ROOT: REPO_ROOT } },
	);
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /torus auto - unattended plan/);
	assert.match(run.stdout, /--cwd is REQUIRED/);
});

// Contract: the gate, execute and lens one-shot children spawn in the driver's
// invocation directory — a session's project anchor is its cwd, so the
// children must anchor to the project their coordination artifacts live
// in (spawned in the driven cwd instead, the foreign-state-key guard
// blocks the signal file and it lands where the driver never polls).
// The stub records its cwd on every spawn; every stage must record the
// test process's cwd, never the fixture.
test("gate, execute and lens one-shots spawn in the driver's invocation directory, not the driven cwd", async () => {
	const fixture = fixtureDir("one-shot-anchor");
	gitRepoOnMain(fixture);
	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	const planPath = path.join(plansDir, "2026-01-01-anchor-plan.md");
	mkdirSync(plansDir, { recursive: true });
	writeFileSync(planPath, "# Plan\n");
	const body = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const dir = path.join(process.env.TORUS_STATE_DIR, "cwd-records");
mkdirSync(dir, { recursive: true });
appendFileSync(path.join(dir, "cwd.txt"), process.cwd() + "\\n");
appendFileSync(path.join(dir, "argv.txt"), JSON.stringify(process.argv.slice(2)) + "\\n");
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
if (prompt.includes("torus-spec-review")) {
	const gateDir = path.join(process.env.TORUS_STATE_DIR, "plans", "gates");
	mkdirSync(gateDir, { recursive: true });
	writeFileSync(path.join(gateDir, stem + ".gate.md"), "GATE PASS\\n");
} else if (prompt.startsWith("/skill:torus-execute ")) {
	const workDir = path.join(process.env.TORUS_STATE_DIR, "work");
	mkdirSync(workDir, { recursive: true });
	writeFileSync(path.join(workDir, stem + ".json"), JSON.stringify({ status: "complete" }));
} else {
	console.log("VERDICT: OKAY");
}
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	await withStubRoot(stubRoot, async () => {
		process.env.TORUS_STATE_DIR = stateDir;
		const runner = defaultStageRunner(stateDir);
		const ctx = {
			objective: "x",
			cwd: fixture,
			invocationDir: process.cwd(),
			stateDir,
			stageTimeoutMs: 15_000,
			skills: [],
			planPath,
			planStem: "2026-01-01-anchor-plan",
			abort: () => {},
		};
		const gate = await runner("gate", ctx);
		assert.equal(gate.ok, true, JSON.stringify(gate));
		const execute = await runner("execute", ctx);
		assert.equal(execute.ok, true, JSON.stringify(execute));
		assert.equal(execute.artifact, path.join(stateDir, "work", "2026-01-01-anchor-plan.json"));
		const lens = await runner("lens", ctx);
		assert.equal(lens.ok, true, JSON.stringify(lens));
		const recorded = readFileSync(path.join(stateDir, "cwd-records", "cwd.txt"), "utf8")
			.trim()
			.split("\n");
		assert.equal(recorded.length, 3, "every one-shot spawn must record its cwd");
		for (const cwd of recorded) {
			assert.equal(cwd, process.cwd(), "the one-shot must anchor to the invocation directory");
			assert.notEqual(cwd, fixture, "the one-shot must not anchor to the driven cwd");
		}
		const argv = readFileSync(path.join(stateDir, "cwd-records", "argv.txt"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const executeArgv = argv.find((a) => a.at(-1)?.startsWith("/skill:torus-execute "));
		assert.ok(
			executeArgv,
			`the execute spawn must carry the skill prompt: ${JSON.stringify(argv)}`,
		);
		assert.deepEqual(executeArgv.slice(0, 4), ["-a", "--mode", "json", "-p"]);
		assert.equal(executeArgv.length, 5);
		assert.ok(executeArgv[4].includes(`The driven checkout is ${fixture}, an absolute path`));
	});
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});

// Contract: the execute stage spawns only against a driven checkout whose
// HEAD is `main`: its worktree tools merge into the primary checkout, and
// git refuses one branch in two worktrees. Another branch, a detached head,
// or no repository at all fails the stage named before any spawn (the stub
// launcher writes a marker if it ever runs).
test("execute fails named execute-not-on-main on another branch, a detached head, or no repository, before any spawn", async () => {
	const stateDir = projectStateDir();
	const planPath = path.join(stateDir, "plans", "2026-01-01-branch-plan.md");
	const body = `
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
mkdirSync(process.env.TORUS_STATE_DIR, { recursive: true });
writeFileSync(path.join(process.env.TORUS_STATE_DIR, "execute-spawned.txt"), "spawned\\n");
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
	const cases = [
		[
			"another branch",
			(fixture) => execFileSync("git", ["-C", fixture, "checkout", "-q", "-b", "feature"]),
			"execute-not-on-main (on feature)",
		],
		[
			"detached head",
			(fixture) => execFileSync("git", ["-C", fixture, "checkout", "-q", "--detach"]),
			"execute-not-on-main (on HEAD)",
		],
		["no repository", () => {}, "execute-not-on-main (not a git repository)"],
	];
	try {
		await withStubRoot(stubRoot, async () => {
			process.env.TORUS_STATE_DIR = stateDir;
			const runner = defaultStageRunner(stateDir);
			for (const [label, arrange, expectedError] of cases) {
				const fixture = fixtureDir(`execute-branch-${label.replace(/\s+/g, "-")}`);
				if (label !== "no repository") gitRepoOnMain(fixture);
				arrange(fixture);
				const result = await runner("execute", {
					objective: "x",
					cwd: fixture,
					invocationDir: process.cwd(),
					stateDir,
					stageTimeoutMs: 15_000,
					skills: [],
					planPath,
					planStem: "2026-01-01-branch-plan",
					abort: () => {},
				});
				assert.equal(result.ok, false, `${label}: ${JSON.stringify(result)}`);
				assert.equal(result.error, expectedError, label);
			}
			assert.equal(
				existsSync(path.join(stateDir, "execute-spawned.txt")),
				false,
				"nothing may spawn on a refused checkout",
			);
		});
	} finally {
		rmSync(stubRoot, { recursive: true, force: true });
		rmSync(path.join(HOME, "state"), { recursive: true, force: true });
	}
});

// Contract: an execute one-shot that exits leaves the work state file one
// read; anything short of "complete" (another status, or no file at all)
// fails the stage named execute-incomplete, carrying the exit code.
test("an execute one-shot that exits short of complete fails named execute-incomplete with the exit code", async () => {
	const cases = [
		['{ status: "active" }', 3, "execute-incomplete (exit 3)"],
		["null", 0, "execute-incomplete (exit 0)"],
	];
	for (const [workState, exitCode, expectedError] of cases) {
		const fixture = fixtureDir("execute-incomplete");
		gitRepoOnMain(fixture);
		const stateDir = projectStateDir();
		const planPath = path.join(stateDir, "plans", "2026-01-01-incomplete-plan.md");
		const body = `
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const workDir = path.join(process.env.TORUS_STATE_DIR, "work");
mkdirSync(workDir, { recursive: true });
const state = ${workState};
if (state) writeFileSync(path.join(workDir, "2026-01-01-incomplete-plan.json"), JSON.stringify(state));
process.exit(${exitCode});
`;
		const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);
		try {
			await withStubRoot(stubRoot, async () => {
				process.env.TORUS_STATE_DIR = stateDir;
				const runner = defaultStageRunner(stateDir);
				const result = await runner("execute", {
					objective: "x",
					cwd: fixture,
					invocationDir: process.cwd(),
					stateDir,
					stageTimeoutMs: 15_000,
					skills: [],
					planPath,
					planStem: "2026-01-01-incomplete-plan",
					abort: () => {},
				});
				assert.equal(result.ok, false, JSON.stringify(result));
				assert.equal(result.error, expectedError);
			});
		} finally {
			rmSync(stubRoot, { recursive: true, force: true });
			rmSync(path.join(HOME, "state"), { recursive: true, force: true });
		}
	}
});

test("a complete work state left by an earlier run does not pass the execute stage", async () => {
	const fixture = fixtureDir("execute-stale-complete");
	gitRepoOnMain(fixture);
	const stateDir = projectStateDir();
	const stem = "2026-01-01-stale-plan";
	const planPath = path.join(stateDir, "plans", `${stem}.md`);
	const workDir = path.join(stateDir, "work");
	mkdirSync(workDir, { recursive: true });
	const workFile = path.join(workDir, `${stem}.json`);
	writeFileSync(workFile, JSON.stringify({ status: "complete" }));
	const old = new Date(Date.now() - 60_000);
	utimesSync(workFile, old, old);
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), "process.exit(0);");
	try {
		await withStubRoot(stubRoot, async () => {
			process.env.TORUS_STATE_DIR = stateDir;
			const runner = defaultStageRunner(stateDir);
			const result = await runner("execute", {
				objective: "x",
				cwd: fixture,
				invocationDir: process.cwd(),
				stateDir,
				stageTimeoutMs: 15_000,
				skills: [],
				planPath,
				planStem: stem,
				abort: () => {},
			});
			assert.equal(result.ok, false, JSON.stringify(result));
			assert.equal(result.error, "execute-incomplete (exit 0)");
		});
	} finally {
		rmSync(stubRoot, { recursive: true, force: true });
		rmSync(path.join(HOME, "state"), { recursive: true, force: true });
	}
});

// Contract: both copies of the help text (the module's autoHelp and the
// launcher's, printed before the module loads) name execute among the root
// one-shots.
test("the help text in both copies names execute among the root one-shots", async () => {
	const sentence = "PLAN runs as a delegation; GATE, EXECUTE and LENS run as root one-shots";
	const chunks = [];
	const origWrite = process.stdout.write;
	try {
		process.stdout.write = (chunk) => {
			chunks.push(String(chunk));
			return true;
		};
		const code = await runAutoCli(["--help"]);
		assert.equal(code, 0);
	} finally {
		process.stdout.write = origWrite;
	}
	assert.ok(chunks.join("").includes(sentence), `module help: ${chunks.join("")}`);
	const launcher = readFileSync(path.join(REPO_ROOT, "runtime", "bin", "torus.mjs"), "utf8");
	assert.ok(launcher.includes(sentence), "launcher help copy");
	const run = spawnSync(
		process.execPath,
		[path.join(REPO_ROOT, "runtime", "bin", "torus.mjs"), "auto", "--help"],
		{ encoding: "utf8", env: { ...process.env, TORUS_ROOT: REPO_ROOT } },
	);
	assert.equal(run.status, 0, run.stderr);
	assert.ok(run.stdout.includes(sentence), `launcher help output: ${run.stdout}`);
});

// --- the PR stage: branch, push to a local bare remote, gh argv assert ---

test("a passing chain with pr config branches, pushes to the bare remote, and captures the gh pr create argv", async () => {
	const S = mkdtempSync(path.join(tmpdir(), "auto-pr-"));
	const fixture = path.join(S, "repo");
	const bare = path.join(S, "origin.git");
	mkdirSync(fixture, { recursive: true });
	execFileSync("git", ["init", "-q", "--bare", bare]);
	execFileSync("git", ["init", "-q", fixture]);
	writeFileSync(path.join(fixture, "fixture.txt"), "one\ntwo\n");
	execFileSync("git", ["-C", fixture, "add", "-A"]);
	execFileSync("git", [
		"-C",
		fixture,
		"-c",
		"user.email=t@x",
		"-c",
		"user.name=t",
		"commit",
		"-qm",
		"init",
	]);
	execFileSync("git", ["-C", fixture, "remote", "add", "origin", bare]);

	const ghDir = path.join(S, "ghbin");
	mkdirSync(ghDir, { recursive: true });
	const ghCaptured = path.join(S, "gh-args.txt");
	writeFileSync(
		path.join(ghDir, "gh"),
		`#!/bin/sh\necho "$@" >> ${ghCaptured}\necho https://fake/pr/1\n`,
	);
	chmodSync(path.join(ghDir, "gh"), 0o755);

	const planPath = path.join(S, "plans", "2026-01-01-pr-plan.md");
	mkdirSync(path.dirname(planPath), { recursive: true });
	writeFileSync(
		planPath,
		"# Plan: pr plan\n\n## Stopping condition\n\ndone.\n\n### Wave 1\n\n- [ ] 1. task\n  Acceptance: true\n\n### Final verification wave\n\n- [ ] F1. check\n",
	);

	const originalPath = process.env.PATH;
	process.env.PATH = [ghDir, originalPath].join(path.delimiter);
	try {
		const report = await startAuto({
			objective: "x",
			planPath,
			cwd: fixture,
			stageTimeoutMs: 5000,
			pr: {},
			runStage: async (stage) => ({ ok: true, artifact: stage === "plan" ? planPath : undefined }),
		});
		assert.equal(report.ok, true);
		assert.ok(report.pr?.ok, "pr stage ok");
		assert.ok((report.pr.url ?? "").startsWith("https://"), "pr url captured");
	} finally {
		process.env.PATH = originalPath;
	}
	const ghArgs = readFileSync(ghCaptured, "utf8");
	assert.ok(ghArgs.includes("pr") && ghArgs.includes("create"), "gh pr create captured");
	assert.ok(ghArgs.includes("--title"), "--title captured");
	assert.ok(ghArgs.includes("--body"), "--body captured");
	assert.ok(ghArgs.includes("--title Plan: pr plan"), "the plan's H1 is the default title");
	const pushed = execFileSync("git", ["--git-dir", bare, "branch", "--list"], { encoding: "utf8" });
	assert.ok(pushed.includes("torus/2026-01-01-pr-plan"), "branch pushed to the bare remote");
	const pushedCommits = execFileSync(
		"git",
		["--git-dir", bare, "rev-list", "--count", "torus/2026-01-01-pr-plan"],
		{ encoding: "utf8" },
	).trim();
	assert.equal(
		pushedCommits,
		"1",
		"the clean tree skips the commit: the branch carries only the fixture's init commit",
	);
});

test("the PR title resolves pr.title, then the plan H1, then the objective", async () => {
	const S = mkdtempSync(path.join(tmpdir(), "auto-pr-title-"));
	const fixture = path.join(S, "repo");
	const bare = path.join(S, "origin.git");
	mkdirSync(fixture, { recursive: true });
	execFileSync("git", ["init", "-q", "--bare", bare]);
	execFileSync("git", ["init", "-q", fixture]);
	execFileSync("git", [
		"-C",
		fixture,
		"-c",
		"user.email=t@x",
		"-c",
		"user.name=t",
		"commit",
		"--allow-empty",
		"-qm",
		"init",
	]);
	execFileSync("git", ["-C", fixture, "remote", "add", "origin", bare]);

	const ghDir = path.join(S, "ghbin");
	mkdirSync(ghDir, { recursive: true });
	const ghCaptured = path.join(S, "gh-args.txt");
	writeFileSync(
		path.join(ghDir, "gh"),
		`#!/bin/sh\necho "$@" >> ${ghCaptured}\necho https://fake/pr/1\n`,
	);
	chmodSync(path.join(ghDir, "gh"), 0o755);

	const h1Plan = path.join(S, "h1-plan.md");
	writeFileSync(h1Plan, "# Plan: h1 title\n\ndone.\n", "utf8");
	const noH1Plan = path.join(S, "no-h1-plan.md");
	writeFileSync(noH1Plan, "no heading here\n\ndone.\n", "utf8");

	const originalPath = process.env.PATH;
	process.env.PATH = [ghDir, originalPath].join(path.delimiter);
	try {
		const override = await startAuto({
			objective: "x",
			planPath: h1Plan,
			cwd: fixture,
			stageTimeoutMs: 5000,
			pr: { title: "Override wins" },
			runStage: async (stage) => ({ ok: true, artifact: stage === "plan" ? h1Plan : undefined }),
		});
		assert.equal(override.ok, true, JSON.stringify(override));
		const fallback = await startAuto({
			objective: "the objective fallback",
			planPath: noH1Plan,
			cwd: fixture,
			stageTimeoutMs: 5000,
			pr: {},
			runStage: async (stage) => ({ ok: true, artifact: stage === "plan" ? noH1Plan : undefined }),
		});
		assert.equal(fallback.ok, true, JSON.stringify(fallback));
	} finally {
		process.env.PATH = originalPath;
	}
	const ghArgs = readFileSync(ghCaptured, "utf8");
	// The --body value carries embedded newlines, so count invocations by
	// the subcommand pair instead of line count.
	assert.equal((ghArgs.match(/pr create/g) ?? []).length, 2, "both chains opened a PR");
	assert.ok(ghArgs.includes("--title Override wins"), "an explicit pr.title wins over the plan H1");
	assert.ok(
		ghArgs.includes("--title the objective fallback"),
		"an H1-less plan falls back to the objective as the title",
	);
});

test("without pr config the chain ends at lens and the report carries no pr field", async () => {
	const noConfigPlan = path.join(mkdtempSync(path.join(tmpdir(), "auto-pr-noconfig-")), "plan.md");
	writeFileSync(noConfigPlan, "# Plan\n\ndone.\n");
	const report = await startAuto({
		objective: "x",
		planPath: noConfigPlan,
		cwd: process.cwd(),
		stageTimeoutMs: 5000,
		runStage: async () => ({ ok: true }),
	});
	assert.equal(report.pr, undefined);
});

test("the PR stage fails named when the driven repo has no origin remote", async () => {
	const S = mkdtempSync(path.join(tmpdir(), "auto-pr-noorigin-"));
	const fixture = path.join(S, "repo");
	mkdirSync(fixture, { recursive: true });
	execFileSync("git", ["init", "-q", fixture]);
	const planPath = path.join(S, "plan.md");
	writeFileSync(planPath, "# Plan\n\ndone.\n");
	const report = await startAuto({
		objective: "x",
		planPath,
		cwd: fixture,
		stageTimeoutMs: 5000,
		pr: {},
		runStage: async () => ({ ok: true }),
	});
	assert.equal(report.ok, false);
	assert.ok((report.pr?.error ?? "").includes("no-origin-remote"));
});

// End-to-end CLI leg: the real chain through runAutoCli with the default
// stage runner — the gate, execute and lens one-shots against a stub
// launcher that writes the gate report and flips the work state file,
// the PR stage against a bare remote and a gh stub. Proves the --pr and
// --pr-title parse (the flags' only CLI route) populate pr AND that the PR
// stage consumes the parsed title.
test("runAutoCli parses --pr/--pr-title and the PR stage consumes the parsed title end-to-end", async () => {
	const S = mkdtempSync(path.join(tmpdir(), "auto-cli-pr-"));
	const fixture = path.join(S, "repo");
	const bare = path.join(S, "origin.git");
	execFileSync("git", ["init", "-q", "--bare", bare]);
	gitRepoOnMain(fixture);
	execFileSync("git", ["-C", fixture, "remote", "add", "origin", bare]);

	const ghDir = path.join(S, "ghbin");
	mkdirSync(ghDir, { recursive: true });
	const ghCaptured = path.join(S, "gh-args.txt");
	writeFileSync(
		path.join(ghDir, "gh"),
		`#!/bin/sh\necho "$@" >> ${ghCaptured}\necho https://fake/pr/1\n`,
	);
	chmodSync(path.join(ghDir, "gh"), 0o755);

	const stateDir = projectStateDir();
	const plansDir = path.join(stateDir, "plans");
	mkdirSync(plansDir, { recursive: true });
	const planPath = path.join(plansDir, "2026-01-01-cli-pr-plan.md");
	writeFileSync(planPath, "# Plan\n\ndone.\n", "utf8");

	// Gate writes its report; execute writes the work state file; lens lands
	// the stdout VERDICT fallback. Every stage runs through the stub launcher.
	const body = `
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const prompt = process.argv[process.argv.length - 1];
const planPath = prompt.split(/\\s+/)[1];
const stem = path.basename(planPath, ".md");
if (prompt.includes("torus-spec-review")) {
	const gateDir = path.join(process.env.TORUS_STATE_DIR, "plans", "gates");
	mkdirSync(gateDir, { recursive: true });
	writeFileSync(path.join(gateDir, stem + ".gate.md"), "GATE PASS\\n");
} else if (prompt.startsWith("/skill:torus-execute ")) {
	const workDir = path.join(process.env.TORUS_STATE_DIR, "work");
	mkdirSync(workDir, { recursive: true });
	writeFileSync(path.join(workDir, stem + ".json"), JSON.stringify({ status: "complete" }));
} else {
	console.log("VERDICT: OKAY");
}
`;
	const { stubRoot } = stubLauncher(path.join(HOME, "stub"), body);

	const originalPath = process.env.PATH;
	const chunks = [];
	const origWrite = process.stdout.write;
	try {
		process.env.PATH = [ghDir, originalPath].join(path.delimiter);
		process.stdout.write = (chunk) => {
			chunks.push(String(chunk));
			return true;
		};
		const code = await withStubRoot(stubRoot, async () =>
			runAutoCli([
				"--pr",
				"--pr-title",
				"WebhookTitle",
				"--plan",
				planPath,
				"--cwd",
				fixture,
				"--stage-timeout-ms",
				"30000",
			]),
		);
		assert.equal(code, 0, chunks.join(""));
	} finally {
		process.stdout.write = origWrite;
		process.env.PATH = originalPath;
	}
	const reportLine = chunks
		.join("")
		.split("\n")
		.find((l) => l.startsWith("JSON: "));
	const report = JSON.parse(reportLine.slice("JSON: ".length));
	assert.equal(report.ok, true, reportLine);
	assert.equal(report.pr.ok, true, reportLine);
	const ghArgs = readFileSync(ghCaptured, "utf8");
	assert.ok(
		ghArgs.includes("--title WebhookTitle"),
		`the parsed --pr-title must reach gh pr create, got: ${ghArgs}`,
	);
	rmSync(stubRoot, { recursive: true, force: true });
	rmSync(path.join(HOME, "state"), { recursive: true, force: true });
});
