import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Mesh tool invariants: torus_peers surfaces the live peer list without self,
// torus_message resolves a target (exact id, unique prefix, title, * for all
// live peers), reports one outcome line per peer, refuses ambiguity with the
// candidates, requires text unless notifyWhenIdle rides along, refuses
// over-size text before any connect, rides the session's own registry
// identity as the message frame's from, and rides the requester identity on the
// subscribe-idle frame; /send reports usage on bare input and the delivery
// outcome through ctx.ui.notify.
//
// The suite points TORUS_HOME at a fresh sandbox before importing the modules
// and scrubs TORUS_AGENT/TORUS_PLATFORM/TORUS_MESH (the resolve-ts-hook does
// not scrub them).
const HOME = mkdtempSync(path.join(tmpdir(), "torus-mesh-tools-test-"));
const PREV = {};
for (const key of ["TORUS_HOME", "TORUS_AGENT", "TORUS_PLATFORM", "TORUS_MESH"]) {
	PREV[key] = process.env[key];
	delete process.env[key];
}
process.env.TORUS_HOME = HOME;

const state = await import("../extensions/mesh/state.ts");
const tools = await import("../extensions/mesh/tools.ts");
const command = await import("../extensions/mesh/command.ts");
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

const SELF_ID = "self-session";

const fakeCtx = () => ({
	sessionManager: { getSessionId: () => SELF_ID },
	ui: {
		notifications: [],
		notify(text, level) {
			this.notifications.push({ text, level });
		},
	},
});

