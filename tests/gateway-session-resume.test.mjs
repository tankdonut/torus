import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

// Gateway session resume: spawnGatewaySession resolves the deployed agent's
// latest session file in the agent dir's session storage and passes it to the
// RPC-mode engine child as `--session <path>`, so a gateway restart continues
// one conversation — the session JSONL grows across boots. The suite drives
// REAL engine children through spawnGatewaySession with the gateway-agent
// bridge loaded and a fake OpenAI-compatible provider serving the model (no
// credentials anywhere), the same harness the gateway-agent-bridge suite
// established.
//
// Transcripts only prove turns after graceful shutdown (RPC mode flushes user
// entries at session end), so every transcript assertion follows handle.stop().
//
// Each test gets a fresh data dir and session storage (first boot, resume,
// corrupt fallback must not see each other's sessions). Tests 1-2 scope the
// storage with PI_CODING_AGENT_SESSION_DIR (the bridge suite's harness
// pattern, exercising the env tier of the engine's storage precedence);
// tests 3-4 leave the env unset so the documented default layout under
// {data}/agent/sessions/ is exercised (the production shape). Ambient
// TORUS_*/PI_* keys are scrubbed before the modules load; spawnGatewaySession
// passes the process env through to the child, so the scoping around each
// spawn call reaches the child and the spawner's own storage scan alike.

const HOME = mkdtempSync(path.join(tmpdir(), "torus-gsr-home-"));
const PREV = {};
for (const key of [
	"TORUS_HOME",
	"TORUS_AGENT",
	"TORUS_PLATFORM",
	"TORUS_MESH",
	"TORUS_ENGINE_BIN",
	"TORUS_CHILD_SESSIONS",
	"PI_CODING_AGENT_DIR",
	"PI_CODING_AGENT_SESSION_DIR",
	"GATEWAY_BRIDGE_SOCKET",
]) {
	PREV[key] = process.env[key];
	delete process.env[key];
}
process.env["TORUS_HOME"] = HOME;

after(() => {
	for (const [key, value] of Object.entries(PREV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(HOME, { recursive: true, force: true });
});

const bridge = await import("../extensions/gateway-agent/index.ts");
const gatewaySession = await import("../extensions/gateway/session.ts");
const { ApprovalStore } = await import("../extensions/gateway/approvals.ts");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (what, fn, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await sleep(10);
	}
	assert.fail(`${what} never happened within ${timeoutMs}ms`);
};

/** A client connection over the real Unix socket. */
const connect = (sockPath) =>
	new Promise((resolve, reject) => {
		const socket = net.connect(sockPath);
		socket.once("error", reject);
		socket.once("connect", () => resolve(socket));
	});

/** Resolves with the first `count` NDJSON frames the server sends back. */
const readFrames = (socket, count, timeoutMs = 5000) =>
	new Promise((resolve, reject) => {
		const frames = [];
		let buf = "";
		const finish = (error) => {
			clearTimeout(timer);
			socket.off("data", onData);
			socket.off("close", onClose);
			socket.off("end", onClose);
			if (error) reject(new Error(`${error}; frames so far: ${JSON.stringify(frames)}`));
			else resolve(frames);
		};
		const onData = (chunk) => {
			buf += chunk.toString("utf8");
			let index = buf.indexOf("\n");
			while (index !== -1) {
				frames.push(JSON.parse(buf.slice(0, index)));
				buf = buf.slice(index + 1);
				index = buf.indexOf("\n");
			}
			if (frames.length >= count) finish(null);
		};
		const onClose = () => finish(`connection closed with ${frames.length}/${count} frames`);
		const timer = setTimeout(
			() => finish(`timeout with ${frames.length}/${count} frames`),
			timeoutMs,
		);
		socket.on("data", onData);
		socket.on("close", onClose);
		socket.on("end", onClose);
	});

/** Every *.jsonl file under a directory tree (recursive), sorted for stable assertions. */
const listSessionFiles = (dir) => {
	const out = [];
	const walk = (at) => {
		let listing;
		try {
			listing = readdirSync(at, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of listing) {
			const full = path.join(at, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith(".jsonl")) out.push(full);
		}
	};
	walk(dir);
	return out.sort();
};

/** Parses every JSONL line of the given session files. */
const transcriptEntries = (files) =>
	files.flatMap((file) =>
		readFileSync(file, "utf8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line)),
	);

const userEntryWith = (files, marker) =>
	transcriptEntries(files).find(
		(entry) => entry?.message?.role === "user" && JSON.stringify(entry).includes(marker),
	);

/**
 * Captures the spawning process's stderr around a synchronous spawn call:
 * the spawner's own diagnostics (the named resume-skip line) go to the
 * gateway process's stderr, which in tests is this process — unlike
 * handle.stderrText(), which carries the engine child's stderr.
 */
const captureSpawnerStderr = (fn) => {
	const lines = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk) => {
		lines.push(String(chunk));
		return true;
	};
	try {
		return { value: fn(), lines };
	} finally {
		process.stderr.write = original;
	}
};

// ---------------------------------------------------------------------------
// Live engine seam: one fake provider for the suite, a fresh agent dir per test
// ---------------------------------------------------------------------------

let providerPort = 0;
// The supervisor tests hold a turn open across a child kill or a deliberate
// restart: the provider honors a response delay (each such test resets it in
// its finally) and records every request body as inject-landed evidence.
let providerDelayMs = 0;
const providerRequests = [];

const provider = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk) => (body += chunk));
	req.on("end", async () => {
		providerRequests.push(body);
		if (providerDelayMs > 0) await sleep(providerDelayMs);
		// The child may have died while the response was held open; a write
		// to the destroyed socket must not throw.
		if (res.destroyed) return;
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
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const chunk of chunks) res.write(`data: ${chunk}\n\n`);
		res.write("data: [DONE]\n\n");
		res.end();
	});
});

