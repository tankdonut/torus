import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

// Chain-walk fallback visibility: every rejection a walk makes (provider 429,
// dead tail, engine-signaled model error) fires runDelegation's onFallback,
// streams a note into the torus_delegate tool block while the dead attempt
// burns, and trails the completed result text (details.fallbacks) on both
// success and failure.
//
// TORUS_HOME must land before the registry import — it derives the logs dir at
// module load. The fake engines key off the spawn's `--model` arg so the walk
// can fail on the chain head and succeed down-chain; rpc attempts die on close
// (no protocol), the JSON fallback consumes the emitted event.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-delegation-fallback-test-"));
process.env.TORUS_HOME = HOME;

const ROOT = mkdtempSync(path.join(tmpdir(), "torus-fallback-fixture-root-"));
const FIXTURE_AGENTS = path.join(ROOT, "agents");
mkdirSync(FIXTURE_AGENTS, { recursive: true });
writeFileSync(
	path.join(FIXTURE_AGENTS, "worker.md"),
	[
		"---",
		"name: worker",
		"description: Fixture chain-primary worker",
		"chain: primary",
		"---",
		"",
		"Fixture worker body.",
		"",
	].join("\n"),
	"utf8",
);
process.env.TORUS_ROOT = ROOT;

const ENGINE_DIR = mkdtempSync(path.join(tmpdir(), "torus-fallback-engines-"));
// Errors only on the primary head; the next candidate "succeeds" with an
// empty-text turn (token delta keeps the tail healthy) so the live update
// renders the progress line under the fallback note.
const HEAD_ERROR_ENGINE = path.join(ENGINE_DIR, "head-error-engine.sh");
writeFileSync(
	HEAD_ERROR_ENGINE,
	[
		"#!/bin/sh",
		'model=""; prev="";',
		'for a in "$@"; do [ "$prev" = "--model" ] && model="$a"; prev="$a"; done',
		'case "$model" in',
		"  zai/glm-5.4)",
		'    echo \'{"type":"session","id":"child-leg-head"}\'',
		'    echo \'{"type":"error","error":"429 rate limited"}\'',
		"    exit 0",
		"    ;;",
		"  opencode-go/glm-5.4)",
		'    echo \'{"type":"session","id":"child-leg-flash"}\'',
		'    echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":""}],"usage":{"input":10,"output":20}}}\'',
		"    exit 0",
		"    ;;",
		"  zai/glm-5.3-flash)",
		'    echo \'{"type":"session","id":"child-leg-flash"}\'',
		'    echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":""}],"usage":{"input":10,"output":20}}}\'',
		"    exit 0",
		"    ;;",
		"  *)",
		'    echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"usage":{"input":10,"output":20}}}\'',
		"    exit 0",
		"    ;;",
		"esac",
	].join("\n"),
	"utf8",
);
chmodSync(HEAD_ERROR_ENGINE, 0o755);
// Every candidate errors, with a newline-carrying error body the reason
// formatter must collapse to one line; the walk exhausts the whole chain.
const ALL_ERROR_ENGINE = path.join(ENGINE_DIR, "all-error-engine.sh");
writeFileSync(
	ALL_ERROR_ENGINE,
	// printf %s: echo's backslash handling varies by build (Debian dash turns
	// the \\n into a real newline, splitting the JSON record across two lines),
	// while %s keeps the escape literal in the emitted JSON everywhere.
	'#!/bin/sh\nprintf \'%s\\n\' \'{"type":"error","error":"503 upstream drain\\nretry later"}\'\nexit 0\n',
	"utf8",
);
chmodSync(ALL_ERROR_ENGINE, 0o755);

const registry = await import("../extensions/registry.ts");
const models = await import("../extensions/models/index.ts");
const roster = await import("../extensions/roster/index.ts");

// Built-in chain providers are credential-gated at resolution: dummy env
// values (presence only — nothing reads them) keep chain resolution hermetic.
const PREV_ENGINE_BIN = process.env.TORUS_ENGINE_BIN;
const PREV_ZAI_KEY = process.env.ZAI_API_KEY;
const PREV_OPENCODE_KEY = process.env.OPENCODE_API_KEY;
const PREV_RADIUS_KEY = process.env.RADIUS_API_KEY;
process.env.ZAI_API_KEY = "torus-test-dummy";
process.env.OPENCODE_API_KEY = "torus-test-dummy";
process.env.RADIUS_API_KEY = "torus-test-dummy";

