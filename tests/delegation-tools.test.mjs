import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

// Per-job tool allowlists: runDelegation's options.tools replaces the agent's
// own tools for one run — the engine's --tools whitelist and the pack
// selection derived from it (web/LSP) — while an absent option leaves the
// agent.tools assembly untouched. Malformed lists reject at the option
// boundary before any spawn.
//
// The roster loads agents/ from repoRoot() at module load, so a fixture root
// with one allowlisted agent rides in via TORUS_ROOT. TORUS_HOME must land
// before the registry import — it derives the logs dir at module load. The
// fake engine writes one file per spawn with its argv (one arg per line) so
// tests assert the exact spawn contract; rpc attempts die on close (no
// protocol), the JSON fallback consumes the emitted event and the run
// succeeds on the first attempted model.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-delegation-tools-test-"));
process.env.TORUS_HOME = HOME;

const ROOT = mkdtempSync(path.join(tmpdir(), "torus-tools-fixture-root-"));
const FIXTURE_AGENTS = path.join(ROOT, "agents");
mkdirSync(FIXTURE_AGENTS, { recursive: true });
writeFileSync(
	path.join(FIXTURE_AGENTS, "worker.md"),
	[
		"---",
		"name: worker",
		"description: Fixture worker with a tools allowlist that grants no web or LSP surface",
		"chain: primary",
		"tools: read, grep",
		"---",
		"",
		"Fixture worker body.",
		"",
	].join("\n"),
	"utf8",
);
process.env.TORUS_ROOT = ROOT;

const ENGINE_DIR = mkdtempSync(path.join(tmpdir(), "torus-fake-engines-"));
const ARGS_ENGINE = path.join(ENGINE_DIR, "args-engine.sh");
writeFileSync(
	ARGS_ENGINE,
	'#!/bin/sh\nprintf \'%s\\n\' "$@" > "$TORUS_ARGS_DIR/spawn-$$.txt"\necho \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"usage":{"input":10,"output":20}}}\'\nexit 0\n',
	"utf8",
);
chmodSync(ARGS_ENGINE, 0o755);

// Same spawn contract as ARGS_ENGINE, plus one capture of the child's own
// PI_CODING_AGENT_DIR — the env assertion tests need.
const ENV_ENGINE = path.join(ENGINE_DIR, "env-engine.sh");
writeFileSync(
	ENV_ENGINE,
	'#!/bin/sh\nprintf \'%s\\n\' "$@" > "$TORUS_ARGS_DIR/spawn-$$.txt"\nprintf \'%s\' "$PI_CODING_AGENT_DIR" > "$TORUS_ARGS_DIR/agent-dir-$$.txt"\necho \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"usage":{"input":10,"output":20}}}\'\nexit 0\n',
	"utf8",
);
chmodSync(ENV_ENGINE, 0o755);

const registry = await import("../extensions/registry.ts");
const roster = await import("../extensions/roster/index.ts");

const PREV_ENGINE_BIN = process.env.TORUS_ENGINE_BIN;

// Built-in chain providers are credential-gated at resolution: dummy env
// values (presence only — nothing reads them) keep chain resolution hermetic
// instead of depending on the machine's real ~/.pi/agent/auth.json.
const PREV_ZAI_KEY = process.env.ZAI_API_KEY;
process.env.ZAI_API_KEY = "torus-test-dummy";

after(() => {
	process.env.TORUS_ENGINE_BIN = PREV_ENGINE_BIN;
	if (PREV_ZAI_KEY === undefined) delete process.env.ZAI_API_KEY;
	else process.env.ZAI_API_KEY = PREV_ZAI_KEY;
	registry.resetRegistryForTesting();
	rmSync(HOME, { recursive: true, force: true });
	rmSync(ROOT, { recursive: true, force: true });
	rmSync(ENGINE_DIR, { recursive: true, force: true });
});

beforeEach(() => roster.resetFailureMemoForTesting());

// Fresh argv dir per test so spawn counts are exact.
function freshArgsDir(name) {
	const dir = path.join(ENGINE_DIR, name);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	process.env.TORUS_ARGS_DIR = dir;
	return dir;
}