const fixtures = [];

/** A fresh gateway data root: agent dir with the fake provider in models.json. */
const makeFixture = (label) => {
	const data = mkdtempSync(path.join(tmpdir(), `torus-gsr-${label}-`));
	const sessions = mkdtempSync(path.join(tmpdir(), `torus-gsr-${label}-sess-`));
	mkdirSync(path.join(data, "agent"), { recursive: true });
	writeFileSync(
		path.join(data, "agent", "models.json"),
		JSON.stringify({
			providers: {
				gsrpin: {
					baseUrl: `http://127.0.0.1:${providerPort}/v1`,
					api: "openai-completions",
					apiKey: "dummy",
					models: [{ id: "fake-1", name: "Fake 1", contextWindow: 32768, maxTokens: 1024 }],
				},
			},
		}),
	);
	const fixture = {
		data,
		sessions,
		socketPath: path.join(tmpdir(), `torus-gsr-${label}-${process.pid}.sock`),
	};
	fixtures.push(fixture);
	return fixture;
};

/**
 * Spawns a session with PI_CODING_AGENT_SESSION_DIR scoped to `sessionDir`
 * (undefined restores the engine's default layout) for the synchronous
 * spawn window; the child keeps the env it was spawned with.
 */
const spawnScoped = (fixture, sessionDir) => {
	const prev = process.env["PI_CODING_AGENT_SESSION_DIR"];
	if (sessionDir === undefined) delete process.env["PI_CODING_AGENT_SESSION_DIR"];
	else process.env["PI_CODING_AGENT_SESSION_DIR"] = sessionDir;
	try {
		const { value, lines } = captureSpawnerStderr(() =>
			gatewaySession.spawnGatewaySession({
				data: fixture.data,
				specPath: path.join(fixture.data, "agent-spec.json"),
				socketPath: fixture.socketPath,
				model: "gsrpin/fake-1",
				graceMs: 3000,
			}),
		);
		return { handle: value, spawnerLines: lines };
	} finally {
		if (prev === undefined) delete process.env["PI_CODING_AGENT_SESSION_DIR"];
		else process.env["PI_CODING_AGENT_SESSION_DIR"] = prev;
	}
};

