import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// engine-child.ts: JSONL event parse/reduce pair + child extension args.
// parseEngineEvent/reduceEngineEvent are the same contract the RPC and JSON
// transports feed through — tally drift here corrupts every fleet readout.

// The TORUS_AGENT harnesses below spawn engine children and write
// delegation-registry/team state: TORUS_HOME must land before the first
// extension import (registry and team-runtime derive their roots at module
// load) so the run stays inside an isolated home. Notify and tmux are pinned
// off to keep every spawn inside the stub and engine-double boundaries.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-engine-child-env-"));
process.env["TORUS_HOME"] = HOME;
const PREV_ENV = {};
for (const key of [
	"ZAI_API_KEY",
	"OPENCODE_API_KEY",
	"RADIUS_API_KEY",
	"TORUS_NOTIFY",
	"TORUS_TMUX",
]) {
	PREV_ENV[key] = process.env[key];
}
// Chain resolution credential-gates provider entries: presence-only dummies
// (nothing reads their values) keep the delegation run hermetic.
for (const key of ["ZAI_API_KEY", "OPENCODE_API_KEY", "RADIUS_API_KEY"]) {
	process.env[key] = "torus-test-dummy";
}
process.env["TORUS_NOTIFY"] = "0";
process.env["TORUS_TMUX"] = "0";

after(() => {
	for (const [key, value] of Object.entries(PREV_ENV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(HOME, { recursive: true, force: true });
});

const {
	parseEngineEvent,
	reduceEngineEvent,
	childExtensionArgs,
	engineChildEnv,
	needsWebAccess,
	needsLspClient,
} = await import("../extensions/engine-child.ts");
const { childSessionsRoot, projectKeyFor } = await import("../extensions/fsutil.ts");
const { syncBuiltinESMExports } = await import("node:module");
const registry = await import("../extensions/registry.ts");
const roster = await import("../extensions/roster/index.ts");
const delegation = await import("../extensions/delegation.ts");
const runtime = await import("../extensions/team/team-runtime.ts");
const { RpcChild } = await import("../extensions/rpc.ts");

test("parseEngineEvent accepts JSON objects and rejects junk", () => {
	assert.deepEqual(parseEngineEvent('{"type":"session","id":"s1"}'), { type: "session", id: "s1" });
	assert.equal(parseEngineEvent("not json"), null);
	assert.equal(parseEngineEvent('"just a string"'), null);
	assert.equal(parseEngineEvent("null"), null);
	assert.equal(parseEngineEvent(""), null);
});

test("reduceEngineEvent tallies text blocks, turns, and cumulative usage", () => {
	const tally = { sessionId: null, turns: 0, tokensIn: 0, tokensOut: 0, text: "", exitCode: 0 };
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "hello" }],
				usage: { input: 10, output: 20 },
			},
		},
		tally,
	);
	assert.equal(tally.text, "hello");
	assert.equal(tally.turns, 1);
	assert.equal(tally.tokensIn, 10);
	assert.equal(tally.tokensOut, 20);
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "second turn" }],
				usage: { input: 5, output: 6 },
			},
		},
		tally,
	);
	assert.equal(tally.turns, 2);
	assert.equal(tally.text, "second turn");
	assert.equal(tally.tokensIn, 15);
	assert.equal(tally.tokensOut, 26);
});

test("reduceEngineEvent counts tool-only assistant turns and their usage", () => {
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "tool_call", id: "t1", name: "bash", arguments: {} }],
				usage: { input: 100, output: 5 },
			},
		},
		tally,
	);
	assert.equal(tally.turns, 1, "a turn without text blocks still counts");
	assert.equal(tally.tokensIn, 100, "usage from tool-only turns is tallied");
	assert.equal(tally.tokensOut, 5);
	assert.equal(tally.text, "", "no text captured from a tool-only turn");
});

test("reduceEngineEvent counts one turn per assistant message, not per text block", () => {
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "part one" },
					{ type: "text", text: "part two" },
				],
				usage: { input: 1, output: 2 },
			},
		},
		tally,
	);
	assert.equal(tally.turns, 1, "one assistant message = one turn");
	assert.equal(tally.text, "part two", "last text block still wins");
});

