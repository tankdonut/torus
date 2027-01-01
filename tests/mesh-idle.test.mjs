import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Idle-notify subscriptions: a subscribe-idle frame with its requester is
// stored in the watched peer's sidecar and fires exactly one notice frame to
// the requester's socket on the watched session's next agent_settled or
// session_shutdown — one message frame with notice:true, after which the
// subscription is consumed (no second fire, no retry, offline requesters
// dropped silently). Entries older than the 12h TTL are swept at session_start
// and never fire.
//
// The suite points TORUS_HOME at a fresh sandbox before importing the modules
// and scrubs the ambient env the modules read (the resolve-ts-hook does not
// scrub them). Time comes from an injectable clock — no test sleeps.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-mesh-idle-test-"));
const PREV = {};
for (const key of [
	"TORUS_HOME",
	"TORUS_AGENT",
	"TORUS_PLATFORM",
	"TORUS_MESH",
	"TORUS_MESH_KIND",
]) {
	PREV[key] = process.env[key];
	delete process.env[key];
}
process.env["TORUS_HOME"] = HOME;

const state = await import("../extensions/mesh/state.ts");
const meshIndex = await import("../extensions/mesh/index.ts");
const client = await import("../extensions/mesh/client.ts");
const { projectKeyFor } = await import("../extensions/fsutil.ts");
const net = await import("node:net");

const MESH_STATE = path.join(HOME, "state", projectKeyFor(process.cwd()), "mesh");
const SUBS_DIR = path.join(MESH_STATE, "subscriptions");
const { secret: TOKEN } = state.loadOrMintSecret();