async function withEngine(fn, engineBin = ARGS_ENGINE) {
	process.env.TORUS_ENGINE_BIN = engineBin;
	try {
		return await fn();
	} finally {
		if (PREV_ENGINE_BIN === undefined) delete process.env.TORUS_ENGINE_BIN;
		else process.env.TORUS_ENGINE_BIN = PREV_ENGINE_BIN;
	}
}

/** All spawn argv batches so far: one array of args per engine invocation. */
function spawnBatches(dir) {
	return readdirSync(dir)
		.filter((f) => f.startsWith("spawn-"))
		.map((f) => readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean));
}

/** The `--tools` value of one spawn batch. */
function toolsValue(args) {
	const at = args.indexOf("--tools");
	return at === -1 ? null : args[at + 1];
}

/** The web pack's --extension path as it lands in child argv. */
function webPackArg() {
	return path.join(ROOT, "node_modules", "pi-web-access", "dist");
}

/** The LSP pack's --extension path as it lands in child argv. */
function lspPackArg() {
	return path.join(ROOT, "node_modules", "pi-lsp-client", "src", "index.ts");
}

async function delegateWorker(options) {
	return roster.runDelegation(
		"worker",
		"probe allowlist",
		undefined,
		undefined,
		null,
		null,
		null,
		undefined,
		undefined,
		options,
	);
}

test("options.tools reaches the assembled child args as --tools", async () => {
	registry.resetRegistryForTesting();
	const dir = freshArgsDir("reach");
	registry.setCustomSender(() => {});

	await withEngine(async () => {
		const outcome = await delegateWorker({ tools: ["read", "grep", "mcp__grep_app__*"] });
		assert.equal(outcome.ok, true, "delegation must succeed under the fake engine");
	});

	const batches = spawnBatches(dir);
	assert.ok(batches.length > 0, "engine must have been spawned");
	for (const args of batches) {
		assert.equal(
			toolsValue(args),
			"read,grep,mcp__grep_app__*",
			"the per-job list must land verbatim in --tools",
		);
	}
});

test("a job list containing web_search spawns with the web pack", async () => {
	registry.resetRegistryForTesting();
	const dir = freshArgsDir("web-pack");
	registry.setCustomSender(() => {});

	await withEngine(async () => {
		const outcome = await delegateWorker({ tools: ["web_search"] });
		assert.equal(outcome.ok, true);
	});

	// worker's own tools (read, grep) derive no web pack; only the effective
	// list can turn it on, so its presence here proves the pack selection
	// reads the per-job list.
	const batches = spawnBatches(dir);
	assert.ok(batches.length > 0);
	for (const args of batches) {
		assert.ok(args.includes(webPackArg()), "web pack must ride the effective list");
		assert.equal(toolsValue(args), "web_search", "--tools must carry the per-job list");
	}
});

test("the pack decision follows the effective list in both directions", async () => {
	registry.resetRegistryForTesting();
	const dir = freshArgsDir("pack-both");
	registry.setCustomSender(() => {});

	await withEngine(async () => {
		const lsp = await delegateWorker({ tools: ["lsp_hover"] });
		assert.equal(lsp.ok, true);
		const none = await delegateWorker({ tools: ["read"] });
		assert.equal(none.ok, true);
	});

	const batches = spawnBatches(dir);
	assert.ok(batches.length > 0);
	const lspBatches = batches.filter((args) => toolsValue(args) === "lsp_hover");
	const plainBatches = batches.filter((args) => toolsValue(args) === "read");
	assert.ok(lspBatches.length > 0, "the lsp job must have spawned");
	assert.ok(plainBatches.length > 0, "the plain job must have spawned");
	for (const args of lspBatches) {
		assert.ok(args.includes(lspPackArg()), "an lsp_* allowlist must spawn the LSP pack");
		assert.ok(!args.includes(webPackArg()), "an lsp_* allowlist must not spawn the web pack");
	}
	for (const args of plainBatches) {
		assert.ok(
			!args.includes(lspPackArg()) && !args.includes(webPackArg()),
			"neither pack may ride a list that grants no web or lsp tool",
		);
	}
});