const listeners = [];
const sentBy = new Map();
const startPeer = async (id) => {
	const sent = [];
	sentBy.set(id, sent);
	const handle = startMeshListener({
		pi: { sendUserMessage: (text, options) => sent.push({ text, options }) },
		ctx: { sessionManager: { getSessionId: () => id } },
	});
	await handle.ready;
	listeners.push(handle);
	return handle;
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

/** A pid that is certainly dead: the probe process has already exited. */
const deadPid = async () => {
	const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
	await new Promise((resolve) => child.once("exit", resolve));
	return child.pid;
};

/** Runs one tool execute call and returns its text content. */
const runTool = async (tool, params) => {
	const result = await tool.execute("test-call", params, undefined, undefined, fakeCtx());
	return {
		text: result.content.map((part) => part.text).join("\n"),
		details: result.details,
		isError: result.isError === true,
	};
};

const peersTool = tools.peersTool;
const messageTool = tools.messageTool;

after(async () => {
	for (const handle of listeners) handle.close();
	for (const [key, value] of Object.entries(PREV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(HOME, { recursive: true, force: true });
});

test("torus_peers lists the fixture peer and excludes self", async () => {
	const alpha = await startPeer("alpha");
	const dead = await deadPid();
	setRegistry([
		mkPeer(SELF_ID, { title: "this session" }),
		mkPeer("alpha", { sock: alpha.sockPath }),
		mkPeer("corpse", { pid: dead }),
	]);
	const { text, isError } = await runTool(peersTool, {});
	assert.equal(isError, false);
	assert.match(text, /alpha/);
	assert.match(text, /session alpha/);
	assert.match(text, /interactive/);
	assert.match(text, /leader/);
	assert.match(text, /glm-test/);
	assert.doesNotMatch(text, /self-session/, "the calling session is not listed");
	assert.doesNotMatch(text, /corpse/, "dead peers are not listed");
	assert.match(text, /1 live/, "the list states its size");
});

test("torus_peers says so plainly when the project has no live peers", async () => {
	setRegistry([mkPeer("corpse", { pid: 4_000_000 })]);
	const { text } = await runTool(peersTool, {});
	assert.match(text, /[Nn]o live peers/);
});

test("torus_message to a live peer delivers the exact text as steer", async () => {
	const beta = await startPeer("beta");
	setRegistry([mkPeer("beta", { sock: beta.sockPath })]);
	const { text, isError } = await runTool(messageTool, {
		to: "beta",
		text: "please check the failing test",
	});
	assert.equal(isError, false);
	assert.equal(text, "beta: delivered");
	const sent = sentBy.get("beta");
	assert.equal(sent.length, 1, "exactly one injection");
	assert.equal(
		sent[0].text,
		"[torus mesh] message from a peer that did not identify itself\n\nplease check the failing test",
	);
	assert.deepEqual(sent[0].options, { deliverAs: "steer" });
});

test("an unknown target reports the offline outcome without throwing", async () => {
	setRegistry([]);
	const { text, isError } = await runTool(messageTool, { to: "nobody", text: "hi" });
	assert.equal(isError, false);
	assert.equal(text, "nobody: offline");
});

test("an ambiguous target refuses and lists the candidates", async () => {
	const one = await startPeer("team-one");
	const two = await startPeer("team-two");
	setRegistry([
		mkPeer("team-one", { sock: one.sockPath }),
		mkPeer("team-two", { sock: two.sockPath }),
	]);
	const { text, isError } = await runTool(messageTool, { to: "team", text: "hi" });
	assert.equal(isError, true);
	assert.match(text, /refused/);
	assert.match(text, /team-one/);
	assert.match(text, /team-two/);
	assert.equal(sentBy.get("team-one").length, 0, "ambiguous targets deliver nothing");
	assert.equal(sentBy.get("team-two").length, 0);
});

test("broadcast delivers one outcome line per live peer", async () => {
	const one = await startPeer("team-one");
	const two = await startPeer("team-two");
	const dead = await deadPid();
	setRegistry([
		mkPeer(SELF_ID),
		mkPeer("team-one", { sock: one.sockPath }),
		mkPeer("team-two", { sock: two.sockPath }),
		mkPeer("corpse", { pid: dead }),
	]);
	const { text, isError } = await runTool(messageTool, { to: "*", text: "standup" });
	assert.equal(isError, false);
	const lines = text.split("\n");
	assert.deepEqual(lines, ["team-one: delivered", "team-two: delivered"]);
	assert.match(
		sentBy.get("team-one")[0]?.text,
		/^\[torus mesh\] from "session self-session" .*\n\nstandup$/,
	);
	assert.match(
		sentBy.get("team-two")[0]?.text,
		/^\[torus mesh\] from "session self-session" .*\n\nstandup$/,
	);
});

test("an exact unique title resolves", async () => {
	const solo = await startPeer("solo");
	setRegistry([mkPeer("solo", { sock: solo.sockPath, title: "the reviewer" })]);
	const { text } = await runTool(messageTool, { to: "the reviewer", text: "look here" });
	assert.equal(text, "solo: delivered");
});

test("an over-size text is refused without any connection attempt", async () => {
	const capture = startCaptureListener(state.meshSocketPath("chunky"));
	await capture.ready;
	setRegistry([mkPeer("chunky")]);
	try {
		const { text, isError } = await runTool(messageTool, {
			to: "chunky",
			text: "x".repeat(40000),
		});
		assert.equal(isError, true);
		assert.match(text, /refused/);
		assert.match(text, /SIZE_CAP/);
		assert.equal(capture.connections(), 0, "no connection attempt was made");
	} finally {
		capture.close();
	}
});

test("text with notifyWhenIdle false and no text is refused as a usage error", async () => {
	const { text, isError } = await runTool(messageTool, { to: "beta" });
	assert.equal(isError, true);
	assert.match(text, /refused/);
	assert.match(text, /notifyWhenIdle|text/);
});

test("notifyWhenIdle rides the requester identity on the subscribe-idle frame", async () => {
	const capture = startCaptureListener(state.meshSocketPath("watched"));
	await capture.ready;
	setRegistry([mkPeer("watched")]);
	const expected = { id: SELF_ID, sock: state.meshSocketPath(SELF_ID) };
	try {
		const { text, isError } = await runTool(messageTool, {
			to: "watched",
			text: "ping me when you are free",
			notifyWhenIdle: true,
		});
		assert.equal(isError, false);
		assert.equal(text, "watched: delivered");
		assert.deepEqual(capture.frames, [
			{ type: "message", text: "ping me when you are free" },
			{ type: "subscribe-idle", requester: expected },
		]);
	} finally {
		capture.close();
	}
});

test("notifyWhenIdle alone is a valid subscribe-only send", async () => {
	const capture = startCaptureListener(state.meshSocketPath("idleonly"));
	await capture.ready;
	setRegistry([mkPeer("idleonly")]);
	try {
		const { text, isError } = await runTool(messageTool, {
			to: "idleonly",
			notifyWhenIdle: true,
		});
		assert.equal(isError, false);
		assert.equal(text, "idleonly: delivered");
		assert.deepEqual(capture.frames, [
			{
				type: "subscribe-idle",
				requester: { id: SELF_ID, sock: state.meshSocketPath(SELF_ID) },
			},
		]);
	} finally {
		capture.close();
	}
});

test("bare /send answers with the usage line at error level", async () => {
	const ctx = fakeCtx();
	await command.sendCommand("", ctx);
	assert.deepEqual(ctx.ui.notifications, [
		{ text: "Usage: /send <session> <text>", level: "error" },
	]);
});

test("/send with a target but no text answers with the usage line", async () => {
	const ctx = fakeCtx();
	await command.sendCommand("alpha", ctx);
	assert.deepEqual(ctx.ui.notifications, [
		{ text: "Usage: /send <session> <text>", level: "error" },
	]);
});

test("/send to a live peer notifies the delivered outcome at info level", async () => {
	const gamma = await startPeer("gamma");
	setRegistry([mkPeer("gamma", { sock: gamma.sockPath })]);
	const ctx = fakeCtx();
	await command.sendCommand("gamma hello from the operator", ctx);
	assert.equal(ctx.ui.notifications.length, 1);
	assert.equal(ctx.ui.notifications[0].level, "info");
	assert.match(ctx.ui.notifications[0].text, /gamma: delivered/);
	const sent = sentBy.get("gamma");
	assert.equal(sent.length, 1);
	// No self record in this suite's registry: the receiver still renders its
	// unidentified-sender header, so the send stays distinguishable from steering.
	assert.equal(
		sent[0].text,
		"[torus mesh] message from a peer that did not identify itself\n\nhello from the operator",
	);
});

test("torus_message rides the session's own registry identity as the frame's from", async () => {
	const capture = startCaptureListener(state.meshSocketPath("identified"));
	await capture.ready;
	setRegistry([mkPeer("identified"), mkPeer(SELF_ID)]);
	try {
		const { text, isError } = await runTool(messageTool, {
			to: "identified",
			text: "hello across the mesh",
		});
		assert.equal(isError, false);
		assert.equal(text, "identified: delivered");
		assert.deepEqual(capture.frames, [
			{
				type: "message",
				text: "hello across the mesh",
				from: {
					id: SELF_ID,
					title: `session ${SELF_ID}`,
					kind: "interactive",
					agent: "leader",
					model: "glm-test",
				},
			},
		]);
	} finally {
		capture.close();
	}
});

test("/send to an unknown peer notifies the offline outcome at error level", async () => {
	setRegistry([]);
	const ctx = fakeCtx();
	await command.sendCommand("ghost hi", ctx);
	assert.equal(ctx.ui.notifications.length, 1);
	assert.equal(ctx.ui.notifications[0].level, "error");
	assert.match(ctx.ui.notifications[0].text, /offline/);
});