after(async () => {
	// A failed assertion must not leave listeners or capture servers holding
	// the event loop: the suite closes every tracked fixture before the env
	// restore, so a broken test fails fast instead of stalling the runner.
	for (const session of liveSessions) {
		try {
			await session.handlers.get("session_shutdown")({ reason: "quit" }, session.ctx);
		} catch {}
	}
	for (const capture of openCaptures) {
		try {
			capture.close();
		} catch {}
	}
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

const fakeCtx = (sessionId) => ({ sessionManager: { getSessionId: () => sessionId } });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fakePi = (handlers, title = "mesh test session") => {
	const injections = [];
	let name = title;
	const pi = {
		on: (event, handler) => handlers.set(event, handler),
		sendUserMessage: (text, options) => injections.push({ text, options }),
		getSessionName: () => name,
		setSessionName: (next) => {
			name = next;
		},
		registerTool() {},
		registerCommand() {},
	};
	return { pi, injections };
};

const liveSessions = [];
const startWatchedSession = (sessionId, { title = "watched session", deps = {} } = {}) => {
	const handlers = new Map();
	const { pi, injections } = fakePi(handlers, title);
	meshIndex.registerMesh(pi, deps);
	const ctx = fakeCtx(sessionId);
	handlers.get("session_start")({ reason: "startup" }, ctx);
	const session = { pi, handlers, ctx, injections };
	liveSessions.push(session);
	return session;
};

const shutDownWatchedSession = ({ handlers, ctx }) =>
	handlers.get("session_shutdown")({ reason: "quit" }, ctx);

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

const openCaptures = [];
/**
 * A raw-line capture listener standing in for a requester's own listener at
 * the v1 wire: auth gets no response, message is acked delivered,
 * subscribe-idle answers ready. Every parsed payload frame is recorded for
 * wire assertions.
 */
const startCaptureListener = (sockPath) => {
	const frames = [];
	const sockets = new Set();
	const server = net.createServer((socket) => {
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
	const capture = {
		frames,
		sockPath,
		ready,
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
			rmSync(sockPath, { force: true });
		},
	};
	openCaptures.push(capture);
	return capture;
};

/** A requester peer record that looks alive: the test process's own pid. */
const plantPeer = (id, sock, pid = process.pid) => {
	state.upsertPeer({
		id,
		title: id,
		pid,
		kind: "interactive",
		project: projectKeyFor(process.cwd()),
		cwd: process.cwd(),
		sock,
		agent: "",
		model: "",
		startedAt: 1_800_000_000_000,
		subscriptions: [],
	});
};

/** A pid that has already exited. */
const deadPid = async () => {
	const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
	await new Promise((resolve, reject) => {
		child.on("exit", resolve);
		child.on("error", reject);
	});
	return child.pid;
};

/** Subscribe `requester` to `watchedId` over the real socket; resolves on the ready ack. */
const subscribe = async (watchedId, requester) => {
	const socket = await connect(state.meshSocketPath(watchedId));
	send(socket, { type: "auth", token: TOKEN });
	send(socket, { type: "subscribe-idle", requester });
	const [ready] = await readFrames(socket, 1);
	socket.destroy();
	return ready;
};

const assertNoticeText = (text, title, verb) => {
	assert.match(text, new RegExp(`^session ${title} ${verb} at \\d{4}-\\d{2}-\\d{2}T`));
};

test("an idle transition fires exactly one notice and consumes the subscription", async () => {
	const requester = startCaptureListener(state.meshSocketPath("idle-req"));
	plantPeer("idle-req", requester.sockPath);
	const watched = startWatchedSession("idle-watched", { title: "watched session" });
	try {
		await requester.ready;
		await waitFor(() => existsSync(state.meshSocketPath("idle-watched")));
		const ready = await subscribe("idle-watched", {
			id: "idle-req",
			sock: requester.sockPath,
		});
		assert.equal(ready.type, "ready");
		await waitFor(() => state.readSubscriptions("idle-watched").length === 1);

		watched.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, watched.ctx);

		// Consumed synchronously at fire time, emptied sidecar removed.
		assert.deepEqual(state.readSubscriptions("idle-watched"), []);
		assert.ok(!existsSync(path.join(SUBS_DIR, "idle-watched.json")));

		await waitFor(() => requester.frames.length === 1);
		const [notice] = requester.frames;
		assert.equal(notice.type, "message");
		assert.equal(notice.notice, true);
		assert.equal(
			notice.from?.id,
			"idle-watched",
			"the notice carries the firing session's identity",
		);
		assertNoticeText(notice.text, "watched session", "went idle");
	} finally {
		requester.close();
		shutDownWatchedSession(watched);
	}
});

test("a second idle transition fires nothing further", async () => {
	const requester = startCaptureListener(state.meshSocketPath("idle-req2"));
	plantPeer("idle-req2", requester.sockPath);
	const watched = startWatchedSession("idle-watched2", { title: "twice watched" });
	try {
		await requester.ready;
		await waitFor(() => existsSync(state.meshSocketPath("idle-watched2")));
		await subscribe("idle-watched2", { id: "idle-req2", sock: requester.sockPath });
		await waitFor(() => state.readSubscriptions("idle-watched2").length === 1);

		watched.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, watched.ctx);
		await waitFor(() => requester.frames.length === 1);
		assert.deepEqual(state.readSubscriptions("idle-watched2"), []);

		// The sidecar is empty, so the second settle kicks off no send at all.
		watched.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, watched.ctx);
		assert.equal(requester.frames.length, 1, "no further notice after the first fire");
	} finally {
		requester.close();
		shutDownWatchedSession(watched);
	}
});

test("session_shutdown fires one exit notice per requester and clears the sidecar", async () => {
	const requesterA = startCaptureListener(state.meshSocketPath("exit-req-a"));
	const requesterB = startCaptureListener(state.meshSocketPath("exit-req-b"));
	plantPeer("exit-req-a", requesterA.sockPath);
	plantPeer("exit-req-b", requesterB.sockPath);
	const watched = startWatchedSession("exit-watched", { title: "exiting session" });
	try {
		await requesterA.ready;
		await requesterB.ready;
		await waitFor(() => existsSync(state.meshSocketPath("exit-watched")));
		await subscribe("exit-watched", { id: "exit-req-a", sock: requesterA.sockPath });
		await subscribe("exit-watched", { id: "exit-req-b", sock: requesterB.sockPath });
		assert.equal(state.readSubscriptions("exit-watched").length, 2);

		// The shutdown handler awaits its sends, so the notices have flushed
		// when the promise resolves.
		await shutDownWatchedSession(watched);

		for (const requester of [requesterA, requesterB]) {
			assert.equal(requester.frames.length, 1, `one notice for ${requester.sockPath}`);
			assert.equal(requester.frames[0].type, "message");
			assert.equal(requester.frames[0].notice, true);
			assertNoticeText(requester.frames[0].text, "exiting session", "exited");
		}
		assert.deepEqual(state.readSubscriptions("exit-watched"), []);
		assert.ok(!existsSync(path.join(SUBS_DIR, "exit-watched.json")), "sidecar cleared");
		assert.ok(!existsSync(state.meshSocketPath("exit-watched")), "socket unlinked");
	} finally {
		requesterA.close();
		requesterB.close();
	}
});

