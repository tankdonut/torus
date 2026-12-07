import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

// Pins the wake-up contract torus relies on against the pinned pi engine:
// a followUp user message on an idle session must start a turn, a triggerTurn
// custom marker must start a turn AND reach the model context, and a followUp
// queued mid-stream must drain once the run settles. A fake OpenAI-compatible
// endpoint serves the model; an isolated PI_CODING_AGENT_DIR + cwd keep the
// harness hermetic (no credentials, no project extensions, in-memory session).
// The idle-wake pins assume instant delivery; the debounce window is unit-tested in wake-gate.test.mjs.
process.env.TORUS_WAKE_COALESCE_MS = "0";

const agentDir = mkdtempSync(path.join(tmpdir(), "torus-pi-wake-contract-"));
const cwd = mkdtempSync(path.join(tmpdir(), "torus-pi-wake-cwd-"));
const TORUS_HOME_SANDBOX = mkdtempSync(path.join(tmpdir(), "torus-wake-contract-home-"));

const bodies = [];
let delayMs = 0;
const server = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk) => (body += chunk));
	req.on("end", () => {
		bodies.push(body);
		const chunks = [
			JSON.stringify({
				id: "c1",
				object: "chat.completion.chunk",
				created: 0,
				model: "fake-1",
				choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
			}),
			JSON.stringify({
				id: "c1",
				object: "chat.completion.chunk",
				created: 0,
				model: "fake-1",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			}),
		];
		setTimeout(() => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const chunk of chunks) res.write(`data: ${chunk}\n\n`);
			res.write("data: [DONE]\n\n");
			res.end();
		}, delayMs);
	});
});

let session;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, predicate, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) assert.fail(`${what} never happened within ${timeoutMs}ms`);
		await sleep(10);
	}
}

/** Let the turn that just began finish, then hold still long enough for a wrong extra turn to have begun. */
async function settledThenQuiet(quietMs = 300) {
	await until("the turn to settle", () => session.isStreaming === false);
	await sleep(quietMs);
}

beforeEach(async () => {
	await until("the session to go idle", () => session.isStreaming === false);
});

before(async () => {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	writeFileSync(
		path.join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				wakepin: {
					baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
					api: "openai-completions",
					apiKey: "dummy",
					models: [{ id: "fake-1", name: "Fake 1", contextWindow: 32768, maxTokens: 1024 }],
				},
			},
		}),
	);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	// The wake-gate contract tests below import torus extension modules (registry,
	// wake-gate); keep their state writes inside the sandbox like everything else.
	process.env.TORUS_HOME = TORUS_HOME_SANDBOX;
	process.env.TORUS_TMUX = "0";
	process.env.TORUS_NOTIFY = "0";
	const { createAgentSession, SessionManager, ModelRuntime } = await import(
		"@earendil-works/pi-coding-agent"
	);
	const modelRuntime = await ModelRuntime.create();
	const model = modelRuntime.getModel("wakepin", "fake-1");
	assert.ok(model, "fake provider model not registered");
	const created = await createAgentSession({
		model,
		modelRuntime,
		sessionManager: SessionManager.inMemory(),
		noTools: true,
		cwd,
	});
	session = created.session;
});

after(() => {
	session?.dispose();
	server.close();
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
	rmSync(TORUS_HOME_SANDBOX, { recursive: true, force: true });
});

test("idle session: a followUp user message starts a turn", async () => {
	await session.prompt("turn one");
	await until("the first turn to settle", () => session.isStreaming === false);
	const before = bodies.length;
	void session.sendUserMessage("[torus] wake", { deliverAs: "followUp" });
	await until("a new model request for the queued follow-up", () => bodies.length > before);
});

test("idle session: a triggerTurn custom marker starts a turn and reaches the model", async () => {
	const before = bodies.length;
	session.sendCustomMessage(
		{
			customType: "torus.team-wake",
			content: [{ type: "text", text: "WAKE-MARKER-PAYLOAD: @two is idle" }],
			display: true,
			details: { member: "two" },
		},
		{ triggerTurn: true, deliverAs: "followUp" },
	);
	await until("a new model request for the wake marker", () => bodies.length > before);
	assert.ok(
		bodies.slice(before).some((body) => body.includes("WAKE-MARKER-PAYLOAD")),
		"wake marker text must reach the model context",
	);
});

