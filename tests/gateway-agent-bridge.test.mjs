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
import { fileURLToPath } from "node:url";

// Gateway-agent bridge: the mirrored framing discipline (pinned equal to the
// mesh protocol because a manifest entry must not import another entry's
// directory), the listener contract (inject delivers through sendUserMessage,
// the settled assistant text returns as a reply frame on the injecting
// connection, bad frames close only their own connection), and the live
// engine seam: a REAL RPC-mode engine child spawned by spawnGatewaySession
// with the bridge loaded, a fake OpenAI-compatible endpoint serving the model
// (no credentials needed), a socket round trip, and the transcript proof
// searched after graceful shutdown (user entries land in the session jsonl at
// session end in RPC mode).
//
// The suite points TORUS_HOME at a fresh sandbox before importing the modules
// and scrubs the ambient keys the resolve-ts-hook leaves for spawned children
// to inherit; PI_CODING_AGENT_SESSION_DIR redirects the child's transcripts
// into a known sandbox root.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HOME = mkdtempSync(path.join(tmpdir(), "torus-gab-home-"));
const DATA = mkdtempSync(path.join(tmpdir(), "torus-gab-data-"));
const SESSIONS = mkdtempSync(path.join(tmpdir(), "torus-gab-sess-"));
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
process.env["PI_CODING_AGENT_SESSION_DIR"] = SESSIONS;

after(() => {
	for (const [key, value] of Object.entries(PREV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(HOME, { recursive: true, force: true });
	rmSync(DATA, { recursive: true, force: true });
	rmSync(SESSIONS, { recursive: true, force: true });
});

const bridge = await import("../extensions/gateway-agent/index.ts");
const gatewaySession = await import("../extensions/gateway/session.ts");
const meshProtocol = await import("../extensions/mesh/protocol.ts");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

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

/** Collects every parsed JSONL line under a directory tree (recursive). */
const readTranscriptEntries = (dir) => {
	const out = [];
	const walk = (at) => {
		let entries;
		try {
			entries = readdirSync(at, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(at, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith(".jsonl")) {
				for (const line of readFileSync(full, "utf8").split("\n")) {
					if (!line.trim()) continue;
					try {
						out.push(JSON.parse(line));
					} catch {}
				}
			}
		}
	};
	walk(dir);
	return out;
};

const waitClosed = (socket, timeoutMs = 2000) =>
	new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("connection never closed")), timeoutMs);
		socket.once("close", () => {
			clearTimeout(timer);
			resolve();
		});
	});

/** Mock ExtensionAPI: records hook registrations and sendUserMessage calls. */
const fakePi = (handlers, sent) => ({
	on: (event, handler) => handlers.set(event, handler),
	sendUserMessage: (text) => {
		sent.push(text);
		return Promise.resolve();
	},
});

/** Starts the bridge against a mock pi and returns the seams the tests drive. */
function startMockBridge(socketPath) {
	const handlers = new Map();
	const sent = [];
	bridge.registerGatewayAgentBridge(fakePi(handlers, sent), { socketPath });
	const fire = (event, payload) => handlers.get(event)(payload);
	return {
		handlers,
		sent,
		fire,
		async sessionStart() {
			fire("session_start", { reason: "startup" });
			await waitFor("the socket to bind", () => existsSync(socketPath));
		},
		shutdown() {
			fire("session_shutdown", { reason: "quit" });
		},
	};
}

/** A minimal valid structured inject source; tests spread it to vary fields. */
const TG_SOURCE = {
	channel: "telegram",
	chatId: "42",
	chatKind: "dm",
	senderId: "7",
	senderName: "Ada",
};

test("framing mirrors the mesh protocol's cap and decode discipline", () => {
	assert.equal(bridge.SIZE_CAP, meshProtocol.SIZE_CAP, "the bridge reuses the mesh size cap");
	const frame = { type: "inject", text: "hello", source: { ...TG_SOURCE, chatKind: "group" } };
	assert.equal(bridge.encodeFrame(frame), `${JSON.stringify(frame)}\n`);
	assert.deepEqual(bridge.decodeFrame(bridge.encodeFrame(frame)), frame);
	// Unknown extra fields are dropped (forward compatibility).
	assert.deepEqual(bridge.decodeFrame(`{"type":"inject","text":"hi","extra":1}`), {
		type: "inject",
		text: "hi",
	});
	// An oversized line is rejected before JSON parsing.
	const oversized = `{"type":"inject","text":"${"x".repeat(bridge.SIZE_CAP)}"}`;
	assert.throws(() => bridge.decodeFrame(oversized), /SIZE_CAP/);
	assert.throws(
		() => bridge.encodeFrame({ type: "reply", text: "x".repeat(bridge.SIZE_CAP) }),
		/SIZE_CAP/,
	);
	assert.throws(() => bridge.decodeFrame("{nope"), /malformed frame JSON/);
	assert.throws(() => bridge.decodeFrame(`{"type":"teleport"}`), /unknown frame type/);
	assert.throws(() => bridge.decodeFrame(`{"type":"inject","text":""}`), /non-empty text/);
});

