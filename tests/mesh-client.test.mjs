import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Mesh client invariants: listPeers returns only live registry peers (pid
// alive AND socket file present) excluding the calling session, resolvePeers
// walks exact id, unique id prefix, then exact unique title and refuses
// ambiguity, and sendTo runs the v1 connection (first-line auth, per-frame
// responses, refused acks map to refused, lost connections and timeouts map
// to offline) with sender-side size refusal before any connect.
//
// The suite points TORUS_HOME at a fresh sandbox before importing the
// modules and scrubs TORUS_AGENT/TORUS_PLATFORM/TORUS_MESH (the
// resolve-ts-hook does not scrub them).
const HOME = mkdtempSync(path.join(tmpdir(), "torus-mesh-client-test-"));
const PREV = {};
for (const key of ["TORUS_HOME", "TORUS_AGENT", "TORUS_PLATFORM", "TORUS_MESH"]) {
	PREV[key] = process.env[key];
	delete process.env[key];
}
process.env.TORUS_HOME = HOME;

const state = await import("../extensions/mesh/state.ts");
const client = await import("../extensions/mesh/client.ts");
const { startMeshListener } = await import("../extensions/mesh/server.ts");
const { projectKeyFor, writeJson } = await import("../extensions/fsutil.ts");

const PROJ = path.join(HOME, "proj");
const registryPath = () => path.join(state.meshStateDir(), "registry.json");
const setRegistry = (peers) => writeJson(registryPath(), { peers });

const mkPeer = (id, overrides = {}) => ({
	id,
	project: projectKeyFor(PROJ),
	cwd: PROJ,
	pid: process.pid,
	title: `session ${id}`,
	kind: "interactive",
	agent: "leader",
	model: "glm-test",
	sock: state.meshSocketPath(id),
	startedAt: 1_800_000_000_000,
	subscriptions: [],
	...overrides,
});

const listeners = [];
const startPeer = async (id) => {
	const sent = [];
	const handle = startMeshListener({
		pi: { sendUserMessage: (text, options) => sent.push({ text, options }) },
		ctx: { sessionManager: { getSessionId: () => id } },
	});
	await handle.ready;
	listeners.push(handle);
	return { handle, sent };
};

/**
 * A raw-line capture listener standing in for the real one at the v1 wire:
 * auth gets no response, message is acked delivered, subscribe-idle answers
 * ready. Records every parsed payload frame and the connection count.
 */
const startCaptureListener = (sockPath) => {
	const frames = [];
	let connections = 0;
	const sockets = new Set();
	const server = net.createServer((socket) => {
		connections += 1;
		sockets.add(socket);
		let buf = "";
		socket.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			let index = buf.indexOf("\n");
			while (index !== -1) {
				const line = buf.slice(0, index);
				buf = buf.slice(index + 1);
				let frame;
				try {
					frame = JSON.parse(line);
				} catch {
					index = buf.indexOf("\n");
					continue;
				}
				if (frame.type === "auth") {
					index = buf.indexOf("\n");
					continue;
				}
				frames.push(frame);
				if (frame.type === "message") {
					socket.write(`${JSON.stringify({ type: "ack", status: "delivered" })}\n`);
				} else if (frame.type === "subscribe-idle") {
					socket.write(`${JSON.stringify({ type: "ready" })}\n`);
				}
				index = buf.indexOf("\n");
			}
		});
	});
	rmSync(sockPath, { force: true });
	const ready = new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(sockPath, () => resolve());
	});
	return {
		frames,
		connections: () => connections,
		ready,
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
			rmSync(sockPath, { force: true });
		},
	};
};

/** A silent listener: accepts, then drops the connection without responding. */
const startSilentListener = (sockPath) => {
	const sockets = new Set();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.once("data", () => socket.destroy());
	});
	rmSync(sockPath, { force: true });
	const ready = new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(sockPath, () => resolve());
	});
	return {
		ready,
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
			rmSync(sockPath, { force: true });
		},
	};
};

