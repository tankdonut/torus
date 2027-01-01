import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// The gateway's turn queue: injects arriving while the engine session runs
// park in a FIFO inside the bridge client wrapper (extensions/gateway/
// session.ts), the sender gets one "queued" notice per burst through an
// injected notifier (the delivery handle's ref-returning send), and each
// parked message dispatches as its own turn — with the followUp delivery
// hint — when the reply frame settles the current one. The settle signal is
// the reply frame on the bridge socket (the captured assistant text), the
// queue parks notice-less when the notice send itself fails, and the drain
// (the client close the gateway shutdown drives) drops each parked message
// with a named line and deletes the notice.
//
// The suite is model-less: the queue wrapper is driven directly against a
// fake frame peer (the bridge connection) and a fake notifier that records
// sends and deletes. Park → notice → dispatch order is observed through the
// shared event log both sides append to.

const HOME = mkdtempSync(path.join(tmpdir(), "torus-gq-home-"));
const PREV_HOME = process.env["TORUS_HOME"];
process.env["TORUS_HOME"] = HOME;

after(() => {
	if (PREV_HOME === undefined) delete process.env["TORUS_HOME"];
	else process.env["TORUS_HOME"] = PREV_HOME;
	rmSync(HOME, { recursive: true, force: true });
});

const gatewaySession = await import("../extensions/gateway/session.ts");
const { startTelegramDelivery } = await import("../extensions/gateway/delivery.ts");
const { Bot } = await import("grammy");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => new Promise((resolve) => setImmediate(resolve));

const waitFor = async (what, fn, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await sleep(10);
	}
	assert.fail(`${what} never happened within ${timeoutMs}ms`);
};

const NOTICE = "Queued. I'll start when the current task ends.";

/** A minimal valid structured inject source; tests spread it to vary fields. */
const TG_SOURCE = {
	channel: "telegram",
	chatId: "42",
	chatKind: "dm",
	senderId: "7",
	senderName: "Ada",
};

let sockSeq = 0;

/**
 * A fake bridge peer: records every inject frame the client writes, answers
 * with reply frames on demand, and appends frame events to the shared event
 * log so cross-surface ordering (notice send < dispatch < notice delete) is
 * assertable.
 */
const startPeer = (sockPath, events) => {
	const sockets = new Set();
	const frames = [];
	const server = net.createServer((socket) => {
		sockets.add(socket);
		let buf = "";
		socket.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			let index = buf.indexOf("\n");
			while (index !== -1) {
				const frame = JSON.parse(buf.slice(0, index));
				frames.push(frame);
				events.push({ kind: "frame", frame });
				buf = buf.slice(index + 1);
				index = buf.indexOf("\n");
			}
		});
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
	});
	const ready = new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(sockPath, resolve);
	});
	return {
		frames,
		ready,
		hasClient: () => sockets.size > 0,
		/** Writes one reply frame to every live client connection. */
		writeReply(text) {
			const line = `${JSON.stringify({ type: "reply", text })}\n`;
			for (const socket of sockets) socket.write(line);
		},
		dropConnections() {
			for (const socket of sockets) socket.destroy();
		},
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise((resolve) => server.close(() => resolve()));
			rmSync(sockPath, { force: true });
		},
	};
};

/**
 * A fake notifier (the delivery handle's ref-returning send and
 * deleteMessage): records calls, appends to the shared event log, and can
 * reject or skip the send to prove the queue parks notice-less.
 */
const fakeNotifier = (events, mode = "ok") => {
	const sends = [];
	const deletes = [];
	const ref = { chatId: "42", messageId: 7 };
	const handle = {
		async send(text, target) {
			sends.push({ text, target });
			events.push({ kind: "send", text, target });
			if (mode === "reject") throw new Error("notifier down");
			if (mode === "skip") return { kind: "skipped", reason: "unresolvable destination" };
			return { kind: "sent", chatId: ref.chatId, messageId: ref.messageId };
		},
		async deleteMessage(messageRef) {
			deletes.push(messageRef);
			// A real deleteMessage's event records after its API round trip,
			// long after pending socket I/O flushes; two immediates let the
			// peer observe a write issued before the delete first.
			await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
			events.push({ kind: "delete", ref: messageRef });
		},
	};
	return { handle, sends, deletes, ref };
};