test("the inject source is a structured telegram object that round-trips with every optional field set", () => {
	const source = {
		...TG_SOURCE,
		chatKind: "group",
		topicId: "9",
		messageId: "m-1",
		accountId: "acct-1",
	};
	const frame = { type: "inject", text: "hi", source, deliverAs: "steer" };
	assert.deepEqual(bridge.decodeFrame(bridge.encodeFrame(frame)), frame);
	// A minimal source round-trips without inventing keys.
	assert.deepEqual(
		bridge.decodeFrame(bridge.encodeFrame({ type: "inject", text: "hi", source: TG_SOURCE })),
		{
			type: "inject",
			text: "hi",
			source: TG_SOURCE,
		},
	);
	// The source stays optional: a bare inject still validates.
	assert.deepEqual(bridge.decodeFrame(`{"type":"inject","text":"hi"}`), {
		type: "inject",
		text: "hi",
	});
});

test("inject source validation rejects missing or mistyped identity fields", () => {
	const cases = [
		[{ chatKind: "dm", senderId: "7", senderName: "Ada" }, /channel must be "telegram"/],
		[{ ...TG_SOURCE, channel: "discord" }, /channel must be "telegram"/],
		[{ ...TG_SOURCE, chatId: undefined }, /chatId/],
		[{ ...TG_SOURCE, chatId: "" }, /chatId/],
		[{ ...TG_SOURCE, chatKind: undefined }, /chatKind/],
		[{ ...TG_SOURCE, chatKind: "channel" }, /chatKind/],
		[{ ...TG_SOURCE, senderId: undefined }, /senderId/],
		[{ ...TG_SOURCE, senderName: undefined }, /senderName/],
		[{ ...TG_SOURCE, senderName: 7 }, /senderName/],
		[{ ...TG_SOURCE, topicId: 9 }, /topicId/],
		[{ ...TG_SOURCE, messageId: 1 }, /messageId/],
		[{ ...TG_SOURCE, accountId: 1 }, /accountId/],
		["telegram dm from 42", /source/],
		[42, /source/],
	];
	for (const [source, pattern] of cases) {
		assert.throws(
			() => bridge.decodeFrame(JSON.stringify({ type: "inject", text: "hi", source })),
			pattern,
			`expected ${JSON.stringify(source)} to be rejected`,
		);
	}
});

test("inject deliverAs accepts steer and followUp and rejects anything else", () => {
	for (const deliverAs of ["steer", "followUp"]) {
		assert.deepEqual(
			bridge.decodeFrame(JSON.stringify({ type: "inject", text: "hi", deliverAs })),
			{
				type: "inject",
				text: "hi",
				deliverAs,
			},
		);
	}
	assert.throws(
		() => bridge.decodeFrame(`{"type":"inject","text":"hi","deliverAs":"now"}`),
		/deliverAs/,
	);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"inject","text":"hi","deliverAs":1}`),
		/deliverAs/,
	);
});

test("reply frames carry a routing target, silent, and replyToMessageId", () => {
	const frame = {
		type: "reply",
		text: "done",
		target: { chatId: "42", topicId: "9" },
		silent: true,
		replyToMessageId: "m-1",
	};
	assert.deepEqual(bridge.decodeFrame(bridge.encodeFrame(frame)), frame);
	assert.deepEqual(
		bridge.decodeFrame(
			JSON.stringify({ type: "reply", text: "done", target: { chatId: "42" }, silent: false }),
		),
		{ type: "reply", text: "done", target: { chatId: "42" }, silent: false },
	);
	// Plain replies (today's shape) still validate.
	assert.deepEqual(bridge.decodeFrame(`{"type":"reply","text":"hi"}`), {
		type: "reply",
		text: "hi",
	});
	assert.throws(
		() => bridge.decodeFrame(`{"type":"reply","text":"x","target":{}}`),
		/target requires a non-empty chatId/,
	);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"reply","text":"x","target":{"chatId":42}}`),
		/target requires a non-empty chatId/,
	);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"reply","text":"x","target":"42"}`),
		/target must be a target object/,
	);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"reply","text":"x","target":{"chatId":"42","topicId":9}}`),
		/topicId/,
	);
	assert.throws(() => bridge.decodeFrame(`{"type":"reply","text":"x","silent":"yes"}`), /silent/);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"reply","text":"x","replyToMessageId":7}`),
		/replyToMessageId/,
	);
});

test("progress frames validate the six kinds and their optional strings", () => {
	for (const kind of ["start", "tool", "plan", "headline", "wait", "finalize"]) {
		const frame = { type: "progress", kind, label: "L", text: "T", args: "A" };
		assert.deepEqual(bridge.decodeFrame(bridge.encodeFrame(frame)), frame);
		assert.deepEqual(bridge.decodeFrame(JSON.stringify({ type: "progress", kind })), {
			type: "progress",
			kind,
		});
	}
	assert.throws(() => bridge.decodeFrame(`{"type":"progress"}`), /progress frame kind/);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"progress","kind":"stop"}`),
		/progress frame kind/,
	);
	assert.throws(() => bridge.decodeFrame(`{"type":"progress","kind":"tool","label":1}`), /label/);
	assert.throws(() => bridge.decodeFrame(`{"type":"progress","kind":"tool","text":1}`), /text/);
	assert.throws(() => bridge.decodeFrame(`{"type":"progress","kind":"tool","args":1}`), /args/);
});