after(() => {
	process.env.TORUS_ENGINE_BIN = PREV_ENGINE_BIN;
	if (PREV_ZAI_KEY === undefined) delete process.env.ZAI_API_KEY;
	else process.env.ZAI_API_KEY = PREV_ZAI_KEY;
	if (PREV_OPENCODE_KEY === undefined) delete process.env.OPENCODE_API_KEY;
	else process.env.OPENCODE_API_KEY = PREV_OPENCODE_KEY;
	if (PREV_RADIUS_KEY === undefined) delete process.env.RADIUS_API_KEY;
	else process.env.RADIUS_API_KEY = PREV_RADIUS_KEY;
	registry.resetRegistryForTesting();
	rmSync(HOME, { recursive: true, force: true });
	rmSync(ROOT, { recursive: true, force: true });
	rmSync(ENGINE_DIR, { recursive: true, force: true });
});

// Dead attempts enter the session's no-work cooldown; clear it between tests
// so each starts from the unfiltered chain.
beforeEach(() => roster.resetFailureMemoForTesting());

async function withEngine(engineBin, fn) {
	process.env.TORUS_ENGINE_BIN = engineBin;
	try {
		return await fn();
	} finally {
		if (PREV_ENGINE_BIN === undefined) delete process.env.TORUS_ENGINE_BIN;
		else process.env.TORUS_ENGINE_BIN = PREV_ENGINE_BIN;
	}
}

test("fallbackReason collapses error text and falls back to the exit code", () => {
	assert.equal(models.fallbackReason(1), "exit 1");
	assert.equal(models.fallbackReason(0, "   "), "exit 0");
	assert.equal(models.fallbackReason(0, "429\n\nrate   limited"), "429 rate limited");
	assert.equal(models.fallbackReason(0, "\tmulti\nline\traw\n\n"), "multi line raw");
	const long = "x".repeat(400);
	const reason = models.fallbackReason(0, long);
	assert.ok(reason.length <= 164, "long error text caps around 160 chars");
	assert.ok(reason.startsWith("x".repeat(160)), "the cap keeps the head of the error");
});

test("formatFallbackNote renders fall-back and chain-exhausted lines", () => {
	assert.equal(
		roster.formatFallbackNote({
			from: "zai/glm-5.3",
			to: "zai/glm-5.3-flash",
			exitCode: 0,
			lastError: "429 rate limited",
			isLast: false,
		}),
		"↻ zai/glm-5.3 produced no work (429 rate limited) — falling back to zai/glm-5.3-flash",
	);
	assert.equal(
		roster.formatFallbackNote({
			from: "zai/glm-5.3-flash",
			to: null,
			exitCode: 1,
			isLast: true,
		}),
		"↻ zai/glm-5.3-flash produced no work (exit 1) — chain exhausted",
	);
});

test("a head rejection fires onFallback with from/to/lastError and marks the cooldown", async () => {
	registry.resetRegistryForTesting();
	registry.setCustomSender(() => {});
	const events = [];
	const outcome = await withEngine(HEAD_ERROR_ENGINE, () =>
		roster.runDelegation(
			"worker",
			"probe head error",
			undefined,
			undefined,
			null,
			null,
			null,
			undefined,
			undefined,
			{ onFallback: (event) => events.push(event) },
		),
	);
	assert.equal(outcome.ok, true, "the walk recovered on the flash candidate");
	assert.equal(outcome.details.model, "opencode-go/glm-5.4");
	assert.deepEqual(
		events.map((e) => [e.from, e.to, e.exitCode, e.lastError, e.isLast]),
		[["zai/glm-5.4", "opencode-go/glm-5.4", 0, "429 rate limited", false]],
		"one event: the rejected head moving down-chain",
	);
	assert.equal(roster.isModelMemoFailed("zai/glm-5.4"), true, "the rejected head sits out");
	assert.equal(roster.isModelMemoFailed("zai/glm-5.3-flash"), false);
	const record = registry.listDelegations().find((r) => r.agent === "worker");
	assert.ok(record, "the delegation record exists");
	assert.equal(
		record.sessionId,
		"child-leg-flash",
		"the live session follows the leg doing work, not the dead head",
	);
	registry.setCustomSender(() => {});
});