const injectAndAwaitReply = async (fixture, text) => {
	await waitFor("the bridge socket to bind", () => existsSync(fixture.socketPath), 20_000);
	const client = await connect(fixture.socketPath);
	client.write(
		bridge.encodeFrame({
			type: "inject",
			text,
			source: {
				channel: "telegram",
				chatId: "42",
				chatKind: "dm",
				senderId: "7",
				senderName: "Ada",
			},
		}),
	);
	// The reply lands after the run-along frames of the turn (start,
	// typing start, wait) over the real engine child.
	const frames = await readFrames(client, 4, 20_000);
	assert.deepEqual(frames[3], { type: "reply", text: "ok", target: { chatId: "42" } });
	client.destroy();
};

before(async () => {
	await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
	providerPort = provider.address().port;
});

after(() => {
	provider.close();
	for (const fixture of fixtures) {
		rmSync(fixture.data, { recursive: true, force: true });
		rmSync(fixture.sessions, { recursive: true, force: true });
	}
});

test("live engine: first boot records the injected turn and carries no resume reference", async () => {
	const fixture = makeFixture("first");
	const MARKER = `GSR-FIRST-${process.pid}`;
	const { handle, spawnerLines } = spawnScoped(fixture, fixture.sessions);
	try {
		assert.ok(
			!handle.child.spawnargs.includes("--session"),
			"a first boot must spawn without a resume reference",
		);
		await injectAndAwaitReply(fixture, MARKER);
		await handle.stop();

		const files = listSessionFiles(fixture.sessions);
		assert.equal(files.length, 1, "a first boot creates exactly one session file");
		const entry = userEntryWith(files, MARKER);
		assert.ok(
			entry,
			`the injected text must land in the session jsonl as a user message; entry types seen: ${[
				...new Set(transcriptEntries(files).map((line) => String(line?.type))),
			].join(",")}; stderr: ${handle.stderrText().slice(-600)}`,
		);
		assert.ok(
			!spawnerLines.join("").includes("resume skipped"),
			"a first boot posts no resume-skip line",
		);
		assert.ok(!existsSync(fixture.socketPath), "a stopped session unlinks its bridge socket");
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${handle.stderrText().slice(-600)}`);
	} finally {
		await handle.stop();
	}
});

test("live engine: respawn continues the prior session — both turns in one growing JSONL", async () => {
	const fixture = makeFixture("resume");
	const ONE = `GSR-BOOT1-${process.pid}`;
	const TWO = `GSR-BOOT2-${process.pid}`;

	const first = spawnScoped(fixture, fixture.sessions);
	let sessionFile;
	try {
		await injectAndAwaitReply(fixture, ONE);
		await first.handle.stop();
		const files = listSessionFiles(fixture.sessions);
		assert.equal(files.length, 1, "the first boot leaves exactly one session file");
		sessionFile = files[0];
		assert.ok(userEntryWith(files, ONE), "the first turn must be recorded before the restart");
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${first.handle.stderrText().slice(-600)}`);
	} finally {
		await first.handle.stop();
	}

	const second = spawnScoped(fixture, fixture.sessions);
	try {
		assert.ok(
			second.handle.child.spawnargs.includes("--session"),
			"the respawn must carry the resume reference",
		);
		assert.ok(
			second.handle.child.spawnargs.includes(sessionFile),
			"the resume reference must be the prior session file",
		);
		await injectAndAwaitReply(fixture, TWO);
		await second.handle.stop();
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${second.handle.stderrText().slice(-600)}`);
	} finally {
		await second.handle.stop();
	}

	const files = listSessionFiles(fixture.sessions);
	assert.equal(
		files.length,
		1,
		"the respawn continues the same session instead of starting a new conversation",
	);
	assert.equal(files[0], sessionFile, "the session JSONL grows across boots in place");
	const entry = userEntryWith(files, TWO);
	assert.ok(
		entry,
		`the second turn must land in the same session file; entry types seen: ${[
			...new Set(transcriptEntries(files).map((line) => String(line?.type))),
		].join(",")}; stderr: ${second.handle.stderrText().slice(-600)}`,
	);
	assert.ok(userEntryWith(files, ONE), "the first turn must still be in the continued session");
});

test("live engine: a fresh agent dir boots into a new session under the default storage without a resume error", async () => {
	const fixture = makeFixture("fresh");
	const MARKER = `GSR-FRESH-${process.pid}`;
	const { handle, spawnerLines } = spawnScoped(fixture, undefined);
	try {
		assert.ok(
			!handle.child.spawnargs.includes("--session"),
			"an empty storage must spawn without a resume reference",
		);
		await injectAndAwaitReply(fixture, MARKER);
		await handle.stop();

		assert.ok(
			!spawnerLines.join("").includes("resume skipped"),
			"a fresh agent dir posts no resume-skip line",
		);
		const storage = path.join(fixture.data, "agent", "sessions");
		const files = listSessionFiles(storage);
		assert.equal(
			files.length,
			1,
			"the first boot writes exactly one session file under the agent dir's default storage",
		);
		assert.ok(
			userEntryWith(files, MARKER),
			"the fresh session records the turn in the default-layout storage",
		);
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${handle.stderrText().slice(-600)}`);
	} finally {
		await handle.stop();
	}
});