test("typing frames validate both actions and reject anything else", () => {
	for (const action of ["start", "stop"]) {
		const frame = { type: "typing", action };
		assert.deepEqual(bridge.decodeFrame(bridge.encodeFrame(frame)), frame);
	}
	// Unknown extra fields are dropped (forward compatibility).
	assert.deepEqual(bridge.decodeFrame(`{"type":"typing","action":"stop","extra":1}`), {
		type: "typing",
		action: "stop",
	});
	assert.throws(() => bridge.decodeFrame(`{"type":"typing"}`), /typing frame action/);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"typing","action":"pause"}`),
		/typing frame action/,
	);
	assert.throws(() => bridge.decodeFrame(`{"type":"typing","action":1}`), /typing frame action/);
});

test("react frames require emoji and messageId and carry an optional target", () => {
	assert.deepEqual(bridge.decodeFrame(`{"type":"react","emoji":"👍","messageId":"m-1"}`), {
		type: "react",
		emoji: "👍",
		messageId: "m-1",
	});
	const frame = {
		type: "react",
		emoji: "🎯",
		messageId: "m-2",
		target: { chatId: "42", topicId: "9" },
	};
	assert.deepEqual(bridge.decodeFrame(bridge.encodeFrame(frame)), frame);
	assert.throws(() => bridge.decodeFrame(`{"type":"react","messageId":"m-1"}`), /emoji/);
	assert.throws(() => bridge.decodeFrame(`{"type":"react","emoji":"👍"}`), /messageId/);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"react","emoji":"👍","messageId":"m-1","target":{}}`),
		/target/,
	);
});

test("media frames require a known kind and exactly one of path or url", () => {
	const pathOnly = {
		type: "media",
		kind: "photo",
		path: "/tmp/x.jpg",
		caption: "cap",
		target: { chatId: "42" },
	};
	assert.deepEqual(bridge.decodeFrame(bridge.encodeFrame(pathOnly)), pathOnly);
	const urlOnly = { type: "media", kind: "document", url: "https://example.org/x.pdf" };
	assert.deepEqual(bridge.decodeFrame(bridge.encodeFrame(urlOnly)), urlOnly);
	assert.deepEqual(bridge.decodeFrame(`{"type":"media","kind":"voice","path":"/tmp/x.ogg"}`), {
		type: "media",
		kind: "voice",
		path: "/tmp/x.ogg",
	});
	assert.throws(
		() => bridge.decodeFrame(`{"type":"media","kind":"photo"}`),
		/exactly one of path or url/,
	);
	assert.throws(
		() =>
			bridge.decodeFrame(
				`{"type":"media","kind":"photo","path":"/a","url":"https://example.org/a"}`,
			),
		/exactly one of path or url/,
	);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"media","kind":"sticker","path":"/a"}`),
		/media frame kind/,
	);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"media","kind":"photo","path":1}`),
		/path must be a string/,
	);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"media","kind":"photo","url":1}`),
		/url must be a string/,
	);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"media","kind":"photo","path":"/a","caption":1}`),
		/caption/,
	);
	assert.throws(
		() => bridge.decodeFrame(`{"type":"media","kind":"photo","path":"/a","target":{}}`),
		/target/,
	);
});