test("a subscription older than the TTL is swept at session_start and never fires", async () => {
	const requester = startCaptureListener(state.meshSocketPath("ttl-req"));
	plantPeer("ttl-req", requester.sockPath);
	state.addSubscription("ttl-watched", { id: "ttl-req", sock: requester.sockPath });
	assert.equal(state.readSubscriptions("ttl-watched").length, 1);

	const later = () => Date.now() + state.SUBSCRIPTION_TTL_MS + 60_000;
	const watched = startWatchedSession("ttl-watched", {
		title: "ttl session",
		deps: { now: later },
	});
	try {
		await requester.ready;
		await waitFor(() => existsSync(state.meshSocketPath("ttl-watched")));
		assert.deepEqual(state.readSubscriptions("ttl-watched"), [], "expired entry swept");
		assert.ok(!existsSync(path.join(SUBS_DIR, "ttl-watched.json")), "emptied sidecar removed");

		watched.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, watched.ctx);
		assert.equal(requester.frames.length, 0, "a swept subscription never fires");
	} finally {
		requester.close();
		shutDownWatchedSession(watched);
	}
});

test("a subscription past the TTL is consumed silently at fire time, never fired", async () => {
	// The session_start sweep misses entries that expire while the watched
	// session keeps running: this session's clock runs TTL+1min ahead, so a
	// subscription recorded with the real clock is already expired when the
	// settle transition reads the sidecar.
	const requester = startCaptureListener(state.meshSocketPath("ttl-fire-req"));
	plantPeer("ttl-fire-req", requester.sockPath);
	const later = () => Date.now() + state.SUBSCRIPTION_TTL_MS + 60_000;
	const watched = startWatchedSession("ttl-fire-watched", {
		title: "ttl fire session",
		deps: { now: later },
	});
	try {
		await requester.ready;
		await waitFor(() => existsSync(state.meshSocketPath("ttl-fire-watched")));
		await subscribe("ttl-fire-watched", { id: "ttl-fire-req", sock: requester.sockPath });
		await waitFor(() => state.readSubscriptions("ttl-fire-watched").length === 1);

		watched.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, watched.ctx);

		assert.deepEqual(state.readSubscriptions("ttl-fire-watched"), [], "expired entry consumed");
		assert.ok(!existsSync(path.join(SUBS_DIR, "ttl-fire-watched.json")), "sidecar removed");
		// The send path is async and there is no completion signal for a send
		// that must NOT happen: grant a grace window a live delivery would
		// land inside, then assert the silence.
		await sleep(250);
		assert.equal(requester.frames.length, 0, "an expired subscription never fires");
	} finally {
		requester.close();
		shutDownWatchedSession(watched);
	}
});

test("an offline requester drops the notice and the subscription is still consumed", async () => {
	const gone = await deadPid();
	// Registered but dead: the registry record survives, the pid does not.
	plantPeer("dead-req", state.meshSocketPath("dead-req"), gone);
	// Never registered at all: no registry record to resolve.
	const watched = startWatchedSession("offline-watched", { title: "offline session" });
	try {
		await waitFor(() => existsSync(state.meshSocketPath("offline-watched")));
		await subscribe("offline-watched", {
			id: "dead-req",
			sock: state.meshSocketPath("dead-req"),
		});
		await subscribe("offline-watched", {
			id: "ghost-req",
			sock: state.meshSocketPath("ghost-req"),
		});
		assert.equal(state.readSubscriptions("offline-watched").length, 2);

		watched.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, watched.ctx);

		assert.deepEqual(state.readSubscriptions("offline-watched"), []);
		assert.ok(!existsSync(path.join(SUBS_DIR, "offline-watched.json")));
		assert.ok(!existsSync(state.meshSocketPath("dead-req")), "nothing was ever sent");
	} finally {
		shutDownWatchedSession(watched);
	}
});

