import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Mesh listener invariants: the first line must be a valid auth frame within
// the line timeout, compared against the project mesh secret; refused
// connections never reach sendUserMessage; delivered text arrives as a
// steered user message prefixed with the `[torus mesh] from` header — the
// sender identity renders its display fields, an unidentified sender says
// so — and the receiver caps frame size and per-connection
// bursts; the extension registers its hooks and peer record only with the
// knob on, re-binds on session replacement, and tears the record and socket
// down on shutdown.
//
// The suite points TORUS_HOME at a fresh sandbox before importing the
// modules and scrubs TORUS_AGENT/TORUS_PLATFORM (the resolve-ts-hook does
// not scrub them, and the peer record and platform gate read them).
const HOME = mkdtempSync(path.join(tmpdir(), "torus-mesh-server-test-"));
const PREV = {};
for (const key of ["TORUS_HOME", "TORUS_AGENT", "TORUS_PLATFORM", "TORUS_MESH"]) {
	PREV[key] = process.env[key];
	delete process.env[key];
}
process.env.TORUS_HOME = HOME;

const state = await import("../extensions/mesh/state.ts");
const { meshInboundText, startMeshListener } = await import("../extensions/mesh/server.ts");
const meshIndex = await import("../extensions/mesh/index.ts");
const { projectKeyFor } = await import("../extensions/fsutil.ts");
const net = await import("node:net");

const SOCKETS_DIR = path.join(HOME, "mesh", "sockets");
const { secret: TOKEN } = state.loadOrMintSecret();

after(() => {
	for (const [key, value] of Object.entries(PREV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(HOME, { recursive: true, force: true });
});

const waitFor = async (fn, timeoutMs = 2000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("condition not met within timeout");
};

/** A client connection over the real Unix socket. */
const connect = (sockPath) =>
	new Promise((resolve, reject) => {
		const socket = net.connect(sockPath);
		socket.once("error", reject);
		socket.once("connect", () => resolve(socket));
	});

const send = (socket, frame) => socket.write(`${JSON.stringify(frame)}\n`);

/** Resolves with the first `count` NDJSON frames the server sends back. */
const readFrames = (socket, count, timeoutMs = 2000) =>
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
				if (frames.length === count) {
					finish(null);
					return;
				}
				index = buf.indexOf("\n");
			}
		};
		const timer = setTimeout(() => finish("timeout waiting for frames"), timeoutMs);
		const onClose = () => finish("socket closed early");
		socket.on("data", onData);
		socket.once("close", onClose);
		socket.once("end", onClose);
	});

/** Resolves when the server half-closes the connection (refusals end it). */
const waitServerClose = (socket) =>
	new Promise((resolve, reject) => {
		if (socket.readableEnded || socket.destroyed) return resolve();
		const timer = setTimeout(() => reject(new Error("server never closed the connection")), 2000);
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		socket.once("end", done);
		socket.once("close", done);
	});

const fakeCtx = (sessionId) => ({ sessionManager: { getSessionId: () => sessionId } });

const startListener = async (overrides = {}) => {
	const sent = [];
	const handle = startMeshListener({
		pi: { sendUserMessage: (text, options) => sent.push({ text, options }) },
		ctx: fakeCtx(overrides.sessionId ?? "mesh-srv"),
		lineTimeoutMs: 250,
		...overrides,
	});
	await handle.ready;
	return { handle, sent };
};

const closeListener = async ({ handle, socket }) => {
	if (socket) socket.destroy();
	handle.close();
};