/** A mute listener: accepts and holds the connection open, never responds. */
const startMuteListener = (sockPath) => {
	const sockets = new Set();
	const server = net.createServer((socket) => {
		sockets.add(socket);
	});
	rmSync(sockPath, { force: true });
	const ready = new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(sockPath, () => resolve());
	});
	return {
		ready,
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
			rmSync(sockPath, { force: true });
		},
	};
};

/** A pid that is certainly dead: the probe process has already exited. */
const deadPid = async () => {
	const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
	await new Promise((resolve) => child.once("exit", resolve));
	return child.pid;
};

after(async () => {
	for (const handle of listeners) handle.close();
	for (const [key, value] of Object.entries(PREV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(HOME, { recursive: true, force: true });
});

test("listPeers returns only live peers and excludes the calling session", async () => {
	const alpha = await startPeer("alpha");
	const dead = await deadPid();
	writeFileSync(state.meshSocketPath("corpse"), "");
	setRegistry([
		mkPeer("self-session"),
		mkPeer("alpha", { sock: alpha.handle.sockPath }),
		mkPeer("corpse", { pid: dead }),
		mkPeer("ghostfile", { sock: path.join(HOME, "mesh", "sockets", "missing.sock") }),
	]);
	const peers = client.listPeers("self-session");
	assert.deepEqual(
		peers.map((p) => p.id),
		["alpha"],
	);
	const record = peers[0];
	assert.equal(record.title, "session alpha");
	assert.equal(record.kind, "interactive");
	assert.equal(record.agent, "leader");
	assert.equal(record.model, "glm-test");
	assert.equal(record.cwd, PROJ);
});

test("resolvePeers prefers exact id, then unique prefix, then exact unique title", () => {
	const peers = [mkPeer("probe-1"), mkPeer("probe-2"), mkPeer("omega", { title: "research desk" })];
	assert.deepEqual(client.resolvePeers("probe-1", peers), {
		status: "resolved",
		peers: [peers[0]],
	});
	assert.deepEqual(
		client.resolvePeers("ome", peers),
		{ status: "resolved", peers: [peers[2]] },
		"a unique id prefix resolves",
	);
	assert.deepEqual(
		client.resolvePeers("research desk", peers),
		{ status: "resolved", peers: [peers[2]] },
		"an exact unique title resolves",
	);
	assert.equal(client.resolvePeers("nope", peers).status, "unknown");
	const ambiguous = client.resolvePeers("probe", peers);
	assert.equal(ambiguous.status, "ambiguous");
	assert.deepEqual(
		ambiguous.matches.map((p) => p.id),
		["probe-1", "probe-2"],
	);
});

test("a repeated title is ambiguous, not silently resolved", () => {
	const peers = [mkPeer("alpha", { title: "lead" }), mkPeer("beta", { title: "lead" })];
	const resolution = client.resolvePeers("lead", peers);
	assert.equal(resolution.status, "ambiguous");
	assert.deepEqual(
		resolution.matches.map((p) => p.id),
		["alpha", "beta"],
	);
});

test("broadcast resolves every live peer", () => {
	const peers = [mkPeer("alpha"), mkPeer("beta"), mkPeer("self-session")];
	const resolution = client.resolvePeers("*", peers);
	assert.equal(resolution.status, "resolved");
	assert.deepEqual(
		resolution.peers.map((p) => p.id),
		["alpha", "beta", "self-session"],
	);
});

test("sendTo delivers a message frame and the listener injects the exact text", async () => {
	const alpha = await startPeer("alpha");
	const result = await client.sendTo(mkPeer("alpha", { sock: alpha.handle.sockPath }), [
		{ type: "message", text: "hello across the mesh" },
	]);
	assert.deepEqual(result, { outcome: "delivered" });
	assert.equal(alpha.sent.length, 1);
	assert.equal(
		alpha.sent[0].text,
		"[torus mesh] message from a peer that did not identify itself\n\nhello across the mesh",
	);
	assert.deepEqual(alpha.sent[0].options, { deliverAs: "steer" });
});

test("a refused ack maps to the refused outcome with the listener's reason", async () => {
	const alpha = await startPeer("alpha");
	const result = await client.sendTo(mkPeer("alpha", { sock: alpha.handle.sockPath }), [
		{ type: "message", text: "" },
	]);
	assert.equal(result.outcome, "refused");
	assert.match(result.reason ?? "", /non-empty/);
	assert.equal(alpha.sent.length, 0);
});

test("an over-size message is refused locally before any connect", async () => {
	const capture = startCaptureListener(state.meshSocketPath("chunky"));
	await capture.ready;
	listeners.push({ close: capture.close });
	try {
		const result = await client.sendTo(mkPeer("chunky"), [
			{ type: "message", text: "x".repeat(40000) },
		]);
		assert.equal(result.outcome, "refused");
		assert.match(result.reason ?? "", /SIZE_CAP/);
		assert.equal(capture.connections(), 0, "no connection attempt was made");
	} finally {
		capture.close();
	}
});

test("a subscribe-idle frame carries the requester identity on the wire", async () => {
	const capture = startCaptureListener(state.meshSocketPath("watcher"));
	await capture.ready;
	listeners.push({ close: capture.close });
	try {
		const requester = { id: "self-session", sock: state.meshSocketPath("self-session") };
		const result = await client.sendTo(mkPeer("watcher"), [client.subscribeIdleFrame(requester)]);
		assert.deepEqual(result, { outcome: "delivered" }, "the ready response delivers");
		assert.deepEqual(capture.frames, [{ type: "subscribe-idle", requester }]);
	} finally {
		capture.close();
	}
});

test("message and subscribe-idle ride one connection, the ack carries the outcome", async () => {
	const capture = startCaptureListener(state.meshSocketPath("both"));
	await capture.ready;
	listeners.push({ close: capture.close });
	try {
		const requester = { id: "self-session", sock: state.meshSocketPath("self-session") };
		const result = await client.sendTo(mkPeer("both"), [
			{ type: "message", text: "hi and watch me" },
			client.subscribeIdleFrame(requester),
		]);
		assert.deepEqual(result, { outcome: "delivered" });
		assert.deepEqual(capture.frames, [
			{ type: "message", text: "hi and watch me" },
			{ type: "subscribe-idle", requester },
		]);
	} finally {
		capture.close();
	}
});

test("a missing socket file maps to offline", async () => {
	const result = await client.sendTo(
		mkPeer("gone", { sock: path.join(HOME, "mesh", "sockets", "gone.sock") }),
		[{ type: "message", text: "anyone there?" }],
	);
	assert.deepEqual(result, { outcome: "offline" });
});

test("a dead pid maps to offline even with a socket file present", async () => {
	const dead = await deadPid();
	writeFileSync(state.meshSocketPath("corpse"), "");
	const result = await client.sendTo(mkPeer("corpse", { pid: dead }), [
		{ type: "message", text: "anyone there?" },
	]);
	assert.deepEqual(result, { outcome: "offline" });
});

test("an injected near-zero timeout maps to offline without throwing", async () => {
	// The per-line timeout is injectable (default: the protocol constant).
	// A mute listener would hold the 30s default; the injected bound must
	// return at once, so the elapsed check pins that the value was honored.
	const mute = startMuteListener(state.meshSocketPath("mute"));
	await mute.ready;
	listeners.push({ close: mute.close });
	try {
		const started = Date.now();
		const result = await client.sendTo(
			mkPeer("mute"),
			[{ type: "message", text: "anyone there?" }],
			{ lineTimeoutMs: 1 },
		);
		assert.deepEqual(result, { outcome: "offline" });
		assert.ok(
			Date.now() - started < 10_000,
			"the injected timeout bounded the wait (the protocol default is 30s)",
		);
	} finally {
		mute.close();
	}
});

test("a connection dropped without a response maps to offline", async () => {
	const silent = startSilentListener(state.meshSocketPath("silent"));
	await silent.ready;
	listeners.push({ close: silent.close });
	try {
		const result = await client.sendTo(mkPeer("silent"), [{ type: "message", text: "hello?" }]);
		assert.deepEqual(result, { outcome: "offline" });
	} finally {
		silent.close();
	}
});