test("live engine: an unloadable latest session falls back to a fresh session with a named stderr line", async () => {
	const fixture = makeFixture("corrupt");
	const MARKER = `GSR-CORRUPT-${process.pid}`;
	const storage = path.join(fixture.data, "agent", "sessions");
	const corruptDir = path.join(storage, "--planted-group--");
	mkdirSync(corruptDir, { recursive: true });
	const corruptFile = path.join(corruptDir, "broken.jsonl");
	writeFileSync(corruptFile, "this is not a session transcript\n");

	const { handle, spawnerLines } = spawnScoped(fixture, undefined);
	try {
		assert.ok(
			!handle.child.spawnargs.includes("--session"),
			"an unloadable latest session must not be passed as the resume reference",
		);
		const spawnerStderr = spawnerLines.join("");
		assert.ok(
			spawnerStderr.includes("resume skipped"),
			"the fallback must be fail-visible with a named stderr line",
		);
		assert.ok(
			spawnerStderr.includes(corruptFile),
			"the named line must point at the unloadable session file",
		);
		await injectAndAwaitReply(fixture, MARKER);
		await handle.stop();

		const files = listSessionFiles(storage);
		const fresh = files.filter((file) => file !== corruptFile);
		assert.equal(fresh.length, 1, "the fallback spawns exactly one fresh session file");
		assert.ok(
			userEntryWith(fresh, MARKER),
			"the fresh session is usable and records the injected turn",
		);
		assert.equal(
			readFileSync(corruptFile, "utf8"),
			"this is not a session transcript\n",
			"the corrupt file is left untouched",
		);
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${handle.stderrText().slice(-600)}`);
	} finally {
		await handle.stop();
	}
});

// ---------------------------------------------------------------------------
// Session supervisor: a dead engine child respawns with backoff
// ---------------------------------------------------------------------------

/** A minimal valid structured inject source; the supervisor tests inject through the gateway client with it. */
const TG_SOURCE = {
	channel: "telegram",
	chatId: "42",
	chatKind: "dm",
	senderId: "7",
	senderName: "Ada",
};

/**
 * Captures (and swallows) the gateway's own stderr lines while `run`
 * executes — the async counterpart of captureSpawnerStderr, for the
 * supervisor's named lines that land long after the spawn call returns.
 */
const captureGatewayStderr = async (run) => {
	const lines = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk) => {
		const text = String(chunk);
		if (text.startsWith("torus gateway")) {
			lines.push(text);
			return true;
		}
		return original(chunk);
	};
	try {
		await run();
	} finally {
		process.stderr.write = original;
	}
	return lines.join("");
};

/** Non-throwing probe: resolves false at the deadline instead of failing. */
const probe = async (fn, timeoutMs) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return true;
		await sleep(10);
	}
	return fn();
};

/**
 * Injects through the supervised handle until the engine's provider request
 * proves the turn started. A send can drop while the gateway client is still
 * inside its connect-retry cadence or the child is mid-boot, so the probe
 * retries on windows wider than the retry loop; once the client is connected
 * the first send wins and later sends would park, so the probe stops at the
 * first new provider request.
 */
const injectThroughClient = async (handle, text, timeoutMs = 20_000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		handle.sendInject(text, TG_SOURCE);
		const before = providerRequests.length;
		if (await probe(() => providerRequests.length > before, 1500)) return;
	}
	assert.fail(`the inject "${text}" never reached the engine within ${timeoutMs}ms`);
};

/**
 * Spawns a supervised session with the supervisor's clock seams captured: the
 * fake timers record every respawn schedule/cancel as calls (never sleeps —
 * each scheduled entry carries its delay and its fire function), and now() is
 * a test-controlled counter for the stable-uptime rule. Uses the default
 * storage layout (the production shape), so the respawn's resume scan sees
 * the child's own session file. Bridge-client replies ride back in `replies`.
 */
const spawnSupervised = (fixture, extra = {}) => {
	const prev = process.env["PI_CODING_AGENT_SESSION_DIR"];
	delete process.env["PI_CODING_AGENT_SESSION_DIR"];
	const replies = [];
	const timers = { now: 0, scheduled: [], cancelled: [] };
	try {
		const { value, lines } = captureSpawnerStderr(() =>
			gatewaySession.spawnGatewaySession({
				data: fixture.data,
				specPath: path.join(fixture.data, "agent-spec.json"),
				socketPath: fixture.socketPath,
				model: "gsrpin/fake-1",
				graceMs: 3000,
				onReply: (text, target) => replies.push({ text, target }),
				...extra,
				now: () => timers.now,
				setTimeout: (fn, ms) => {
					const entry = { fn, ms };
					timers.scheduled.push(entry);
					return entry;
				},
				clearTimeout: (timer) => {
					timers.cancelled.push(timer);
				},
			}),
		);
		return { handle: value, spawnerLines: lines, replies, timers };
	} finally {
		if (prev === undefined) delete process.env["PI_CODING_AGENT_SESSION_DIR"];
		else process.env["PI_CODING_AGENT_SESSION_DIR"] = prev;
	}
};

const supervisorApprovals = (fixture, title) => {
	const store = new ApprovalStore(path.join(fixture.data, "approvals.json"));
	// create mints the record id (toolCallId rides along); the denial is
	// asserted through the returned id.
	const record = store.create({
		card: { title, description: "supervisor QA", severity: "high" },
		toolCallId: "supervisor-qa",
		target: "11",
		timeoutMs: 60_000,
	});
	return { store, id: record.id };
};

test("supervisor: a killed child respawns after a one-second backoff and the respawned child serves an inject into the resumed session", async () => {
	const fixture = makeFixture("respawn");
	const TWO = `GSR-RESPAWN-TWO-${process.pid}`;
	const storage = path.join(fixture.data, "agent", "sessions");
	const { handle, replies, timers } = spawnSupervised(fixture);
	const firstChild = handle.child;
	try {
		await injectThroughClient(handle, `GSR-RESPAWN-ONE-${process.pid}`);
		await waitFor("the pre-crash reply", () => replies.length === 1, 20_000);

		const output = await captureGatewayStderr(async () => {
			handle.child.kill("SIGKILL");
			await waitFor("the crash to schedule the respawn", () => timers.scheduled.length === 1);
		});
		assert.match(
			output,
			/engine session exited \(code \d+\); respawn in 1s/,
			"the crash names its exit code and the one-second backoff",
		);

		timers.scheduled[0].fn();
		assert.notEqual(handle.child, firstChild, "the respawn replaces the child on the same handle");
		assert.ok(handle.child.spawnargs.includes("--session"), "the respawn reuses the resume path");
		const resumeFile = handle.child.spawnargs[handle.child.spawnargs.indexOf("--session") + 1];
		assert.ok(
			listSessionFiles(storage).includes(resumeFile),
			"the resume reference is the agent dir's newest session file",
		);

		await injectThroughClient(handle, TWO);
		await waitFor("the post-respawn reply", () => replies.length === 2, 20_000);
		await handle.stop();
		assert.ok(
			userEntryWith([resumeFile], TWO),
			"the post-respawn message injects into the resumed session",
		);
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${handle.stderrText().slice(-600)}`);
	} finally {
		await handle.stop();
	}
});