test("an exhausted walk marks the last candidate with isLast and to null", async () => {
	registry.resetRegistryForTesting();
	registry.setCustomSender(() => {});
	const events = [];
	const outcome = await withEngine(ALL_ERROR_ENGINE, () =>
		roster.runDelegation(
			"worker",
			"probe exhaust",
			undefined,
			undefined,
			null,
			null,
			null,
			undefined,
			undefined,
			{ onFallback: (event) => events.push(event) },
		),
	);
	assert.equal(outcome.ok, false, "every candidate failed");
	assert.equal(events.length, 6, "every rejected candidate including the last fired");
	assert.deepEqual(
		events.map((e) => e.from),
		[
			"zai/glm-5.4",
			"opencode-go/glm-5.4",
			"radius/glm-5.4",
			"zai/glm-5.3-flash",
			"opencode-go/glm-5.3-flash",
			"radius/glm-5.3-flash",
		],
		"the events follow the primary chain in order",
	);
	const last = events[events.length - 1];
	assert.equal(last.to, null, "the last candidate has nowhere to fall back to");
	assert.equal(last.isLast, true);
	assert.match(outcome.text, /chain exhausted/, "the durable note names the exhaustion");
	assert.match(
		outcome.text,
		/503 upstream drain retry later/,
		"the multiline error text collapses to one line in the note",
	);
	registry.setCustomSender(() => {});
});

test("torus_delegate streams the note live and carries it in the result + details.fallbacks", async () => {
	registry.resetRegistryForTesting();
	const tools = [];
	roster.registerRoster({
		registerTool: (t) => tools.push(t),
		registerCommand: () => {},
		on: () => {},
		sendMessage: () => {},
	});
	const delegate = tools.find((t) => t.name === "torus_delegate");
	assert.ok(delegate, "torus_delegate not registered");
	const updates = [];
	const customs = [];
	registry.setCustomSender((message) => customs.push(message));

	const result = await withEngine(HEAD_ERROR_ENGINE, () =>
		delegate.execute(
			"c1",
			{ agent: "worker", task: "probe live note" },
			undefined,
			(u) => updates.push(u),
			{ sessionManager: { getSessionId: () => "sess-fallback" } },
		),
	);

	assert.match(
		String(updates[0]?.content?.[0]?.text ?? ""),
		/▶ worker · running/,
		"the start update is unchanged",
	);
	const live = updates.map((u) => String(u.content?.[0]?.text ?? "")).join("\n");
	assert.match(
		live,
		/↻ zai\/glm-5\.4 produced no work \(429 rate limited\) — falling back to opencode-go\/glm-5\.4/,
		"a mid-run update carries the fallback note",
	);
	assert.match(
		live,
		/\(working · turns 1 · 10→20 tok\)/,
		"the empty snapshot renders the moving progress line",
	);
	const text = String(result.content?.[0]?.text ?? "");
	assert.match(
		text,
		/↻ zai\/glm-5\.4 produced no work \(429 rate limited\)/,
		"durable note trails the result text",
	);
	const fallbacks = result.details?.fallbacks;
	assert.ok(
		Array.isArray(fallbacks) && fallbacks.length === 1,
		"details.fallbacks carries the event",
	);
	assert.equal(fallbacks[0].from, "zai/glm-5.4");
	assert.equal(fallbacks[0].to, "opencode-go/glm-5.4");
	assert.equal(fallbacks[0].lastError, "429 rate limited");
	assert.ok(
		customs.some((m) => m.customType === "torus.delegation-result"),
		"result marker emitted",
	);
	registry.setCustomSender(() => {});
});

// A child whose own chain walker fell back in-session. The head leg reports
// its retries and the walker's notes through the event stream and settles on
// radius/glm-5.4 with a dead tail; roster must resume AFTER that model and
// never respawn the legs the child already tried. The RPC attempt dies on
// close as usual, so each candidate's script runs once more in JSON mode: the
// invocation log is read as a unique, ordered list.
const WALK_INVOCATIONS = path.join(ENGINE_DIR, "walk-invocations.txt");
const WALKED_ERROR_ENGINE = path.join(ENGINE_DIR, "walked-error-engine.sh");
writeFileSync(
	WALKED_ERROR_ENGINE,
	[
		"#!/bin/sh",
		'model=""; prev="";',
		'for a in "$@"; do [ "$prev" = "--model" ] && model="$a"; prev="$a"; done',
		`echo "$model" >> "${WALK_INVOCATIONS}"`,
		'case "$model" in',
		"  zai/glm-5.4)",
		'    echo \'{"type":"session","id":"child-leg-walked"}\'',
		'    echo \'{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"529 overloaded"}\'',
		'    echo \'{"type":"auto_retry_end","success":false,"attempt":3,"finalError":"529 overloaded"}\'',
		'    echo \'{"type":"extension_ui_request","id":"u1","method":"notify","message":"↻ zai/glm-5.4 produced no work — falling back to opencode-go/glm-5.4","notifyType":"warning"}\'',
		'    echo \'{"type":"extension_ui_request","id":"u2","method":"notify","message":"↻ opencode-go/glm-5.4 produced no work — falling back to radius/glm-5.4","notifyType":"warning"}\'',
		'    echo \'{"type":"message_end","message":{"role":"assistant","provider":"radius","model":"glm-5.4","content":[],"usage":{"input":10,"output":20},"stopReason":"error","errorMessage":"529 overloaded"}}\'',
		"    exit 0",
		"    ;;",
		"  zai/glm-5.3-flash)",
		'    echo \'{"type":"session","id":"child-leg-after-walk"}\'',
		'    echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"usage":{"input":10,"output":20}}}\'',
		"    exit 0",
		"    ;;",
		"  *)",
		'    echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"respawned"}],"usage":{"input":10,"output":20}}}\'',
		"    exit 0",
		"    ;;",
		"esac",
	].join("\n"),
	"utf8",
);
chmodSync(WALKED_ERROR_ENGINE, 0o755);