test("the bridge is registered in pi.extensions", () => {
	assert.ok(
		pkg.pi.extensions.includes("./extensions/gateway-agent"),
		"the manifest must carry the bridge extension",
	);
});

test("without GATEWAY_BRIDGE_SOCKET nothing registers", () => {
	const handlers = new Map();
	bridge.default(fakePi(handlers, []));
	assert.equal(handlers.size, 0, "no hooks attach when the socket env is absent");
});

test("inject delivers through sendUserMessage; the settled assistant text returns as a reply frame", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-a.sock`);
	const mock = startMockBridge(socketPath);
	await mock.sessionStart();
	assert.ok(
		mock.handlers.has("message_end") && mock.handlers.has("agent_settled"),
		"the capture hooks must be registered",
	);

	const client = await connect(socketPath);
	client.write(bridge.encodeFrame({ type: "inject", text: "INJECT-ONE", source: TG_SOURCE }));
	await waitFor("the inject to deliver", () => mock.sent.length > 0);
	assert.deepEqual(mock.sent, ["INJECT-ONE"]);

	mock.fire("message_end", {
		message: { role: "assistant", content: [{ type: "text", text: "SETTLED-REPLY" }] },
	});
	mock.fire("agent_settled", { aborted: false });
	const [reply] = await readFrames(client, 1);
	assert.deepEqual(reply, {
		type: "reply",
		text: "SETTLED-REPLY",
		target: { chatId: "42" },
	});

	// Clean teardown: the client is ended and the socket file is unlinked.
	const closed = waitClosed(client);
	mock.shutdown();
	await closed;
	await waitFor("the socket file to unlink", () => !existsSync(socketPath));
	mock.shutdown(); // idempotent
});

test("a turn whose inject carried a forum topic echoes chat and topic into the reply frame's target", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-t.sock`);
	const mock = startMockBridge(socketPath);
	await mock.sessionStart();
	try {
		const client = await connect(socketPath);
		client.write(
			bridge.encodeFrame({
				type: "inject",
				text: "TOPIC-INJECT",
				source: { ...TG_SOURCE, chatKind: "group", topicId: "9" },
			}),
		);
		await waitFor("the inject to deliver", () => mock.sent.length > 0);
		mock.fire("message_end", {
			message: { role: "assistant", content: [{ type: "text", text: "TOPIC-REPLY" }] },
		});
		mock.fire("agent_settled", { aborted: false });
		const [reply] = await readFrames(client, 1);
		assert.deepEqual(reply, {
			type: "reply",
			text: "TOPIC-REPLY",
			target: { chatId: "42", topicId: "9" },
		});
		client.destroy();
	} finally {
		mock.shutdown();
	}
});

/**
 * The expected tool-args summary for a scripted call: compact JSON, cut to
 * the ~80-char budget with an ellipsis (the JSON text of an object is
 * already single-line; string control characters arrive escaped).
 */
const expectedToolArgs = (args) => {
	const raw = JSON.stringify(args);
	return raw.length <= 80 ? raw : `${raw.slice(0, 79)}…`;
};