test("a malformed subscribe-idle is refused and stores nothing", async () => {
	const watched = startWatchedSession("bad-sub-watched", { title: "bad sub session" });
	try {
		await waitFor(() => existsSync(state.meshSocketPath("bad-sub-watched")));

		const socket = await connect(state.meshSocketPath("bad-sub-watched"));
		send(socket, { type: "auth", token: TOKEN });
		send(socket, { type: "subscribe-idle" });
		const [ack] = await readFrames(socket, 1);
		assert.equal(ack.type, "ack");
		assert.equal(ack.status, "refused");
		assert.match(ack.reason, /requester/);
		await waitServerClose(socket);
		socket.destroy();

		// A second malformed shape: requester without a usable id.
		const socket2 = await connect(state.meshSocketPath("bad-sub-watched"));
		send(socket2, { type: "auth", token: TOKEN });
		send(socket2, { type: "subscribe-idle", requester: { sock: "/mesh/sockets/x.sock" } });
		const [ack2] = await readFrames(socket2, 1);
		assert.equal(ack2.status, "refused");
		assert.match(ack2.reason, /requester/);
		await waitServerClose(socket2);
		socket2.destroy();

		assert.deepEqual(state.readSubscriptions("bad-sub-watched"), []);
		assert.ok(!existsSync(path.join(SUBS_DIR, "bad-sub-watched.json")), "nothing stored");
	} finally {
		shutDownWatchedSession(watched);
	}
});

test("end to end: the subscribing session's own listener receives the steer notice", async () => {
	// Session A, driven through the real extension hooks with a capture pi.
	const a = startWatchedSession("e2e-a", { title: "watcher A" });
	await waitFor(() => existsSync(state.meshSocketPath("e2e-a")));

	// Session B, watched by A.
	const b = startWatchedSession("e2e-b", { title: "watched B" });
	await waitFor(() => existsSync(state.meshSocketPath("e2e-b")));

	// A subscribes to B through the real client path.
	const bRecord = state.readRegistry().find((peer) => peer.id === "e2e-b");
	assert.ok(bRecord, "B's registry record present");
	const result = await client.sendTo(bRecord, [
		client.subscribeIdleFrame({ id: "e2e-a", sock: state.meshSocketPath("e2e-a") }),
	]);
	assert.deepEqual(result, { outcome: "delivered" });
	assert.equal(state.readSubscriptions("e2e-b").length, 1);

	// B settles; A's listener delivers the notice as a steered user message.
	b.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, b.ctx);
	await waitFor(() => a.injections.length === 1);
	assert.equal(a.injections.length, 1, "exactly one notice injected");
	assert.match(
		a.injections[0].text,
		/^\[torus mesh\] from "watched B" \(id: e2e-b, kind: interactive\)\n\nsession watched B went idle at \d{4}-\d{2}-\d{2}T/,
	);
	assert.deepEqual(a.injections[0].options, { deliverAs: "steer" });
	assert.deepEqual(state.readSubscriptions("e2e-b"), []);

	// B quits: the subscription was consumed by the idle fire, so the exit
	// transition fires nothing further. A's shutdown rides the after() net.
	await b.handlers.get("session_shutdown")({ reason: "quit" }, b.ctx);
	assert.equal(a.injections.length, 1, "no second notice");
});

test("a settle refreshes the registry record's title after a rename", () => {
	const watched = startWatchedSession("rename-watched", { title: "before rename" });
	try {
		assert.equal(
			state.readRegistry().find((peer) => peer.id === "rename-watched")?.title,
			"before rename",
		);
		// A settle without a rename keeps the record untouched.
		watched.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, watched.ctx);
		assert.equal(
			state.readRegistry().find((peer) => peer.id === "rename-watched")?.title,
			"before rename",
		);
		// The auto-title (or a manual /name) lands mid-session: the next settle publishes it.
		watched.pi.setSessionName("after rename");
		watched.handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, watched.ctx);
		assert.equal(
			state.readRegistry().find((peer) => peer.id === "rename-watched")?.title,
			"after rename",
		);
	} finally {
		shutDownWatchedSession(watched);
	}
});