test("noProgressTail: progress resets it, dead turns increment it, text-only progress counts", () => {
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	const turn = (text, usage) =>
		reduceEngineEvent(
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text }],
					...(usage ? { usage } : {}),
				},
			},
			tally,
		);

	turn("working", { input: 10, output: 20 });
	assert.equal(tally.noProgressTail, 0, "a token-moving turn is progress");
	turn("working", { input: 0, output: 0 });
	assert.equal(tally.noProgressTail, 1, "zero usage delta + identical text is a dead turn");
	turn("working");
	assert.equal(tally.noProgressTail, 2, "absent usage + identical text stays dead");
	turn("fresh text only", { input: 0, output: 0 });
	assert.equal(tally.noProgressTail, 0, "a new text block alone counts as progress");
	turn("fresh text only");
	assert.equal(tally.noProgressTail, 1, "the same text replayed with no usage is dead again");
});

test("noProgressTail: tool-only turns follow the same delta rule", () => {
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	const toolTurn = (usage) =>
		reduceEngineEvent(
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "tool_call", id: "t1", name: "bash", arguments: {} }],
					usage,
				},
			},
			tally,
		);
	toolTurn({ input: 100, output: 5 });
	assert.equal(tally.noProgressTail, 0, "tool-only turn with usage is progress");
	toolTurn({ input: 0, output: 0 });
	assert.equal(tally.noProgressTail, 1, "tool-only turn with zero usage and no text is dead");
});

test("noProgressTail mirrors the observed wire pattern: identical replay adds nothing", () => {
	// Live reviewer run whose connection died mid-verdict: turns 10 and 11
	// replayed byte-identical cumulative usage (13084/2050) and byte-identical
	// partial text before the child finalized cleanly.
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	const partial = "Let me check TEAMS_ROOT resolution, then run the acceptance suite.";
	const replay = (usage) =>
		reduceEngineEvent(
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: partial }],
					usage,
				},
			},
			tally,
		);
	replay({ input: 12000, output: 2000 });
	replay({ input: 1084, output: 50 });
	assert.equal(tally.tokensIn, 13084, "cumulative input matches the observed run");
	assert.equal(tally.tokensOut, 2050, "cumulative output matches the observed run");
	assert.equal(tally.noProgressTail, 0);
	replay({ input: 0, output: 0 });
	assert.equal(tally.noProgressTail, 1, "identical cumulative usage + identical text = dead tail");
	assert.equal(tally.turns, 3, "the dead turn still counted as a turn");
});

test("lastError: error events, stopReason-error turns, and failed auto-retries all land; most recent wins", () => {
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	reduceEngineEvent({ type: "error", reason: "connection", error: "fetch failed" }, tally);
	assert.equal(tally.lastError, "fetch failed", "a top-level error event sets lastError");
	reduceEngineEvent(
		{
			type: "message_update",
			usage: { input: 0, output: 0 },
			assistantMessageEvent: { type: "error", reason: "error", errorMessage: "socket hang up" },
		},
		tally,
	);
	assert.equal(tally.lastError, "socket hang up", "a message_update error event supersedes");
	reduceEngineEvent({ type: "auto_retry_end", success: true, attempt: 2 }, tally);
	assert.equal(tally.lastError, "socket hang up", "a successful retry does not touch lastError");
	reduceEngineEvent(
		{ type: "auto_retry_end", success: false, attempt: 3, finalError: "529 overloaded" },
		tally,
	);
	assert.equal(
		tally.lastError,
		"529 overloaded",
		"an exhausted auto-retry supersedes with its finalError",
	);
});

test("lastError: a stopReason-error turn records its errorMessage and still counts as a turn", () => {
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "partial" }],
				stopReason: "error",
				errorMessage: "connection reset",
			},
		},
		tally,
	);
	assert.equal(tally.lastError, "connection reset");
	assert.equal(tally.turns, 1, "the errored turn still counts");
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "still partial" }],
				stopReason: "error",
			},
		},
		tally,
	);
	assert.equal(
		tally.lastError,
		"connection reset",
		"a bare stopReason error keeps the earlier text",
	);
});

