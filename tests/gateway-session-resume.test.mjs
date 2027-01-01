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
const provider = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk) => (body += chunk));
	req.on("end", () => {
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