test("streaming session: a queued followUp drains once the run settles", async () => {
	delayMs = 500;
	const before = bodies.length;
	const run = session.prompt("slow turn");
	await until("the slow turn to start streaming", () => session.isStreaming === true);
	void session.sendUserMessage("[torus] queued while streaming", { deliverAs: "followUp" });
	await run;
	await until("the queued follow-up to drain into its own turn", () => bodies.length - before >= 2);
	delayMs = 0;
});

// Wake-gate contract: wake-class markers queued while the agent runs are held
// in torus and flushed as ONE marker at settle, so a backlog of N pending
// notifications costs the model exactly one turn instead of draining one
// follow-up run apiece. Pins the engine-side behavior roster's agent_start /
// agent_settled wiring relies on; the gate calls are driven directly the way
// that wiring would.
test("wake gate: entries queued mid-run settle into exactly ONE model request", async () => {
	const registry = await import("../extensions/registry.ts");
	const gate = await import("../extensions/wake-gate.ts");
	gate._resetWakeGateForTesting();
	registry.setCustomSender((message, options) => {
		session.sendCustomMessage(message, options);
	});

	delayMs = 500;
	const startCount = bodies.length;
	const run = session.prompt("slow gate turn");
	await until("the slow gate turn to reach the model", () => bodies.length > startCount);
	assert.equal(session.isStreaming, true);

	gate.wakeGateAgentStart();
	const before = bodies.length;
	gate.queueWakeEntry({
		customType: "team-wake",
		text: "GATE-ENTRY-ONE: @scout is idle",
		details: { team: "t" },
	});
	gate.queueWakeEntry({
		customType: "team-wake",
		text: "GATE-ENTRY-TWO: @looker is idle",
		details: { team: "t" },
	});
	gate.queueWakeEntry({
		customType: "monitor-fired",
		text: "GATE-ENTRY-THREE: monitor ci failed",
		details: { name: "ci" },
	});
	while (session.isStreaming) {
		assert.equal(bodies.length, before, "nothing may reach the model while the run is active");
		await sleep(10);
	}
	assert.equal(bodies.length, before, "nothing reached the model while the run was active");

	await run;
	gate.wakeGateAgentSettled();
	await until("the held backlog to drain", () => bodies.length - before >= 1);
	await settledThenQuiet();
	assert.equal(
		bodies.length - before,
		1,
		`the whole backlog must drain as ONE model request, not one per entry (delta ${bodies.length - before})`,
	);
	const batch = bodies.slice(before).join(" ");
	assert.ok(batch.includes("GATE-ENTRY-ONE"), "entry one rides the batch");
	assert.ok(batch.includes("GATE-ENTRY-TWO"), "entry two rides the batch");
	assert.ok(batch.includes("GATE-ENTRY-THREE"), "entry three rides the batch");
	delayMs = 0;
	registry.setCustomSender(() => {});
	gate._resetWakeGateForTesting();
});

test("wake gate: a single entry on an idle session flushes as one marker, one turn", async () => {
	const registry = await import("../extensions/registry.ts");
	const gate = await import("../extensions/wake-gate.ts");
	gate._resetWakeGateForTesting();
	registry.setCustomSender((message, options) => {
		session.sendCustomMessage(message, options);
	});

	const before = bodies.length;
	gate.queueWakeEntry({
		customType: "team-wake",
		text: "GATE-IDLE-ONLY: @builder is idle",
		details: { team: "t" },
	});
	await until("the idle queue to flush", () => bodies.length - before >= 1);
	await settledThenQuiet();
	assert.equal(bodies.length - before, 1, "idle queue flushes immediately as exactly one request");
	assert.ok(
		bodies.slice(before).some((body) => body.includes("GATE-IDLE-ONLY")),
		"the single entry's payload must reach the model context",
	);
	registry.setCustomSender(() => {});
	gate._resetWakeGateForTesting();
});