test("lastError: a later healthy turn clears it (the engine's retry recovered)", () => {
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	reduceEngineEvent({ type: "error", error: "529 overloaded" }, tally);
	assert.equal(tally.lastError, "529 overloaded");
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "recovered and answered" }],
				usage: { input: 10, output: 20 },
				stopReason: "stop",
			},
		},
		tally,
	);
	assert.equal(
		tally.lastError,
		undefined,
		"a trailing healthy turn means the run did not end in error",
	);
});

test("lastModel: an assistant message_end records provider/model, so an in-session fallback reads as a change", () => {
	const tally = {
		turns: 0,
		tokensIn: 0,
		tokensOut: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		text: "",
	};
	assert.equal(tally.lastModel, undefined, "a fresh tally names no model");
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				provider: "zai",
				model: "glm-5.4",
				content: [{ type: "text", text: "a" }],
				usage: { input: 1, output: 1 },
			},
		},
		tally,
	);
	assert.equal(tally.lastModel, "zai/glm-5.4");
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				provider: "radius",
				model: "glm-5.4",
				content: [],
				stopReason: "error",
			},
		},
		tally,
	);
	assert.equal(
		tally.lastModel,
		"radius/glm-5.4",
		"the errored turn still names the model that answered",
	);
	reduceEngineEvent(
		{
			type: "message_end",
			message: { role: "user", provider: "zai", model: "glm-5.4", content: [] },
		},
		tally,
	);
	assert.equal(tally.lastModel, "radius/glm-5.4", "a non-assistant message leaves it alone");
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "b" }],
				usage: { input: 1, output: 1 },
			},
		},
		tally,
	);
	assert.equal(
		tally.lastModel,
		"radius/glm-5.4",
		"a message without provider/model leaves it alone",
	);
});

test("lastError: healthy runs and non-assistant messages never set it", () => {
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "fine" }],
				usage: { input: 5, output: 5 },
				stopReason: "stop",
			},
		},
		tally,
	);
	assert.equal(tally.lastError, undefined);
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "user",
				content: [{ type: "text", text: "no" }],
				stopReason: "error",
				errorMessage: "not an assistant",
			},
		},
		tally,
	);
	assert.equal(tally.lastError, undefined, "non-assistant messages carry no error signal here");
});

test("reduceEngineEvent ignores non-assistant and non-message_end events", () => {
	const tally = {
		turns: 0,
		tokensIn: 0,
		tokensOut: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		text: "",
	};
	reduceEngineEvent({ type: "session", id: "abc" }, tally);
	reduceEngineEvent({ type: "tool_execution_start", toolName: "bash" }, tally);
	reduceEngineEvent(
		{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "no" }] } },
		tally,
	);
	assert.equal(tally.turns, 0);
	assert.equal(tally.text, "");
});

test("reduceEngineEvent tallies cache tokens and engine-computed cost cumulatively", () => {
	const tally = {
		turns: 0,
		tokensIn: 0,
		tokensOut: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		text: "",
	};
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "one" }],
				usage: {
					input: 10,
					output: 20,
					cacheRead: 900,
					cacheWrite: 100,
					cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.0005, total: 0.0315 },
				},
			},
		},
		tally,
	);
	assert.equal(tally.cacheRead, 900);
	assert.equal(tally.cacheWrite, 100);
	assert.equal(tally.cost, 0.0315);
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "two" }],
				usage: {
					input: 5,
					output: 6,
					cacheRead: 50,
					cacheWrite: 0,
					cost: { total: 0.0085 },
				},
			},
		},
		tally,
	);
	assert.equal(tally.cacheRead, 950);
	assert.equal(tally.cacheWrite, 100);
	assert.equal(Math.round((tally.cost - 0.04) * 1e9), 0, "cost accumulates across turns");
});