// The head leg's walker carries the run to radius/glm-5.4, which answers:
// one session for the whole run, and the record names the model that did it.
const WALKED_OK_ENGINE = path.join(ENGINE_DIR, "walked-ok-engine.sh");
writeFileSync(
	WALKED_OK_ENGINE,
	[
		"#!/bin/sh",
		'model=""; prev="";',
		'for a in "$@"; do [ "$prev" = "--model" ] && model="$a"; prev="$a"; done',
		'case "$model" in',
		"  zai/glm-5.4)",
		'    echo \'{"type":"session","id":"child-leg-walked-ok"}\'',
		'    echo \'{"type":"extension_ui_request","id":"u1","method":"notify","message":"↻ zai/glm-5.4 produced no work — falling back to opencode-go/glm-5.4","notifyType":"warning"}\'',
		'    echo \'{"type":"message_end","message":{"role":"assistant","provider":"zai","model":"glm-5.4","content":[],"usage":{"input":5,"output":0},"stopReason":"error","errorMessage":"529 overloaded"}}\'',
		'    echo \'{"type":"message_end","message":{"role":"assistant","provider":"radius","model":"glm-5.4","stopReason":"stop","content":[{"type":"text","text":"done"}],"usage":{"input":10,"output":20}}}\'',
		"    exit 0",
		"    ;;",
		"  *)",
		'    echo \'{"type":"error","error":"respawned a leg the child already walked past"}\'',
		"    exit 1",
		"    ;;",
		"esac",
	].join("\n"),
	"utf8",
);
chmodSync(WALKED_OK_ENGINE, 0o755);

test("a child that fell back in-session and still failed resumes the walk after the model it reached", async () => {
	registry.resetRegistryForTesting();
	registry.setCustomSender(() => {});
	rmSync(WALK_INVOCATIONS, { force: true });
	const events = [];
	const outcome = await withEngine(WALKED_ERROR_ENGINE, () =>
		roster.runDelegation(
			"worker",
			"probe walked",
			undefined,
			undefined,
			null,
			null,
			null,
			undefined,
			undefined,
			{ onFallback: (event) => events.push(event) },
		),
	);
	assert.deepEqual(
		[...new Set(readFileSync(WALK_INVOCATIONS, "utf8").trim().split("\n"))],
		["zai/glm-5.4", "zai/glm-5.3-flash"],
		"the legs the child already tried are never respawned",
	);
	assert.equal(outcome.ok, true, "the walk recovered on the first leg after the walked range");
	assert.equal(outcome.details.model, "zai/glm-5.3-flash");
	assert.deepEqual(
		events.map((e) => [e.from, e.to, e.walkedTo, e.lastError, e.isLast]),
		[["zai/glm-5.4", "zai/glm-5.3-flash", "radius/glm-5.4", "529 overloaded", false]],
		"one event: the rejected head, naming the model the child reached",
	);
	assert.match(
		outcome.text,
		/↻ zai\/glm-5.4 produced no work \(529 overloaded\) — child fell back through radius\/glm-5.4 in-session, falling back to zai\/glm-5.3-flash/,
	);
	for (const m of ["zai/glm-5.4", "opencode-go/glm-5.4", "radius/glm-5.4"]) {
		assert.equal(roster.isModelMemoFailed(m), true, `${m} sits out the cooldown`);
	}
	assert.equal(roster.isModelMemoFailed("zai/glm-5.3-flash"), false);
	const record = registry.listDelegations().find((r) => r.agent === "worker");
	assert.equal(
		record.sessionId,
		"child-leg-after-walk",
		"the live session follows the leg doing work",
	);
	const log = readFileSync(record.logFile, "utf8");
	assert.match(
		log,
		/~ retry 1\/3 in 2000ms: 529 overloaded/,
		"the engine's own retry reaches the log",
	);
	assert.match(log, /~ retry 3 gave up: 529 overloaded/);
	assert.match(
		log,
		/~ ↻ zai\/glm-5.4 produced no work — falling back to opencode-go\/glm-5.4/,
		"the child's walker note reaches the log",
	);
	assert.match(log, /! child fell back through radius\/glm-5.4 in-session before settling/);
	assert.doesNotMatch(log, /! opencode-go\/glm-5.4 produced no work/, "no respawn of a walked leg");
	registry.setCustomSender(() => {});
});