test("a scripted tool run emits progress and typing frames around the reply in order", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-p.sock`);
	const mock = startMockBridge(socketPath);
	await mock.sessionStart();
	try {
		const client = await connect(socketPath);
		client.write(bridge.encodeFrame({ type: "inject", text: "PROGRESS-RUN", source: TG_SOURCE }));
		await waitFor("the inject to deliver", () => mock.sent.length > 0);
		// A scripted run: the fake pi events drive the extension's subscribers.
		// The frame order pins each event's mapping (per event, not the
		// engine's real interleaving): turn_start → start + typing start,
		// tool_execution_start → tool, assistant message_start → wait, and the
		// settled run posts reply first, then finalize, then typing stop.
		const toolArgs = { path: "docs/x.md", content: "line\n".repeat(40) };
		mock.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
		mock.fire("tool_execution_start", {
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "read",
			args: toolArgs,
		});
		mock.fire("message_start", {
			type: "message_start",
			message: { role: "assistant", content: [] },
		});
		mock.fire("message_end", {
			message: { role: "assistant", content: [{ type: "text", text: "FINAL-REPLY" }] },
		});
		mock.fire("agent_settled", { aborted: false });
		const frames = await readFrames(client, 7);
		assert.deepEqual(frames, [
			{ type: "progress", kind: "start" },
			{ type: "typing", action: "start" },
			{
				type: "progress",
				kind: "tool",
				text: "read",
				args: expectedToolArgs(toolArgs),
			},
			{ type: "progress", kind: "wait", text: "Waiting for a response" },
			{ type: "reply", text: "FINAL-REPLY", target: { chatId: "42" } },
			{ type: "progress", kind: "finalize" },
			{ type: "typing", action: "stop" },
		]);
		const toolFrame = frames[2];
		assert.equal(toolFrame.args.length, 80, "the args summary caps at the ~80-char budget");
		assert.ok(!toolFrame.args.includes("\n"), "the args summary stays single-line");
		client.destroy();
	} finally {
		mock.shutdown();
	}
});

test("an aborted run emits typing stop and no finalize or reply", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-ab.sock`);
	const mock = startMockBridge(socketPath);
	await mock.sessionStart();
	try {
		const client = await connect(socketPath);
		client.write(bridge.encodeFrame({ type: "inject", text: "ABORT-RUN", source: TG_SOURCE }));
		await waitFor("the inject to deliver", () => mock.sent.length > 0);
		mock.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
		mock.fire("tool_execution_start", {
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "bash",
			args: { command: "sleep 999" },
		});
		// The run dies without a settled reply: only the typing indicator
		// winds down; the card path's settle/reconnect logic deletes the card.
		mock.fire("agent_settled", { aborted: true });
		const frames = await readFrames(client, 4);
		assert.deepEqual(frames, [
			{ type: "progress", kind: "start" },
			{ type: "typing", action: "start" },
			{ type: "progress", kind: "tool", text: "bash", args: '{"command":"sleep 999"}' },
			{ type: "typing", action: "stop" },
		]);
		await assert.rejects(readFrames(client, 1, 300), /timeout/);
		client.destroy();
	} finally {
		mock.shutdown();
	}
});

test("tool updates, ends, and non-assistant message starts emit no frames in v1", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-q.sock`);
	const mock = startMockBridge(socketPath);
	await mock.sessionStart();
	try {
		const client = await connect(socketPath);
		client.write(bridge.encodeFrame({ type: "inject", text: "QUIET-RUN", source: TG_SOURCE }));
		await waitFor("the inject to deliver", () => mock.sent.length > 0);
		mock.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
		mock.fire("tool_execution_start", {
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "bash",
			args: { command: "ls" },
		});
		// v1 emits nothing for tool progress or completion — a failed end
		// included — and nothing for user or toolResult message starts.
		mock.fire("tool_execution_update", {
			type: "tool_execution_update",
			toolCallId: "c1",
			toolName: "bash",
			args: {},
			partialResult: "partial output",
		});
		mock.fire("tool_execution_end", {
			type: "tool_execution_end",
			toolCallId: "c1",
			toolName: "bash",
			result: "boom",
			isError: true,
		});
		mock.fire("message_start", {
			type: "message_start",
			message: { role: "toolResult", content: [] },
		});
		mock.fire("message_start", { type: "message_start", message: { role: "user", content: [] } });
		const frames = await readFrames(client, 3);
		assert.deepEqual(frames, [
			{ type: "progress", kind: "start" },
			{ type: "typing", action: "start" },
			{ type: "progress", kind: "tool", text: "bash", args: '{"command":"ls"}' },
		]);
		await assert.rejects(readFrames(client, 1, 300), /timeout/);
		client.destroy();
	} finally {
		mock.shutdown();
	}
});

test("an inject rejected by a busy session posts no reply; the next inject after settle works", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-b.sock`);
	const handlers = new Map();
	const sent = [];
	let busy = true;
	bridge.registerGatewayAgentBridge(
		{
			on: (event, handler) => handlers.set(event, handler),
			sendUserMessage: (text) => {
				if (busy) return Promise.reject(new Error("agent is streaming"));
				sent.push(text);
				return Promise.resolve();
			},
		},
		{ socketPath },
	);
	handlers.get("session_start")({ reason: "startup" });
	await waitFor("the socket to bind", () => existsSync(socketPath));
	const client = await connect(socketPath);

	client.write(bridge.encodeFrame({ type: "inject", text: "BUSY-INJECT" }));
	await waitFor(
		"the busy inject to arrive at sendUserMessage",
		() => sent.includes("BUSY-INJECT") || true,
	);
	await sleep(50); // let the rejection settle: no pending, no reply
	handlers.get("message_end")({
		message: { role: "assistant", content: [{ type: "text", text: "late" }] },
	});
	handlers.get("agent_settled")({ aborted: false });
	await assert.rejects(readFrames(client, 1, 300), /timeout/);

	busy = false;
	client.write(bridge.encodeFrame({ type: "inject", text: "AFTER-SETTLE" }));
	await waitFor("the after-settle inject to deliver", () => sent.includes("AFTER-SETTLE"));
	handlers.get("message_end")({
		message: { role: "assistant", content: [{ type: "text", text: "ok-now" }] },
	});
	handlers.get("agent_settled")({ aborted: false });
	const [reply] = await readFrames(client, 1);
	assert.deepEqual(reply, { type: "reply", text: "ok-now" });
	client.destroy();
	handlers.get("session_shutdown")({ reason: "quit" });
});