test("absent or malformed cost never poisons the tally with NaN", () => {
	const tally = { turns: 0, tokensIn: 0, tokensOut: 0, text: "" };
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "no cost object" }],
				usage: { input: 7, output: 8 },
			},
		},
		tally,
	);
	assert.ok(Number.isFinite(tally.cost), "usage without cost yields a finite cost");
	assert.equal(tally.cost, 0);
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "garbage cost" }],
				usage: { input: 1, output: 1, cost: { total: Number.NaN } },
			},
		},
		tally,
	);
	assert.ok(Number.isFinite(tally.cost), "non-finite cost.total must not leak NaN");
	assert.equal(tally.cost, 0);
	reduceEngineEvent(
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "string cost" }],
				usage: { input: 1, output: 1, cost: "free" },
			},
		},
		tally,
	);
	assert.ok(Number.isFinite(tally.cost));
	assert.equal(tally.cost, 0);
	assert.ok(Number.isFinite(tally.cacheRead), "absent cache fields stay finite too");
	assert.equal(tally.cacheRead, 0);
});

test("childExtensionArgs includes every composed extension that exists in the repo layout", () => {
	const args = childExtensionArgs(process.cwd());
	const flat = args.join(" ");
	assert.ok(flat.includes("extensions/mcp"), "mcp extension missing from children");
	assert.ok(flat.includes("cc-safety-net"), "cc-safety-net missing from children");
	assert.ok(
		flat.includes("extensions/model-fallback"),
		"model-fallback missing from children: a child must fall back inside its own session",
	);
	assert.ok(
		!flat.includes("pi-web-access"),
		"pi-web-access is opt-in: a child pays for it only on request",
	);
	assert.ok(!flat.includes("pi-lsp-client"), "pi-lsp-client is opt-in");
	for (const arg of args) {
		assert.ok(!arg.includes("undefined"), `unresolved path leaked into args: ${arg}`);
		assert.ok(!arg.includes("null"), `null leaked into args: ${arg}`);
	}
	assert.ok(
		childExtensionArgs(process.cwd(), { webAccess: true }).join(" ").includes("pi-web-access"),
	);
	assert.ok(
		childExtensionArgs(process.cwd(), { lspClient: true }).join(" ").includes("pi-lsp-client"),
	);
});

test("needsWebAccess: a child reaches pi-web-access only through its tool whitelist", () => {
	assert.equal(needsWebAccess(undefined), true, "no whitelist means every tool");
	assert.equal(needsWebAccess([]), true, "an empty whitelist is no whitelist");
	assert.equal(needsWebAccess(["read", "web_search"]), true);
	assert.equal(needsWebAccess(["read", "bash", "fetch_content"]), true);
	assert.equal(needsWebAccess(["read", "bash", "lsp_diagnostics"]), false);
	assert.equal(needsWebAccess(["read"]), false);
});

test("needsLspClient: a child reaches pi-lsp-client through a named lsp tool or the lsp_* grant", () => {
	assert.equal(needsLspClient(undefined), true, "no whitelist means every tool");
	assert.equal(needsLspClient([]), true);
	assert.equal(needsLspClient(["read", "lsp_symbols"]), true);
	assert.equal(needsLspClient(["read", "lsp_*"]), true);
	assert.equal(needsLspClient(["read", "web_search"]), false);
});

test("engineChildEnv marks the child without clobbering inherited env", () => {
	// hermetic under delegation children: ambient marker must be absent for this check
	const ambient = process.env["TORUS_ENGINE_CHILD"];
	delete process.env["TORUS_ENGINE_CHILD"];
	process.env["TORUS_TEST_MARKER"] = "present";
	try {
		const env = engineChildEnv();
		assert.equal(env["TORUS_ENGINE_CHILD"], "1");
		assert.equal(env["TORUS_TEST_MARKER"], "present");
		assert.equal(process.env["TORUS_ENGINE_CHILD"], undefined, "parent env untouched");
	} finally {
		delete process.env["TORUS_TEST_MARKER"];
		if (ambient !== undefined) process.env["TORUS_ENGINE_CHILD"] = ambient;
	}
});