test("auth + message delivers through sendUserMessage as steer", async () => {
	const listener = await startListener({ sessionId: "mesh-happy" });
	try {
		const socket = await connect(listener.handle.sockPath);
		send(socket, { type: "auth", token: TOKEN });
		send(socket, { type: "message", text: "mesh hello from a peer" });
		const [ack] = await readFrames(socket, 1);
		assert.equal(ack.type, "ack");
		assert.equal(ack.status, "delivered");
		assert.equal(listener.sent.length, 1, "exactly one injection call");
		assert.equal(
			listener.sent[0].text,
			"[torus mesh] message from a peer that did not identify itself\n\nmesh hello from a peer",
		);
		assert.deepEqual(listener.sent[0].options, { deliverAs: "steer" });
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("a message frame with a sender identity renders the [torus mesh] from header", async () => {
	const listener = await startListener({ sessionId: "mesh-from" });
	try {
		const socket = await connect(listener.handle.sockPath);
		send(socket, { type: "auth", token: TOKEN });
		send(socket, {
			type: "message",
			text: "mesh hello from a peer",
			from: {
				id: "peer-1",
				title: "lead session",
				kind: "interactive",
				agent: "leader",
				model: "glm-test",
			},
		});
		const [ack] = await readFrames(socket, 1);
		assert.equal(ack.status, "delivered");
		assert.equal(
			listener.sent[0].text,
			'[torus mesh] from "lead session" (id: peer-1, kind: interactive, agent: leader, model: glm-test)\n\nmesh hello from a peer',
		);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("meshInboundText drops empty optional sender fields and names unnamed sessions", () => {
	assert.equal(
		meshInboundText("body", { id: "p1", title: "", kind: "delegation" }),
		"[torus mesh] from (unnamed session) (id: p1, kind: delegation)\n\nbody",
	);
	assert.equal(
		meshInboundText("body"),
		"[torus mesh] message from a peer that did not identify itself\n\nbody",
	);
});

test("wrong token is refused with no injection and the connection ends", async () => {
	const listener = await startListener({ sessionId: "mesh-wrong" });
	try {
		const socket = await connect(listener.handle.sockPath);
		send(socket, { type: "auth", token: `${TOKEN}00` });
		const [ack] = await readFrames(socket, 1);
		assert.equal(ack.type, "ack");
		assert.equal(ack.status, "refused");
		assert.match(ack.reason, /auth failed/);
		assert.equal(listener.sent.length, 0, "refused connections never inject");
		await waitServerClose(socket);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("malformed first line is refused", async () => {
	const listener = await startListener({ sessionId: "mesh-malformed" });
	try {
		const socket = await connect(listener.handle.sockPath);
		socket.write("this is not json\n");
		const [ack] = await readFrames(socket, 1);
		assert.equal(ack.status, "refused");
		assert.match(ack.reason, /malformed/i);
		assert.equal(listener.sent.length, 0);
		await waitServerClose(socket);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("a non-auth first frame is refused", async () => {
	const listener = await startListener({ sessionId: "mesh-noauth" });
	try {
		const socket = await connect(listener.handle.sockPath);
		send(socket, { type: "message", text: "skipped auth" });
		const [ack] = await readFrames(socket, 1);
		assert.equal(ack.status, "refused");
		assert.match(ack.reason, /auth/);
		assert.equal(listener.sent.length, 0);
		await waitServerClose(socket);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("a silent connection is refused after the (injectable) first-line timeout", async () => {
	const listener = await startListener({ sessionId: "mesh-timeout", lineTimeoutMs: 60 });
	try {
		const socket = await connect(listener.handle.sockPath);
		const [ack] = await readFrames(socket, 1);
		assert.equal(ack.status, "refused");
		assert.match(ack.reason, /timed out/);
		assert.equal(listener.sent.length, 0);
		await waitServerClose(socket);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("empty text is refused with a reason", async () => {
	const listener = await startListener({ sessionId: "mesh-empty" });
	try {
		const socket = await connect(listener.handle.sockPath);
		send(socket, { type: "auth", token: TOKEN });
		send(socket, { type: "message", text: "" });
		const acks = await readFrames(socket, 1);
		assert.equal(acks[0].status, "refused");
		assert.match(acks[0].reason, /non-empty/);
		assert.equal(listener.sent.length, 0);
		await waitServerClose(socket);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("an over-size message is refused with the size reason before decode", async () => {
	const listener = await startListener({ sessionId: "mesh-oversize" });
	try {
		const socket = await connect(listener.handle.sockPath);
		send(socket, { type: "auth", token: TOKEN });
		socket.write(`${JSON.stringify({ type: "message", text: "x".repeat(40000) })}\n`);
		const [ack] = await readFrames(socket, 1);
		assert.equal(ack.status, "refused");
		assert.match(ack.reason, /size cap/);
		assert.equal(listener.sent.length, 0);
		await waitServerClose(socket);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("the 11th rapid message on one connection is refused with the burst reason", async () => {
	const listener = await startListener({ sessionId: "mesh-burst" });
	try {
		const socket = await connect(listener.handle.sockPath);
		send(socket, { type: "auth", token: TOKEN });
		for (let i = 0; i < 11; i += 1) {
			send(socket, { type: "message", text: `burst ${i}` });
		}
		const acks = await readFrames(socket, 11);
		assert.equal(acks.length, 11);
		for (let i = 0; i < 10; i += 1) {
			assert.equal(acks[i].status, "delivered", `message ${i + 1} delivered`);
		}
		assert.equal(acks[10].status, "refused", "the 11th message hits the burst cap");
		assert.match(acks[10].reason, /burst/);
		assert.equal(listener.sent.length, 10, "only admitted messages inject");
		await waitServerClose(socket);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("the burst cap spans connections: the 11th fresh-connection send is refused", async () => {
	// One guard per listener, not per connection: the client is
	// one-connection-per-send, so a guard scoped to serveConnection reset on
	// every reconnect and this case delivered all 11 messages. The cap binds
	// the receiving session, so reconnect-per-message buys no fresh budget.
	const listener = await startListener({ sessionId: "mesh-burst-reconnect" });
	try {
		for (let i = 0; i < 10; i += 1) {
			const socket = await connect(listener.handle.sockPath);
			send(socket, { type: "auth", token: TOKEN });
			send(socket, { type: "message", text: `reconnect ${i}` });
			const [ack] = await readFrames(socket, 1);
			assert.equal(ack.status, "delivered", `connection ${i + 1} delivers`);
			socket.destroy();
		}
		const socket = await connect(listener.handle.sockPath);
		send(socket, { type: "auth", token: TOKEN });
		send(socket, { type: "message", text: "reconnect 10" });
		const [ack] = await readFrames(socket, 1);
		assert.equal(ack.status, "refused", "the 11th fresh connection hits the burst cap");
		assert.match(ack.reason, /burst/);
		assert.equal(listener.sent.length, 10, "only the admitted messages inject");
		await waitServerClose(socket);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

test("a subscribe-idle frame with its requester is stored and acked ready", async () => {
	const listener = await startListener({ sessionId: "mesh-idle" });
	try {
		const socket = await connect(listener.handle.sockPath);
		send(socket, { type: "auth", token: TOKEN });
		send(socket, {
			type: "subscribe-idle",
			requester: { id: "mesh-idle-requester", sock: "/mesh/sockets/mesh-idle-requester.sock" },
		});
		const [ready] = await readFrames(socket, 1);
		assert.equal(ready.type, "ready");
		assert.deepEqual(
			state.readSubscriptions("mesh-idle").map((entry) => entry.requester),
			[{ id: "mesh-idle-requester", sock: "/mesh/sockets/mesh-idle-requester.sock" }],
			"the requester is stored in the watched peer's sidecar",
		);
		socket.destroy();
	} finally {
		await closeListener(listener);
	}
});

const fakePi = (handlers) => ({
	on: (event, handler) => handlers.set(event, handler),
	sendUserMessage() {},
	getSessionName: () => "mesh test session",
	registerTool() {},
	registerCommand() {},
});

test("TORUS_MESH=0 registers nothing: no hooks, no socket, no registry entry", () => {
	const handlers = new Map();
	const socketDirBefore = existsSync(SOCKETS_DIR) ? readdirSync(SOCKETS_DIR).sort() : null;
	process.env.TORUS_MESH = "0";
	try {
		meshIndex.default(fakePi(handlers));
	} finally {
		delete process.env.TORUS_MESH;
	}
	assert.equal(handlers.size, 0, "no hooks attach when the knob is off");
	const socketDirAfter = existsSync(SOCKETS_DIR) ? readdirSync(SOCKETS_DIR).sort() : null;
	assert.deepEqual(socketDirAfter, socketDirBefore, "no socket binds when the knob is off");
	const registryFile = path.join(
		HOME,
		"state",
		projectKeyFor(process.cwd()),
		"mesh",
		"registry.json",
	);
	assert.ok(!existsSync(registryFile), "no registry entry is written when the knob is off");
});

test("session_start upserts the own peer record; session_shutdown removes it and unlinks the socket", async () => {
	const handlers = new Map();
	meshIndex.default(fakePi(handlers));
	assert.ok(handlers.has("session_start"), "session_start hook registered");
	assert.ok(handlers.has("session_shutdown"), "session_shutdown hook registered");

	const ctx = {
		sessionManager: { getSessionId: () => "mesh-sess-a" },
		model: { id: "test-model" },
	};
	handlers.get("session_start")({ reason: "startup" }, ctx);
	await waitFor(() => existsSync(state.meshSocketPath("mesh-sess-a")));

	const own = state.readRegistry().find((peer) => peer.id === "mesh-sess-a");
	assert.ok(own, "own peer record present");
	assert.equal(own.kind, "interactive", "main-session record is interactive");
	assert.equal(own.pid, process.pid);
	assert.equal(own.project, projectKeyFor(process.cwd()));
	assert.equal(own.cwd, process.cwd());
	assert.equal(own.sock, state.meshSocketPath("mesh-sess-a"));
	assert.equal(own.title, "mesh test session");
	assert.equal(own.agent, "");
	assert.equal(own.model, "test-model");

	handlers.get("session_shutdown")({ reason: "quit" }, ctx);
	assert.ok(
		!state.readRegistry().some((peer) => peer.id === "mesh-sess-a"),
		"shutdown removes the record",
	);
	assert.ok(!existsSync(state.meshSocketPath("mesh-sess-a")), "shutdown unlinks the socket");
});

test("session_start sweeps stale registry entries and leaves unregistered sockets alone", async () => {
	const deadPid = await new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
		child.on("exit", () => resolve(child.pid));
		child.on("error", reject);
	});
	const deadSock = path.join(SOCKETS_DIR, "mesh-dead.sock");
	const liveSock = path.join(SOCKETS_DIR, "mesh-live.sock");
	const orphanSock = path.join(SOCKETS_DIR, "mesh-orphan.sock");
	const base = {
		project: projectKeyFor(process.cwd()),
		cwd: process.cwd(),
		title: "planted",
		kind: "interactive",
		agent: "",
		model: "",
		startedAt: 1_800_000_000_000,
		subscriptions: [],
	};
	writeFileSync(deadSock, "");
	writeFileSync(liveSock, "");
	writeFileSync(orphanSock, "");
	state.upsertPeer({ ...base, id: "mesh-dead", pid: deadPid, sock: deadSock });
	state.upsertPeer({ ...base, id: "mesh-live", pid: process.pid, sock: liveSock });

	const handlers = new Map();
	meshIndex.default(fakePi(handlers));
	const ctx = fakeCtx("mesh-sess-b");
	handlers.get("session_start")({ reason: "startup" }, ctx);
	try {
		await waitFor(() => existsSync(state.meshSocketPath("mesh-sess-b")));

		const peers = state.readRegistry();
		assert.ok(!peers.some((peer) => peer.id === "mesh-dead"), "dead-pid peer swept");
		assert.ok(
			peers.some((peer) => peer.id === "mesh-live"),
			"live peer kept",
		);
		assert.ok(
			peers.some((peer) => peer.id === "mesh-sess-b"),
			"own peer registered before the sweep",
		);
		assert.ok(!existsSync(deadSock), "dead peer's socket unlinked");
		assert.ok(
			existsSync(orphanSock),
			"an unregistered socket stays: the sweep never scans the shared socket dir",
		);
		assert.ok(existsSync(liveSock), "live peer's socket kept");
		assert.ok(existsSync(state.meshSocketPath("mesh-sess-b")), "own socket survives the sweep");
	} finally {
		// Teardown must run even when the assertions fail: a live listener
		// would hold the runner open.
		handlers.get("session_shutdown")({ reason: "quit" }, ctx);
	}
});

test("a session replacement replaces the registry record, not just the socket", async () => {
	const handlers = new Map();
	meshIndex.default(fakePi(handlers));
	const firstCtx = fakeCtx("mesh-replace-a");
	handlers.get("session_start")({ reason: "startup" }, firstCtx);
	await waitFor(() => existsSync(state.meshSocketPath("mesh-replace-a")));
	assert.ok(
		state.readRegistry().some((peer) => peer.id === "mesh-replace-a"),
		"the first id is registered",
	);

	// A replacement start under a different session id: the old record would
	// linger pointing at the replaced session.
	try {
		handlers.get("session_start")({ reason: "reload" }, fakeCtx("mesh-replace-b"));
		await waitFor(() => existsSync(state.meshSocketPath("mesh-replace-b")));

		const ids = state.readRegistry().map((peer) => peer.id);
		assert.ok(ids.includes("mesh-replace-b"), "the new id is registered");
		assert.ok(!ids.includes("mesh-replace-a"), "the replaced session's old record is gone");
	} finally {
		// Teardown must run even when the assertions fail: a live listener
		// would hold the runner open.
		handlers.get("session_shutdown")({ reason: "quit" }, fakeCtx("mesh-replace-b"));
	}
});

test("a second session_start re-binds idempotently over a live listener", async () => {
	const handlers = new Map();
	meshIndex.default(fakePi(handlers));
	const ctx = fakeCtx("mesh-sess-c");
	handlers.get("session_start")({ reason: "startup" }, ctx);
	await waitFor(() => existsSync(state.meshSocketPath("mesh-sess-c")));
	const first = await connect(state.meshSocketPath("mesh-sess-c"));
	first.destroy();

	// A replacement start (reload) closes the old listener before binding again.
	handlers.get("session_start")({ reason: "reload" }, ctx);
	await waitFor(() => existsSync(state.meshSocketPath("mesh-sess-c")));
	const second = await connect(state.meshSocketPath("mesh-sess-c"));
	second.destroy();

	const own = state.readRegistry().filter((peer) => peer.id === "mesh-sess-c");
	assert.equal(own.length, 1, "the re-bind upserts one record, not two");
	handlers.get("session_shutdown")({ reason: "quit" }, ctx);
	assert.ok(!existsSync(state.meshSocketPath("mesh-sess-c")));
});