test("an inject frame carrying deliverAs reaches sendUserMessage with that option; a bare inject stays bare", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-g.sock`);
	const handlers = new Map();
	const delivered = [];
	bridge.registerGatewayAgentBridge(
		{
			on: (event, handler) => handlers.set(event, handler),
			sendUserMessage: (text, options) => {
				delivered.push({ text, options });
				return Promise.resolve();
			},
		},
		{ socketPath },
	);
	handlers.get("session_start")({ reason: "startup" });
	await waitFor("the socket to bind", () => existsSync(socketPath));
	const client = await connect(socketPath);
	try {
		client.write(
			bridge.encodeFrame({ type: "inject", text: "QUEUED-TURN", deliverAs: "followUp" }),
		);
		await waitFor("the followUp inject to deliver", () => delivered.length === 1);
		assert.deepEqual(delivered[0], {
			text: "QUEUED-TURN",
			options: { deliverAs: "followUp" },
		});

		client.write(bridge.encodeFrame({ type: "inject", text: "BARE-TURN" }));
		await waitFor("the bare inject to deliver", () => delivered.length === 2);
		assert.deepEqual(delivered[1], { text: "BARE-TURN", options: undefined });
	} finally {
		client.destroy();
		handlers.get("session_shutdown")({ reason: "quit" });
	}
});

test("a bad frame closes only its own connection; the listener keeps serving", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-c.sock`);
	const mock = startMockBridge(socketPath);
	await mock.sessionStart();

	const bad = await connect(socketPath);
	bad.write("this is not json\n");
	await waitClosed(bad);

	const good = await connect(socketPath);
	good.write(bridge.encodeFrame({ type: "inject", text: "STILL-UP" }));
	await waitFor("the post-refusal inject to deliver", () => mock.sent.length > 0);
	assert.deepEqual(mock.sent, ["STILL-UP"]);

	// A pending line already past the cap can never become a frame either.
	const big = await connect(socketPath);
	big.write("x".repeat(bridge.SIZE_CAP + 1));
	await waitClosed(big);

	good.destroy();
	mock.shutdown();
});

test("the gateway sender's structured inject source round-trips a real socket into the session decoder", async () => {
	// The gateway-side sender (connectBridgeReplies) writes the wire frame a
	// raw socket peer receives; the session side's own decoder must accept
	// those bytes unchanged.
	const lines = [];
	let connected = false;
	const server = net.createServer((socket) => {
		connected = true;
		let buf = "";
		socket.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			let index = buf.indexOf("\n");
			while (index !== -1) {
				lines.push(buf.slice(0, index));
				buf = buf.slice(index + 1);
				index = buf.indexOf("\n");
			}
		});
	});
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-e.sock`);
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});
	const client = gatewaySession.connectBridgeReplies(socketPath, () => {});
	try {
		await waitFor("the gateway client to connect", () => connected);
		client.sendInject("SOURCE-ROUNDTRIP", { ...TG_SOURCE, topicId: "9", messageId: "m-1" });
		await waitFor("the inject frame to arrive", () => lines.length > 0);
		const frame = bridge.decodeFrame(lines[0]);
		assert.deepEqual(frame, {
			type: "inject",
			text: "SOURCE-ROUNDTRIP",
			source: { ...TG_SOURCE, topicId: "9", messageId: "m-1" },
		});
	} finally {
		client.close();
		server.close();
		rmSync(socketPath, { force: true });
	}
});

test("a malformed media frame closes only its own connection; the listener keeps serving", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-f.sock`);
	const mock = startMockBridge(socketPath);
	await mock.sessionStart();
	try {
		const bad = await connect(socketPath);
		bad.write(
			`${JSON.stringify({ type: "media", kind: "photo", path: "/a", url: "https://example.org/a" })}\n`,
		);
		await waitClosed(bad);

		const good = await connect(socketPath);
		try {
			good.write(bridge.encodeFrame({ type: "inject", text: "MEDIA-STILL-UP", source: TG_SOURCE }));
			await waitFor("the post-media inject to deliver", () => mock.sent.length > 0);
			assert.deepEqual(mock.sent, ["MEDIA-STILL-UP"]);
		} finally {
			good.destroy();
		}
	} finally {
		mock.shutdown();
	}
});