test("engineChildEnv without an agent name sets no TORUS_AGENT", () => {
	const ambient = process.env["TORUS_AGENT"];
	delete process.env["TORUS_AGENT"];
	try {
		const env = engineChildEnv();
		assert.equal(env["TORUS_ENGINE_CHILD"], "1");
		assert.equal(env["TORUS_AGENT"], undefined, "no name passed → no TORUS_AGENT");
		assert.equal(engineChildEnv("")["TORUS_AGENT"], undefined, "an empty name is no name");
	} finally {
		if (ambient !== undefined) process.env["TORUS_AGENT"] = ambient;
	}
});

test("engineChildEnv carries the roster persona name as TORUS_AGENT", () => {
	const ambient = process.env["TORUS_AGENT"];
	delete process.env["TORUS_AGENT"];
	try {
		const env = engineChildEnv("critic");
		assert.equal(env["TORUS_AGENT"], "critic");
		assert.equal(env["TORUS_ENGINE_CHILD"], "1");
	} finally {
		if (ambient !== undefined) process.env["TORUS_AGENT"] = ambient;
	}
});

// Child-session storage mode (TORUS_CHILD_SESSIONS, default separate): the env
// children spawn with. A sandboxed TORUS_HOME keeps the state-dir expectation
// and any ambient config file out of the assertion; every knob var is snapshotted.
const envVars = [
	"TORUS_HOME",
	"TORUS_STATE_DIR",
	"TORUS_CHILD_SESSIONS",
	"PI_CODING_AGENT_SESSION_DIR",
];