test("supervisor: consecutive crashes back off one, two, four seconds up to the thirty-second cap with exactly one schedule per crash", async () => {
	const fixture = makeFixture("backoff");
	const { handle, timers } = spawnSupervised(fixture);
	try {
		// The settled design's independent schedule: one second doubling per
		// consecutive crash, capped at thirty.
		const expected = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
		let previous = handle.child;
		for (let i = 0; i < expected.length; i++) {
			handle.child.kill("SIGKILL");
			await waitFor(
				`crash ${i + 1} to schedule its respawn`,
				() => timers.scheduled.length === i + 1,
			);
			assert.equal(timers.scheduled[i].ms, expected[i]);
			timers.scheduled[i].fn();
			await waitFor(`respawn ${i + 1} to replace the child`, () => handle.child !== previous);
			previous = handle.child;
		}
		assert.equal(
			timers.scheduled.length,
			expected.length,
			"no hot loop: exactly one schedule per crash, nothing extra",
		);
		assert.equal(timers.cancelled.length, 0, "a crash loop never cancels its own schedule");
	} finally {
		await handle.stop();
	}
});

test("supervisor: five minutes of stable uptime resets the backoff to one second", async () => {
	const fixture = makeFixture("stable");
	const { handle, timers } = spawnSupervised(fixture);
	try {
		handle.child.kill("SIGKILL");
		await waitFor("the first crash to schedule", () => timers.scheduled.length === 1);
		assert.equal(timers.scheduled[0].ms, 1000, "the first crash backs off one second");
		timers.scheduled[0].fn();

		handle.child.kill("SIGKILL");
		await waitFor("the second crash to schedule", () => timers.scheduled.length === 2);
		assert.equal(timers.scheduled[1].ms, 2000, "the consecutive crash backs off two seconds");
		timers.scheduled[1].fn();

		// The third child runs stably: advance the fake clock past the
		// stable-uptime window before crashing it.
		timers.now += 5 * 60_000;
		handle.child.kill("SIGKILL");
		await waitFor("the third crash to schedule", () => timers.scheduled.length === 3);
		assert.equal(timers.scheduled[2].ms, 1000, "stable uptime reset the backoff to one second");
	} finally {
		await handle.stop();
	}
});