test("an aborted run posts no reply; a reply whose client left mid-turn is dropped and the next connect works", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-d.sock`);
	const mock = startMockBridge(socketPath);
	await mock.sessionStart();

	const clientA = await connect(socketPath);
	clientA.write(bridge.encodeFrame({ type: "inject", text: "WILL-ABORT" }));
	await waitFor("the inject to deliver", () => mock.sent.length > 0);
	mock.fire("message_end", {
		message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
	});
	mock.fire("agent_settled", { aborted: true });
	// The aborted run's only outgoing frame is the typing stop: no reply,
	// no finalize (the card path's settle/reconnect logic deletes the card).
	const [stop] = await readFrames(clientA, 1);
	assert.deepEqual(stop, { type: "typing", action: "stop" });
	await assert.rejects(readFrames(clientA, 1, 300), /timeout/);
	clientA.destroy();

	// Disconnect mid-turn: the pending reply dies with the connection, the
	// session keeps running, and the next connect gets the next reply.
	const clientB = await connect(socketPath);
	clientB.write(bridge.encodeFrame({ type: "inject", text: "MID-TURN-GONE" }));
	await waitFor("the second inject to deliver", () => mock.sent.length === 2);
	clientB.destroy();
	mock.fire("message_end", {
		message: { role: "assistant", content: [{ type: "text", text: "lost" }] },
	});
	mock.fire("agent_settled", { aborted: false }); // dropped without crashing
	await sleep(50);

	const clientC = await connect(socketPath);
	clientC.write(bridge.encodeFrame({ type: "inject", text: "NEXT-ONE" }));
	await waitFor("the third inject to deliver", () => mock.sent.length === 3);
	mock.fire("message_end", {
		message: { role: "assistant", content: [{ type: "text", text: "fresh" }] },
	});
	mock.fire("agent_settled", { aborted: false });
	const [reply] = await readFrames(clientC, 1);
	assert.deepEqual(reply, { type: "reply", text: "fresh" });
	clientC.destroy();
	mock.shutdown();
});

// ---------------------------------------------------------------------------
// Live engine seam
// ---------------------------------------------------------------------------

let providerPort = 0;
const bodies = [];
let delayMs = 0;
const provider = http.createServer((req, res) => {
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

before(async () => {
	await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
	providerPort = provider.address().port;
	// The spawner materializes {data}/agent; the fake provider rides the
	// models.json the agent dir carries (no credentials anywhere).
	mkdirSync(path.join(DATA, "agent"), { recursive: true });
	writeFileSync(
		path.join(DATA, "agent", "models.json"),
		JSON.stringify({
			providers: {
				gabpin: {
					baseUrl: `http://127.0.0.1:${providerPort}/v1`,
					api: "openai-completions",
					apiKey: "dummy",
					models: [{ id: "fake-1", name: "Fake 1", contextWindow: 32768, maxTokens: 1024 }],
				},
			},
		}),
	);
});

after(() => {
	provider.close();
});