test("absent option leaves the agent.tools assembly unchanged", async () => {
	registry.resetRegistryForTesting();
	const dir = freshArgsDir("absent");
	registry.setCustomSender(() => {});

	await withEngine(async () => {
		const outcome = await delegateWorker(undefined);
		assert.equal(outcome.ok, true);
	});

	const batches = spawnBatches(dir);
	assert.ok(batches.length > 0);
	for (const args of batches) {
		assert.equal(toolsValue(args), "read,grep", "the agent's own whitelist must assemble as today");
		assert.ok(!args.includes(webPackArg()), "agent.tools derive no web pack");
		assert.ok(!args.includes(lspPackArg()), "agent.tools derive no LSP pack");
	}
});

test("options.tools overrides agent.tools at the --tools site", async () => {
	registry.resetRegistryForTesting();
	const dir = freshArgsDir("precedence");
	registry.setCustomSender(() => {});

	await withEngine(async () => {
		const outcome = await delegateWorker({ tools: ["web_search"] });
		assert.equal(outcome.ok, true);
	});

	const batches = spawnBatches(dir);
	assert.ok(batches.length > 0);
	for (const args of batches) {
		assert.equal(toolsValue(args), "web_search");
		assert.ok(
			!toolsValue(args).split(",").includes("read") &&
				!toolsValue(args).split(",").includes("grep"),
			"the agent's own list must not leak into the overridden --tools",
		);
	}
});

test("empty allowlist rejects at the option boundary naming the field", async () => {
	registry.resetRegistryForTesting();
	freshArgsDir("empty");
	const customs = [];
	registry.setCustomSender((message) => customs.push(message));

	await assert.rejects(
		() => delegateWorker({ tools: [] }),
		/options\.tools/,
		"an empty allowlist is a misconfiguration and must throw naming the field",
	);
	assert.equal(
		readdirSync(process.env.TORUS_ARGS_DIR).length,
		0,
		"the boundary rejection must not spawn the engine",
	);
	assert.deepEqual(customs, [], "no run started, so no start/result markers");
});

test("delegation children inherit PI_CODING_AGENT_DIR from the parent env", async () => {
	registry.resetRegistryForTesting();
	const dir = freshArgsDir("agent-dir");
	registry.setCustomSender(() => {});
	const fixtureAgentDir = path.join(ROOT, "fixture-agent-dir");
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = fixtureAgentDir;
	try {
		await withEngine(async () => {
			const outcome = await delegateWorker({ tools: ["read"] });
			assert.equal(outcome.ok, true, "delegation must succeed under the fake engine");
		}, ENV_ENGINE);
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	}

	const batches = spawnBatches(dir);
	assert.ok(batches.length > 0, "engine must have been spawned");
	const envCaptures = readdirSync(dir)
		.filter((f) => f.startsWith("agent-dir-"))
		.sort();
	assert.equal(envCaptures.length, batches.length, "one env capture per engine spawn");
	for (const file of envCaptures) {
		assert.equal(
			readFileSync(path.join(dir, file), "utf8"),
			fixtureAgentDir,
			"the assembled child env must carry PI_CODING_AGENT_DIR, not just argv",
		);
	}
});

test("malformed allowlist entries reject at the option boundary naming the field", async () => {
	registry.resetRegistryForTesting();
	freshArgsDir("malformed");
	const customs = [];
	registry.setCustomSender((message) => customs.push(message));

	for (const bad of [["web_search", 7], ["web_search", ""], "web_search", null]) {
		await assert.rejects(
			() => delegateWorker({ tools: bad }),
			/options\.tools/,
			`non-string or empty entries (${JSON.stringify(bad)}) must throw naming the field`,
		);
	}
	assert.equal(
		readdirSync(process.env.TORUS_ARGS_DIR).length,
		0,
		"boundary rejections must not spawn the engine",
	);
	assert.deepEqual(customs, [], "no run started, so no start/result markers");
});