test("supervisor: a respawn denies pending approvals with the restart reason before the new child starts", async () => {
	const fixture = makeFixture("supervisor-approvals");
	const { store, id } = supervisorApprovals(fixture, "Run the deploy script");
	const recoverPids = [];
	const { handle, timers } = spawnSupervised(fixture, {
		recoverApprovals: () => {
			recoverPids.push(handle.child.pid);
			return store.recoverOnBoot().length;
		},
	});
	try {
		handle.child.kill("SIGKILL");
		await waitFor("the crash to schedule", () => timers.scheduled.length === 1);
		const deadPid = handle.child.pid;
		timers.scheduled[0].fn();
		await waitFor("the respawn", () => handle.child.pid !== deadPid);

		assert.deepEqual(
			recoverPids,
			[deadPid],
			"recovery ran once, while the dead child was still current",
		);
		const record = store.get(id);
		assert.equal(record.decision, "deny", "the pending record denied fail-closed");
		assert.equal(record.reason, "gateway restarted with approvals pending");
	} finally {
		await handle.stop();
	}
});

test("supervisor: inbound during the respawn window parks and dispatches into the respawned session", async () => {
	const fixture = makeFixture("park");
	const PARKED = `GSR-PARK-TWO-${process.pid}`;
	const { handle, replies, timers } = spawnSupervised(fixture);
	try {
		providerDelayMs = 3000;
		const requestsBefore = providerRequests.length;
		await injectThroughClient(handle, `GSR-PARK-ONE-${process.pid}`);
		await waitFor(
			"the slow turn to reach the provider",
			() => providerRequests.length === requestsBefore + 1,
			20_000,
		);

		// Crash mid-turn: the gateway client still holds the turn open, so
		// the window's inbound parks behind it (the existing busy path —
		// nothing can reconnect before the respawn fires).
		handle.child.kill("SIGKILL");
		await waitFor("the crash to schedule", () => timers.scheduled.length === 1);
		handle.sendInject(PARKED, TG_SOURCE);
		timers.scheduled[0].fn();
		providerDelayMs = 0;

		// The client reconnects to the respawned child's bridge, settles the
		// dead turn, and dispatches the parked message under followUp.
		await waitFor("the parked dispatch's reply", () => replies.length === 1, 20_000);
		assert.equal(
			providerRequests.length,
			requestsBefore + 2,
			"the parked message ran as its own turn in the new child",
		);
		const resumeFile = handle.child.spawnargs[handle.child.spawnargs.indexOf("--session") + 1];
		await handle.stop();
		assert.ok(
			userEntryWith([resumeFile], PARKED),
			"the parked message's turn landed in the resumed session",
		);
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${handle.stderrText().slice(-600)}`);
	} finally {
		providerDelayMs = 0;
		await handle.stop();
	}
});

test("supervisor: drain is terminal — an exit during the drain never schedules and a pending respawn is cancelled", async () => {
	// An exit during the drain (the stop ladder ends the child) schedules nothing.
	const live = spawnSupervised(makeFixture("drain-live"));
	await live.handle.stop();
	assert.equal(live.timers.scheduled.length, 0, "an exit during the drain never schedules");

	// A scheduled respawn is cancelled by the drain.
	const { handle, timers } = spawnSupervised(makeFixture("drain-cancel"));
	handle.child.kill("SIGKILL");
	await waitFor("the crash to schedule", () => timers.scheduled.length === 1);
	await handle.stop();
	assert.equal(timers.scheduled.length, 1, "the drain schedules nothing new");
	assert.ok(
		timers.cancelled.includes(timers.scheduled[0]),
		"the drain cancels the scheduled respawn timer",
	);
});

test("supervisor: restart with fresh spawns a new child without the resume reference; the parked window survives and approvals deny", async () => {
	const fixture = makeFixture("restart-fresh");
	const ONE = `GSR-RESTART-A-${process.pid}`;
	const SLOW = `GSR-RESTART-SLOW-${process.pid}`;
	const PARKED = `GSR-RESTART-PARKED-${process.pid}`;
	const storage = path.join(fixture.data, "agent", "sessions");

	// A graceful predecessor leaves a loadable session file, so the fresh
	// restart's resume skip is observable against a real resume candidate.
	const seed = spawnScoped(fixture, undefined);
	try {
		await injectAndAwaitReply(fixture, ONE);
		await seed.handle.stop();
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${seed.handle.stderrText().slice(-600)}`);
	} finally {
		await seed.handle.stop();
	}
	const priorFiles = listSessionFiles(storage);
	assert.equal(priorFiles.length, 1, "the seed boot leaves exactly one session file");
	const priorFile = priorFiles[0];

	const { store, id } = supervisorApprovals(fixture, "Restart the gateway");
	const recoverPids = [];
	const { handle, replies } = spawnSupervised(fixture, {
		recoverApprovals: () => {
			recoverPids.push(handle.child.pid);
			return store.recoverOnBoot().length;
		},
	});
	try {
		assert.ok(
			handle.child.spawnargs.includes(priorFile),
			"the supervised boot resumes the prior session",
		);
		providerDelayMs = 3000;
		const requestsBefore = providerRequests.length;
		await injectThroughClient(handle, SLOW);
		await waitFor(
			"the slow turn to reach the provider",
			() => providerRequests.length === requestsBefore + 1,
			20_000,
		);

		const oldPid = handle.child.pid;
		await handle.restart({ fresh: true });
		providerDelayMs = 0;
		assert.notEqual(handle.child.pid, oldPid, "the restart replaced the child");
		assert.ok(
			!handle.child.spawnargs.includes("--session"),
			"a fresh restart must not carry the resume reference",
		);
		assert.deepEqual(recoverPids, [oldPid], "the recovery ran before the new child started");
		const record = store.get(id);
		assert.equal(record.decision, "deny", "the pending record denied fail-closed");
		assert.equal(record.reason, "gateway restarted with approvals pending");

		// The turn the restart interrupted never settled, so the window's
		// inbound parks and dispatches into the fresh session.
		handle.sendInject(PARKED, TG_SOURCE);
		await waitFor("the parked dispatch's reply", () => replies.length === 1, 20_000);
		assert.equal(
			providerRequests.length,
			requestsBefore + 2,
			"the parked message ran as its own turn in the fresh child",
		);
		await handle.stop();

		const files = listSessionFiles(storage);
		assert.equal(files.length, 2, "the fresh restart started a new session file");
		const freshFile = files.find((file) => file !== priorFile);
		assert.ok(userEntryWith([priorFile], ONE), "the prior session is untouched");
		assert.ok(
			userEntryWith([freshFile], PARKED),
			"the parked message dispatched into the fresh session",
		);
		assert.ok(
			!userEntryWith([priorFile], PARKED),
			"the fresh child does not append to the prior file",
		);
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${handle.stderrText().slice(-600)}`);
	} finally {
		providerDelayMs = 0;
		await handle.stop();
	}
});

test("supervisor: a plain restart resumes the prior session and the parked window dispatches into it", async () => {
	const fixture = makeFixture("restart-resume");
	const ONE = `GSR-RESUME-A-${process.pid}`;
	const SLOW = `GSR-RESUME-SLOW-${process.pid}`;
	const PARKED = `GSR-RESUME-PARKED-${process.pid}`;
	const storage = path.join(fixture.data, "agent", "sessions");

	const seed = spawnScoped(fixture, undefined);
	try {
		await injectAndAwaitReply(fixture, ONE);
		await seed.handle.stop();
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${seed.handle.stderrText().slice(-600)}`);
	} finally {
		await seed.handle.stop();
	}
	const priorFile = listSessionFiles(storage)[0];

	const { handle, replies } = spawnSupervised(fixture);
	try {
		assert.ok(
			handle.child.spawnargs.includes(priorFile),
			"the supervised boot resumes the prior session",
		);
		providerDelayMs = 3000;
		const requestsBefore = providerRequests.length;
		await injectThroughClient(handle, SLOW);
		await waitFor(
			"the slow turn to reach the provider",
			() => providerRequests.length === requestsBefore + 1,
			20_000,
		);

		const oldPid = handle.child.pid;
		await handle.restart();
		providerDelayMs = 0;
		assert.notEqual(handle.child.pid, oldPid, "the restart replaced the child");
		const resumeFile = handle.child.spawnargs[handle.child.spawnargs.indexOf("--session") + 1];
		assert.equal(resumeFile, priorFile, "the default restart resumes the prior session");

		handle.sendInject(PARKED, TG_SOURCE);
		await waitFor("the parked dispatch's reply", () => replies.length === 1, 20_000);
		await handle.stop();
		assert.equal(
			listSessionFiles(storage).length,
			1,
			"the resumed session grows in place — no new session file",
		);
		assert.ok(userEntryWith([priorFile], ONE), "the first turn is still in the continued session");
		assert.ok(
			userEntryWith([priorFile], PARKED),
			"the parked message dispatched into the resumed session",
		);
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${handle.stderrText().slice(-600)}`);
	} finally {
		providerDelayMs = 0;
		await handle.stop();
	}
});

test("supervisor: a clean exit still respawns — the session stays live unless drained", async () => {
	const fixture = makeFixture("clean-exit");
	const { handle, replies, timers } = spawnSupervised(fixture);
	try {
		await injectThroughClient(handle, `GSR-CLEAN-ONE-${process.pid}`);
		await waitFor("the pre-exit reply", () => replies.length === 1, 20_000);

		// RPC-mode engines exit 0 on stdin EOF — a clean exit, not a crash,
		// and the supervisor treats it like any other exit while live.
		const output = await captureGatewayStderr(async () => {
			handle.child.stdin?.end();
			await waitFor("the clean exit to schedule", () => timers.scheduled.length === 1);
		});
		assert.match(output, /engine session exited \(code 0\); respawn in 1s/);

		timers.scheduled[0].fn();
		await injectThroughClient(handle, `GSR-CLEAN-TWO-${process.pid}`);
		await waitFor("the post-respawn reply", () => replies.length === 2, 20_000);
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${handle.stderrText().slice(-600)}`);
	} finally {
		await handle.stop();
	}
});