function withSandboxedEnv(overrides, run) {
	const saved = new Map(envVars.map((name) => [name, process.env[name]]));
	const home = mkdtempSync(path.join(tmpdir(), "torus-child-sessions-env-"));
	process.env["TORUS_HOME"] = home;
	delete process.env["TORUS_CHILD_SESSIONS"];
	delete process.env["PI_CODING_AGENT_SESSION_DIR"];
	delete process.env["TORUS_STATE_DIR"];
	for (const [name, value] of Object.entries(overrides)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	try {
		run(home);
	} finally {
		for (const name of envVars) {
			const value = saved.get(name);
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(home, { recursive: true, force: true });
	}
}

test("engineChildEnv redirects child session storage to the state-dir child-sessions root", () => {
	withSandboxedEnv({}, (home) => {
		const expected = path.join(home, "state", projectKeyFor(process.cwd()), "child-sessions");
		const env = engineChildEnv();
		assert.equal(env["PI_CODING_AGENT_SESSION_DIR"], expected);
		assert.equal(env["PI_CODING_AGENT_SESSION_DIR"], childSessionsRoot());
		assert.equal(process.env["PI_CODING_AGENT_SESSION_DIR"], undefined, "parent env untouched");
		assert.equal(env["TORUS_ENGINE_CHILD"], "1");
	});
});

test("TORUS_CHILD_SESSIONS=inline keeps children in pi's default session dir", () => {
	withSandboxedEnv({ TORUS_CHILD_SESSIONS: "inline" }, () => {
		const env = engineChildEnv();
		assert.equal(env["PI_CODING_AGENT_SESSION_DIR"], undefined);
		assert.ok(!childExtensionArgs(process.cwd()).includes("--no-session"));
	});
});

test("TORUS_CHILD_SESSIONS=ephemeral runs children with --no-session", () => {
	withSandboxedEnv({ TORUS_CHILD_SESSIONS: "ephemeral" }, () => {
		assert.equal(engineChildEnv()["PI_CODING_AGENT_SESSION_DIR"], undefined);
		assert.ok(childExtensionArgs(process.cwd()).includes("--no-session"));
	});
});

test("an explicit PI_CODING_AGENT_SESSION_DIR passes through untouched", () => {
	withSandboxedEnv({ PI_CODING_AGENT_SESSION_DIR: "/tmp/operator-chosen" }, () => {
		assert.equal(engineChildEnv()["PI_CODING_AGENT_SESSION_DIR"], "/tmp/operator-chosen");
	});
});

test("unrecognized TORUS_CHILD_SESSIONS values fall back to separate", () => {
	withSandboxedEnv({ TORUS_CHILD_SESSIONS: "banana" }, (home) => {
		assert.equal(
			engineChildEnv()["PI_CODING_AGENT_SESSION_DIR"],
			path.join(home, "state", projectKeyFor(process.cwd()), "child-sessions"),
		);
	});
});

// The env objects below are captured at the spawn boundary: child_process.spawn
// is patched for the duration of a run and syncBuiltinESMExports() points the
// name-bound imports in delegation.ts and rpc.ts at the patch (the pattern
// fsutil-project.test.mjs established for patching builtin exports).

function fakeChild({ exited = false } = {}) {
	const child = new EventEmitter();
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.stdin = new EventEmitter();
	child.stdin.writable = true;
	child.pid = 42424;
	child.exitCode = exited ? 0 : null;
	child.signalCode = null;
	child.killed = false;
	child.kill = () => true;
	return child;
}

/** Patch spawn, run the async body, capture every (bin, args, env) triple. */
async function captureSpawnsDuring(run) {
	const real = childProcess.spawn;
	const captured = [];
	childProcess.spawn = (bin, args, opts) => {
		// RPC attempts die on their first command (an already-exited child
		// refuses sends, the way a non-RPC engine dying on close does); a JSON
		// child closes after the listeners attach so its spawn settles.
		const jsonMode = (args ?? []).includes("json");
		const child = fakeChild({ exited: !jsonMode });
		captured.push({ bin, args, env: opts?.env });
		if (jsonMode) setImmediate(() => child.emit("close", 0));
		return child;
	};
	syncBuiltinESMExports();
	try {
		return { captured, result: await run() };
	} finally {
		childProcess.spawn = real;
		syncBuiltinESMExports();
	}
}

test("delegation spawns carry the dispatched agent's name in the child env", async () => {
	registry.resetRegistryForTesting();
	roster.resetFailureMemoForTesting();
	registry.setCustomSender(() => {});
	const previousBin = process.env["TORUS_ENGINE_BIN"];
	process.env["TORUS_ENGINE_BIN"] = "torus-stub-engine";
	try {
		const { captured } = await captureSpawnsDuring(() =>
			delegation.runDelegation("builder", "env probe", undefined, undefined, "sess-agent-env"),
		);
		const rpcSpawns = captured.filter((s) => s.args.includes("rpc"));
		const jsonSpawns = captured.filter((s) => s.args.includes("json"));
		assert.ok(rpcSpawns.length > 0, "the rpc attempt must reach the spawn boundary");
		assert.ok(jsonSpawns.length > 0, "the json fallback must reach the spawn boundary");
		for (const spawn of rpcSpawns) {
			assert.equal(spawn.env["TORUS_AGENT"], "builder", "rpc child env carries the persona");
			assert.equal(spawn.env["TORUS_ENGINE_CHILD"], "1");
		}
		for (const spawn of jsonSpawns) {
			assert.equal(spawn.env["TORUS_AGENT"], "builder", "json child env carries the persona");
			assert.equal(spawn.env["TORUS_ENGINE_CHILD"], "1");
		}
	} finally {
		if (previousBin === undefined) delete process.env["TORUS_ENGINE_BIN"];
		else process.env["TORUS_ENGINE_BIN"] = previousBin;
		registry.resetRegistryForTesting();
		roster.resetFailureMemoForTesting();
	}
});

test("RpcChild folds the agent name into the child env", () => {
	const real = childProcess.spawn;
	const captured = [];
	childProcess.spawn = (_bin, _args, opts) => {
		captured.push(opts?.env);
		return fakeChild({ exited: true });
	};
	syncBuiltinESMExports();
	try {
		new RpcChild("torus-stub-engine", ["--mode", "rpc"], process.cwd(), {}, "critic");
		new RpcChild("torus-stub-engine", ["--mode", "rpc"], process.cwd(), {});
	} finally {
		childProcess.spawn = real;
		syncBuiltinESMExports();
	}
	assert.equal(captured.length, 2);
	assert.equal(captured[0]["TORUS_AGENT"], "critic");
	assert.equal(captured[0]["TORUS_ENGINE_CHILD"], "1");
	assert.equal(captured[1]["TORUS_AGENT"], undefined, "no name → no TORUS_AGENT");
});

// Minimal RPC-mode engine double: dumps its child env at startup, then answers
// every command and settles after each prompt (the team-protocol harness shape).
const MEMBER_ENGINE = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";

const envFile = process.env["FAKE_ENGINE_ENVFILE"] ?? "/dev/null";
appendFileSync(
	envFile,
	"TORUS_AGENT=" + (process.env["TORUS_AGENT"] ?? "") + "\\nTORUS_ENGINE_CHILD=" + (process.env["TORUS_ENGINE_CHILD"] ?? "") + "\\n",
	"utf8",
);

let buffer = "";

const handleLine = (line) => {
	let command;
	try {
		command = JSON.parse(line);
	} catch {
		return;
	}
	if (command.type !== "get_state" && command.type !== "prompt" && command.type !== "steer") {
		return;
	}
	const response = JSON.stringify({
		type: "response",
		id: command.id,
		data: { sessionId: "fake-session" },
	});
	process.stdout.write(response + "\\n");
	if (command.type !== "get_state") {
		process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
	}
};

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let newline = buffer.indexOf("\\n");
	while (newline !== -1) {
		handleLine(buffer.slice(0, newline));
		buffer = buffer.slice(newline + 1);
		newline = buffer.indexOf("\\n");
	}
});
process.stdin.on("end", () => process.exit(0));
`;

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function readOrEmpty(file) {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

async function waitFor(label, predicate) {
	const deadline = Date.now() + 30_000;
	while (!predicate()) {
		if (Date.now() > deadline) assert.fail(`${label} never happened within 30s`);
		await sleep(100);
	}
}

test("team member children carry spec.agent as TORUS_AGENT", async () => {
	const teamId = `agent-env-${process.pid}`;
	const engineDir = path.join(HOME, "engines", teamId);
	mkdirSync(engineDir, { recursive: true });
	const engine = path.join(engineDir, "engine.mjs");
	const envFile = path.join(engineDir, "env.log");
	writeFileSync(engine, MEMBER_ENGINE, "utf8");
	chmodSync(engine, 0o755);
	const previousBin = process.env["TORUS_ENGINE_BIN"];
	const previousEnvFile = process.env["FAKE_ENGINE_ENVFILE"];
	process.env["FAKE_ENGINE_ENVFILE"] = envFile;
	process.env["TORUS_ENGINE_BIN"] = engine;
	const handle = runtime.spawnMember(
		teamId,
		{ name: "critic", agent: "builder" },
		"env probe",
		() => {},
		() => {},
	);
	try {
		await waitFor("the member engine env dump", () =>
			readOrEmpty(envFile).includes("TORUS_AGENT="),
		);
	} finally {
		if (previousBin === undefined) delete process.env["TORUS_ENGINE_BIN"];
		else process.env["TORUS_ENGINE_BIN"] = previousBin;
		if (previousEnvFile === undefined) delete process.env["FAKE_ENGINE_ENVFILE"];
		else process.env["FAKE_ENGINE_ENVFILE"] = previousEnvFile;
		handle.stop();
		await handle.exited;
	}
	const dump = readOrEmpty(envFile);
	const agentLines = dump.split("\n").filter((line) => line.startsWith("TORUS_AGENT="));
	assert.ok(agentLines.length > 0, "the member engine recorded its child env");
	for (const line of agentLines) {
		assert.equal(line, "TORUS_AGENT=builder", "the member child carries spec.agent, not spec.name");
	}
	for (const line of dump.split("\n").filter((line) => line.startsWith("TORUS_ENGINE_CHILD="))) {
		assert.equal(line, "TORUS_ENGINE_CHILD=1");
	}
});