test("live engine: inject reaches the transcript as a user message and the settled reply returns as a frame", async () => {
	const MARKER = `GAB-LIVE-PROBE-${process.pid}`;
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-live.sock`);
	const handle = gatewaySession.spawnGatewaySession({
		data: DATA,
		specPath: path.join(DATA, "agent-spec.json"),
		socketPath,
		model: "gabpin/fake-1",
		graceMs: 3000,
	});
	assert.equal(handle.agentDir, path.join(DATA, "agent"));
	assert.equal(handle.socketPath, socketPath);
	try {
		await waitFor("the bridge socket to bind", () => existsSync(socketPath), 20_000);
		const client = await connect(socketPath);
		client.write(bridge.encodeFrame({ type: "inject", text: MARKER, source: TG_SOURCE }));
		// The settled run's full frame sequence over a real engine child: the
		// reply lands fourth, after the start/typing-start/wait run-along
		// frames, and the finalize + typing stop follow it.
		const frames = await readFrames(client, 6, 20_000);
		assert.deepEqual(frames, [
			{ type: "progress", kind: "start" },
			{ type: "typing", action: "start" },
			{ type: "progress", kind: "wait", text: "Waiting for a response" },
			{ type: "reply", text: "ok", target: { chatId: "42" } },
			{ type: "progress", kind: "finalize" },
			{ type: "typing", action: "stop" },
		]);
		client.destroy();

		// Graceful stop first: RPC-mode transcripts flush user entries at
		// session end, so the transcript proof is only valid after this.
		await handle.stop();
		const entries = readTranscriptEntries(SESSIONS);
		const userEntry = entries.find(
			(entry) => entry?.message?.role === "user" && JSON.stringify(entry).includes(MARKER),
		);
		assert.ok(
			userEntry,
			`the injected text must land in the session jsonl as a user message; entry types seen: ${[
				...new Set(entries.map((entry) => String(entry?.type))),
			].join(",")}; stderr: ${handle.stderrText().slice(-600)}`,
		);
		assert.ok(!existsSync(socketPath), "a stopped session unlinks its bridge socket");
	} catch (error) {
		throw new Error(`${error.message}; stderr: ${handle.stderrText().slice(-600)}`);
	} finally {
		await handle.stop();
	}
});

test("live engine: a disconnect mid-turn leaves the session usable and the next connect works", async () => {
	const socketPath = path.join(tmpdir(), `torus-gab-${process.pid}-live2.sock`);
	const handle = gatewaySession.spawnGatewaySession({
		data: DATA,
		specPath: path.join(DATA, "agent-spec.json"),
		socketPath,
		model: "gabpin/fake-1",
		graceMs: 3000,
	});
	try {
		await waitFor("the bridge socket to bind", () => existsSync(socketPath), 20_000);
		const clientA = await connect(socketPath);
		delayMs = 600;
		const before = bodies.length;
		clientA.write(bridge.encodeFrame({ type: "inject", text: "SLOW-TURN" }));
		await waitFor("the slow turn to reach the model", () => bodies.length > before, 20_000);
		clientA.destroy();
		delayMs = 0;
		// Let the in-flight turn settle; its reply has no client and is dropped.
		await sleep(900);
		assert.ok(handle.child.exitCode === null, "the child must survive the client disconnect");

		const clientB = await connect(socketPath);
		clientB.write(bridge.encodeFrame({ type: "inject", text: "NEXT-CONNECT" }));
		await waitFor("the next turn to reach the model", () => bodies.length > before + 1, 20_000);
		// The reply lands after the run-along frames of the new turn.
		const frames = await readFrames(clientB, 4, 20_000);
		assert.deepEqual(frames[3], { type: "reply", text: "ok" });
		clientB.destroy();
	} finally {
		delayMs = 0;
		await handle.stop();
	}
});

test("session-side typing decoding mirrors the bridge's typing frame", () => {
	for (const action of ["start", "stop"]) {
		assert.deepEqual(gatewaySession.decodeTypingFrame(JSON.stringify({ type: "typing", action })), {
			type: "typing",
			action,
		});
	}
	assert.equal(gatewaySession.decodeTypingFrame('{"type":"typing"}'), undefined);
	assert.equal(gatewaySession.decodeTypingFrame('{"type":"typing","action":"pause"}'), undefined);
	assert.equal(gatewaySession.decodeTypingFrame('{"type":"typing","action":1}'), undefined);
	assert.equal(gatewaySession.decodeTypingFrame('{"type":"progress","kind":"start"}'), undefined);
	assert.equal(gatewaySession.decodeTypingFrame("not json"), undefined);
});

test("session-side progress decoding mirrors the bridge's frame union", () => {
	const kinds = ["start", "tool", "plan", "headline", "wait", "finalize"];
	for (const kind of kinds) {
		assert.deepEqual(
			gatewaySession.decodeProgressFrame(JSON.stringify({ type: "progress", kind })),
			{
				type: "progress",
				kind,
			},
		);
	}
	assert.deepEqual(
		gatewaySession.decodeProgressFrame(
			'{"type":"progress","kind":"tool","text":"Search","args":"q=x"}',
		),
		{ type: "progress", kind: "tool", text: "Search", args: "q=x" },
	);
	assert.equal(gatewaySession.decodeProgressFrame('{"type":"progress"}'), undefined);
	assert.equal(gatewaySession.decodeProgressFrame('{"type":"progress","kind":"stop"}'), undefined);
	assert.equal(
		gatewaySession.decodeProgressFrame('{"type":"progress","kind":"tool","label":1}'),
		undefined,
	);
	assert.equal(
		gatewaySession.decodeProgressFrame('{"type":"progress","kind":"tool","text":1}'),
		undefined,
	);
	assert.equal(
		gatewaySession.decodeProgressFrame('{"type":"progress","kind":"tool","args":1}'),
		undefined,
	);
	assert.equal(gatewaySession.decodeProgressFrame("not json"), undefined);
});