test("a child that fell back in-session and succeeded carries one in-session note and names the model that answered", async () => {
	registry.resetRegistryForTesting();
	registry.setCustomSender(() => {});
	const events = [];
	const outcome = await withEngine(WALKED_OK_ENGINE, () =>
		roster.runDelegation(
			"worker",
			"probe walked ok",
			undefined,
			undefined,
			null,
			null,
			null,
			undefined,
			undefined,
			{ onFallback: (event) => events.push(event) },
		),
	);
	assert.equal(outcome.ok, true, outcome.text);
	assert.equal(outcome.details.model, "radius/glm-5.4", "the record names the model that answered");
	assert.deepEqual(
		events.map((e) => [e.from, e.to, e.exitCode, e.inSession, e.isLast]),
		[["zai/glm-5.4", "radius/glm-5.4", 0, true, false]],
	);
	assert.match(
		outcome.text,
		/↻ zai\/glm-5.4 produced no work — child fell back to radius\/glm-5.4 in-session/,
	);
	assert.equal(
		roster.isModelMemoFailed("zai/glm-5.4"),
		true,
		"the model that produced no work sits out",
	);
	assert.equal(
		roster.isModelMemoFailed("opencode-go/glm-5.4"),
		true,
		"the leg the child walked past sits out too",
	);
	assert.equal(
		roster.isModelMemoFailed("radius/glm-5.4"),
		false,
		"the model that answered stays available",
	);
	const record = registry.listDelegations().find((r) => r.agent === "worker");
	assert.equal(
		record.sessionId,
		"child-leg-walked-ok",
		"one session for the whole run: nothing respawned",
	);
	assert.doesNotMatch(readFileSync(record.logFile, "utf8"), /produced no work \(exit/);
	registry.setCustomSender(() => {});
});

test("consumeEventLine surfaces stream errors, retries, and a child's fallback notes as action lines", () => {
	const result = {
		exitCode: 0,
		finalText: "",
		stderr: "",
		sessionId: null,
		usage: {
			input: 0,
			output: 0,
			turns: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			noProgressTail: 0,
		},
		seenToolCalls: new Set(),
		seenToolResults: new Set(),
	};
	const lines = [];
	const feed = (event) => roster.consumeEventLine(event, result, (line) => lines.push(line));
	feed({ type: "error", error: "429 rate limited" });
	feed({
		type: "auto_retry_start",
		attempt: 1,
		maxAttempts: 3,
		delayMs: 2000,
		errorMessage: "529 overloaded",
	});
	feed({ type: "auto_retry_end", success: true, attempt: 2 });
	feed({
		type: "auto_retry_end",
		success: false,
		attempt: 3,
		finalError: "503 drain\nretry later",
	});
	feed({
		type: "extension_ui_request",
		method: "notify",
		message: "↻ zai/glm-5.4 produced no work — falling back to opencode-go/glm-5.4",
	});
	feed({ type: "extension_ui_request", method: "setStatus", text: "working" });
	feed({
		type: "message_end",
		message: {
			role: "assistant",
			provider: "radius",
			model: "glm-5.4",
			content: [{ type: "text", text: "x" }],
			usage: { input: 1, output: 1 },
		},
	});
	assert.deepEqual(lines, [
		"! error 429 rate limited",
		"~ retry 1/3 in 2000ms: 529 overloaded",
		"~ retry 2 recovered",
		"~ retry 3 gave up: 503 drain retry later",
		"~ ↻ zai/glm-5.4 produced no work — falling back to opencode-go/glm-5.4",
	]);
	assert.equal(
		result.finalModel,
		"radius/glm-5.4",
		"the last assistant turn's model rides on the result",
	);
});