/** Captures (and swallows) the gateway's own stderr lines while `run` executes. */
const captureStderr = async (run) => {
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

/** Starts a peer and a queue-wrapping bridge client, connected and ready. */
const startQueue = async (mode = "ok") => {
	const events = [];
	const sockPath = path.join(HOME, `q-${++sockSeq}.sock`);
	const peer = startPeer(sockPath, events);
	await peer.ready;
	const notifier = fakeNotifier(events, mode);
	const replies = [];
	const client = gatewaySession.connectBridgeReplies(
		sockPath,
		(text) => replies.push(text),
		{},
		notifier.handle,
	);
	await waitFor("the queue client to connect", () => peer.hasClient());
	const q = { events, sockPath, peer, notifier, replies, client };
	q.teardown = async () => {
		client.close();
		await peer.close();
	};
	return q;
};

test("an idle inject dispatches immediately, bare, and marks the session busy", async () => {
	const q = await startQueue();
	try {
		q.client.sendInject("hello", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		assert.deepEqual(q.peer.frames[0], { type: "inject", text: "hello", source: TG_SOURCE });
		assert.ok(!("deliverAs" in q.peer.frames[0]), "the idle dispatch carries no deliverAs");

		// Busy now: a second inject parks instead of dispatching, and the
		// first park of the burst sends the queued notice.
		q.client.sendInject("second", TG_SOURCE);
		await flush();
		assert.equal(q.peer.frames.length, 1, "the busy inject must park");
		assert.equal(q.notifier.sends.length, 1, "the first park sends the queued notice");
	} finally {
		await q.teardown();
	}
});

test("an inject while busy parks once and the burst sends exactly one notice with the exact string", async () => {
	const q = await startQueue();
	try {
		q.client.sendInject("A", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		q.client.sendInject("B", TG_SOURCE);
		q.client.sendInject("C", TG_SOURCE);
		await flush();
		assert.deepEqual(
			q.notifier.sends.map((s) => s.text),
			[NOTICE],
			"the burst sends exactly one notice",
		);
		assert.deepEqual(
			q.notifier.sends.map((s) => s.target),
			[{ chatId: "42" }],
			"the notice routes to the first parked message's source chat",
		);
		assert.equal(q.peer.frames.length, 1, "parks dispatch nothing");
	} finally {
		await q.teardown();
	}
});

test("the queued notice carries the first parked message's source as its target", async () => {
	const q = await startQueue();
	try {
		q.client.sendInject("A", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		// The first park of the burst carries a forum topic; a later park
		// with a different chat must not move the notice.
		q.client.sendInject("B", { ...TG_SOURCE, chatKind: "group", topicId: "9" });
		q.client.sendInject("C", { ...TG_SOURCE, chatId: "99" });
		await flush();
		assert.equal(q.notifier.sends.length, 1, "the first park sends the queued notice");
		assert.deepEqual(q.notifier.sends[0], {
			text: NOTICE,
			target: { chatId: "42", topicId: "9" },
		});
	} finally {
		await q.teardown();
	}
});

test("a parked message without a source sends the notice with no target", async () => {
	const q = await startQueue();
	try {
		q.client.sendInject("A", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		q.client.sendInject("B");
		await flush();
		assert.equal(q.notifier.sends.length, 1);
		assert.deepEqual(q.notifier.sends[0], { text: NOTICE, target: undefined });
	} finally {
		await q.teardown();
	}
});

test("an unresolvable parked source routes the notice to the default target with the fallback line", async () => {
	const events = [];
	const sockPath = path.join(HOME, `q-${++sockSeq}.sock`);
	const peer = startPeer(sockPath, events);
	await peer.ready;
	// The real delivery handle as notifier: the resolution (and its named
	// fallback line) is what this QA observes end to end.
	const bot = new Bot("12345:fixture-token", {
		botInfo: { id: 42, is_bot: true, first_name: "GatewayBot", username: "gateway_test_bot" },
	});
	const calls = [];
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		return { ok: true, result: { message_id: 7, date: 0, chat: { id: 111, type: "private" } } };
	});
	const delivery = startTelegramDelivery({
		config: { botToken: "12345:fixture-token", dmAllowlist: ["111"], groups: {}, topics: {} },
		api: bot,
	});
	const client = gatewaySession.connectBridgeReplies(sockPath, () => {}, {}, delivery);
	await waitFor("the queue client to connect", () => peer.hasClient());
	try {
		client.sendInject("A", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => peer.frames.length === 1);
		const output = await captureStderr(async () => {
			client.sendInject("B", { ...TG_SOURCE, chatKind: "group", topicId: "abc" });
			await flush();
		});
		assert.deepEqual(calls[0]?.payload, { chat_id: "111", text: NOTICE });
		assert.ok(
			output.includes(
				"torus gateway delivery: reply target unresolved for chat 42, using default target\n",
			),
			`expected the exact fallback line, got: ${output}`,
		);
	} finally {
		client.close();
		await peer.close();
	}
});

test("a reply settle dispatches the parked message with deliverAs followUp, then deletes the notice ref", async () => {
	const q = await startQueue();
	try {
		q.client.sendInject("A", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		q.client.sendInject("B", TG_SOURCE);
		await waitFor("the notice send", () => q.notifier.sends.length === 1);

		q.peer.writeReply("reply-to-A");
		await waitFor("the parked dispatch", () => q.peer.frames.length === 2);
		assert.deepEqual(q.peer.frames[1], {
			type: "inject",
			text: "B",
			source: TG_SOURCE,
			deliverAs: "followUp",
		});
		assert.deepEqual(q.replies, ["reply-to-A"], "the reply still routes through onReply");
		await waitFor("the notice delete", () => q.notifier.deletes.length === 1);
		assert.deepEqual(q.notifier.deletes[0], q.notifier.ref);

		// Order: the notice send precedes the dispatch, the delete follows
		// it — the dispatch is when the parked message's turn starts.
		const kinds = q.events.map((e) => e.kind);
		const sent = kinds.indexOf("send");
		const dispatched = kinds.indexOf("frame", kinds.indexOf("frame") + 1);
		const deleted = kinds.indexOf("delete");
		assert.ok(
			sent < dispatched && dispatched < deleted,
			`event order must be send < dispatch < delete, got ${kinds.join(",")}`,
		);

		// The parked turn settles too: the queue drains and the client is
		// idle again, so the next inject dispatches bare once more.
		q.peer.writeReply("reply-to-B");
		await flush();
		assert.equal(q.notifier.deletes.length, 1, "the notice deletes once");
		q.client.sendInject("D", TG_SOURCE);
		await waitFor("the idle re-dispatch", () => q.peer.frames.length === 3);
		assert.ok(!("deliverAs" in q.peer.frames[2]), "the idle path is bare again after the drain");
	} finally {
		await q.teardown();
	}
});

test("three parked messages dispatch in arrival order, one per settle, with within-lane order intact", async () => {
	const q = await startQueue();
	try {
		const laneX = { ...TG_SOURCE, chatId: "100", accountId: "acct-1" };
		const laneY = { ...TG_SOURCE, chatId: "200", topicId: "9" };
		q.client.sendInject("A", laneX);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		// Two lanes' parks interleave; a single FIFO keeps arrival order.
		q.client.sendInject("B-x", laneX);
		q.client.sendInject("C-y", laneY);
		q.client.sendInject("D-x", laneX);
		q.client.sendInject("E-y", laneY);
		await flush();
		assert.equal(q.notifier.sends.length, 1, "one notice for the whole burst");

		const parked = ["B-x", "C-y", "D-x", "E-y"];
		for (let i = 0; i < parked.length; i++) {
			q.peer.writeReply(`settle-${i}`);
			await waitFor(`the ${parked[i]} dispatch`, () => q.peer.frames.length === i + 2);
			assert.equal(q.peer.frames[i + 1].text, parked[i], "arrival order holds");
			assert.equal(q.peer.frames[i + 1].deliverAs, "followUp", "each dispatch carries followUp");
		}

		// One settle too many dispatches nothing: the queue has drained.
		q.peer.writeReply("settle-final");
		await flush();
		assert.equal(q.peer.frames.length, 5);

		// Within-lane order never violated.
		const orderX = q.peer.frames.filter((f) => f.source?.chatId === "100").map((f) => f.text);
		const orderY = q.peer.frames.filter((f) => f.source?.chatId === "200").map((f) => f.text);
		assert.deepEqual(orderX, ["A", "B-x", "D-x"]);
		assert.deepEqual(orderY, ["C-y", "E-y"]);
	} finally {
		await q.teardown();
	}
});

test("a new busy period after the queue drained sends a fresh notice on the next park", async () => {
	const q = await startQueue();
	try {
		// First burst: A runs, B parks, B dispatches, B settles — drained.
		q.client.sendInject("A", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		q.client.sendInject("B", TG_SOURCE);
		await waitFor("the first notice", () => q.notifier.sends.length === 1);
		q.peer.writeReply("settle-A");
		await waitFor("the B dispatch", () => q.peer.frames.length === 2);
		q.peer.writeReply("settle-B");
		await flush();
		assert.equal(q.notifier.sends.length, 1);

		// New busy period: C goes out idle, D parks — a fresh notice.
		q.client.sendInject("C", TG_SOURCE);
		await waitFor("the C frame", () => q.peer.frames.length === 3);
		q.client.sendInject("D", TG_SOURCE);
		await waitFor("the fresh notice", () => q.notifier.sends.length === 2);
		q.peer.writeReply("settle-C");
		await waitFor("the D dispatch", () => q.peer.frames.length === 4);
		await waitFor("the second notice delete", () => q.notifier.deletes.length === 2);
	} finally {
		await q.teardown();
	}
});

test("a notice send that rejects parks notice-less and the queue still drains", async () => {
	const q = await startQueue("reject");
	try {
		q.client.sendInject("A", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		q.client.sendInject("B", TG_SOURCE); // the notice send rejects
		q.client.sendInject("C", TG_SOURCE); // same burst: no second attempt
		await flush();
		assert.deepEqual(
			q.notifier.sends.map((s) => s.text),
			[NOTICE],
			"one notice attempt for the burst",
		);

		q.peer.writeReply("settle-A");
		await waitFor("the B dispatch", () => q.peer.frames.length === 2);
		assert.equal(q.peer.frames[1].deliverAs, "followUp");
		assert.equal(q.notifier.deletes.length, 0, "nothing to delete without a ref");
		q.peer.writeReply("settle-B");
		await waitFor("the C dispatch", () => q.peer.frames.length === 3);
		q.peer.writeReply("settle-C");
		await flush();
		assert.equal(q.peer.frames.length, 3, "the queue drained despite the notice failure");
	} finally {
		await q.teardown();
	}
});

test("a skipped notice send parks notice-less and the queue still drains", async () => {
	const q = await startQueue("skip");
	try {
		q.client.sendInject("A", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		q.client.sendInject("B", TG_SOURCE); // the notice send skips
		await flush();
		assert.deepEqual(
			q.notifier.sends.map((s) => s.text),
			[NOTICE],
		);

		q.peer.writeReply("settle-A");
		await waitFor("the B dispatch", () => q.peer.frames.length === 2);
		assert.equal(q.peer.frames[1].deliverAs, "followUp");
		assert.equal(q.notifier.deletes.length, 0, "a skipped notice leaves no ref to delete");
		q.peer.writeReply("settle-B");
		await flush();
		assert.equal(q.peer.frames.length, 2);
	} finally {
		await q.teardown();
	}
});

test("drain drops each parked message with the named line, deletes the notice, and dispatches nothing after", async () => {
	const q = await startQueue();
	try {
		q.client.sendInject("A", TG_SOURCE);
		await waitFor("the peer to see the inject frame", () => q.peer.frames.length === 1);
		q.client.sendInject("B", TG_SOURCE);
		q.client.sendInject("C", TG_SOURCE);
		await waitFor("the notice send", () => q.notifier.sends.length === 1);

		const output = await captureStderr(async () => {
			q.client.close();
			await flush();
		});
		const dropped =
			output.split("torus gateway: queued message dropped: gateway draining").length - 1;
		assert.equal(dropped, 2, "one named line per parked message");

		await waitFor("the notice delete", () => q.notifier.deletes.length === 1);
		assert.deepEqual(q.notifier.deletes[0], q.notifier.ref);

		// Drain wins over dispatch: a late settle dispatches nothing.
		q.peer.writeReply("late-settle");
		await flush();
		assert.equal(q.peer.frames.length, 1, "nothing dispatches after the drain");

		// A send after the drain drops with the standing line.
		const more = await captureStderr(async () => {
			q.client.sendInject("after-drain", TG_SOURCE);
			await flush();
		});
		assert.ok(
			more.includes("torus gateway: inject dropped (bridge socket not connected)"),
			"post-drain sends drop with the standing line",
		);
		assert.equal(q.peer.frames.length, 1);
	} finally {
		await q.teardown();
	}
});

test("the queue client keeps retrying a disconnected peer per the standing client behavior", async () => {
	const q = await startQueue();
	try {
		await waitFor("the client to connect", () => q.peer.hasClient());
		q.peer.dropConnections();
		await waitFor("the client to drop", () => !q.peer.hasClient());

		// The connect retry (unchanged) re-attaches to the same path.
		await waitFor("the client to reconnect", () => q.peer.hasClient());

		q.client.sendInject("after-retry", TG_SOURCE);
		await waitFor("the frame to arrive on the new connection", () => q.peer.frames.length === 1);
		assert.deepEqual(q.peer.frames[0], {
			type: "inject",
			text: "after-retry",
			source: TG_SOURCE,
		});
	} finally {
		await q.teardown();
	}
});
