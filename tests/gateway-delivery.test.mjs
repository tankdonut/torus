import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// Gateway outbound delivery: the DeliverySink over Telegram (topic-aware
// sendMessage, inert-channel log fallback, reply routing, truncation,
// message refs via the ref-returning send + deleteMessage) plus
// the bridge reply-frame client on the session spawner. The transport is the
// same injected-Bot pattern the telegram poller suite uses: a Bot whose API
// is intercepted via bot.api.config.use, so every assert reads the exact
// sendMessage payload and nothing touches the network.
const { startTelegramDelivery } = await import("../extensions/gateway/delivery.ts");
const { startScheduler } = await import("../extensions/gateway/scheduler.ts");
const { connectBridgeReplies, decodeReplyFrame } = await import("../extensions/gateway/session.ts");
const { Bot } = await import("grammy");

const BOT_INFO = { id: 42, is_bot: true, first_name: "GatewayBot", username: "gateway_test_bot" };
const TOKEN = "12345:fixture-token";
const HOST_CHAT = "-100123";
const DM_CHAT = "111";
const TOPIC_ID = "777";
const TOPIC_ENV = "GATEWAY_DELIVERY_TOPIC_DAILY";
// The canned server_error text the scheduler's alert table produces for the
// job name "job" (scheduler.ts FAILURE_TEXTS; not exported).
const CANNED_SERVER_ERROR =
	'Automation "job" failed: the provider returned a server error. This is usually transient; it will retry at its next scheduled time.';

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-delivery-"));
let dirCounter = 0;
after(() => {
	rmSync(tmpRoot, { force: true, recursive: true });
});

function newTempDir(label) {
	dirCounter += 1;
	const dir = join(tmpRoot, `${label}-${dirCounter}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function config(overrides = {}) {
	return {
		botToken: TOKEN,
		dmAllowlist: [DM_CHAT],
		groups: { [HOST_CHAT]: { requireMention: true, allowFrom: [DM_CHAT] } },
		topics: { daily: { topicEnv: TOPIC_ENV } },
		...overrides,
	};
}

/** Bot whose API is intercepted in-process; records every call's method + payload. */
function makeBot(sendResult) {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		return { ok: true, result: sendResult ?? true };
	});
	return { bot, calls };
}

/**
 * Capture both streams while `run` executes; resolves with the joined output.
 * The capture is a filtered passthrough: the runner's own stdout writes (the
 * channel `node --test` parses) must still reach the real stream or the
 * parent loses sync and drops neighboring subtests, while the gateway's
 * own "torus gateway" lines are swallowed so they never leak into the
 * suite output.
 */
async function captureOutput(run) {
	const lines = [];
	const isGatewayLine = (chunk) => String(chunk).startsWith("torus gateway");
	const originalOut = process.stdout.write.bind(process.stdout);
	const originalErr = process.stderr.write.bind(process.stderr);
	process.stdout.write = (chunk) => {
		lines.push(String(chunk));
		return isGatewayLine(chunk) ? true : originalOut(chunk);
	};
	process.stderr.write = (chunk) => {
		lines.push(String(chunk));
		return isGatewayLine(chunk) ? true : originalErr(chunk);
	};
	try {
		await run();
	} finally {
		process.stdout.write = originalOut;
		process.stderr.write = originalErr;
	}
	return lines.join("");
}

/** Let the intercepted send's microtasks settle before asserting on calls. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(what, fn, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail(`${what} never happened within ${timeoutMs}ms`);
}

function announceJob(overrides = {}) {
	return {
		name: "job",
		schedule: { kind: "every", everyMs: 15 * 60_000 },
		deliver: "announce",
		topicEnv: TOPIC_ENV,
		tools: [],
		body: "run the thing",
		...overrides,
	};
}

test("an announce job's result is delivered to the job's topic target", async () => {
	const dir = newTempDir("announce");
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({
		config: config(),
		topics: { daily: TOPIC_ID },
		api: bot,
	});
	process.env[TOPIC_ENV] = TOPIC_ID;
	let handle;
	try {
		handle = startScheduler({
			jobs: [announceJob()],
			sink: delivery,
			fire: async () => ({ ok: true, text: "daily summary" }),
			statePath: join(dir, "state.json"),
		});
		await handle.forceFire("job");
		await flush();
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, "sendMessage");
		assert.deepEqual(calls[0].payload, {
			chat_id: HOST_CHAT,
			text: "daily summary",
			message_thread_id: 777,
		});
	} finally {
		delete process.env[TOPIC_ENV];
		if (handle !== undefined) await handle.close();
	}
});

test("a no-deliver job result produces no outbound call", async () => {
	const dir = newTempDir("no-deliver");
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	let handle;
	try {
		handle = startScheduler({
			jobs: [announceJob({ name: "quiet", deliver: "no-deliver", topicEnv: undefined })],
			sink: delivery,
			fire: async () => ({ ok: true, text: "ran quietly" }),
			statePath: join(dir, "state.json"),
		});
		await handle.forceFire("quiet");
		await flush();
		assert.deepEqual(calls, []);
	} finally {
		if (handle !== undefined) await handle.close();
	}
});

test("a failure alert reaches the configured target with the canned text", async () => {
	const dir = newTempDir("alert");
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({
		config: config(),
		topics: { daily: TOPIC_ID },
		api: bot,
	});
	process.env[TOPIC_ENV] = TOPIC_ID;
	let handle;
	try {
		// A no-deliver job: it stays silent on success but still alerts on
		// failure, so this also pins that alerts ride the same sink.
		handle = startScheduler({
			jobs: [announceJob({ deliver: "no-deliver" })],
			sink: delivery,
			fire: async () => ({ ok: false, error: "the provider returned a server error" }),
			statePath: join(dir, "state.json"),
		});
		await handle.forceFire("job");
		await flush();
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, "sendMessage");
		assert.deepEqual(calls[0].payload, {
			chat_id: HOST_CHAT,
			text: CANNED_SERVER_ERROR,
			message_thread_id: 777,
		});
	} finally {
		delete process.env[TOPIC_ENV];
		if (handle !== undefined) await handle.close();
	}
});

test("an inert channel stays on the log sink with no outbound calls", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config({ botToken: null }), api: bot });
	const output = await captureOutput(async () => {
		delivery.announce("summary", "777");
		delivery.alert("timeout", "the run timed out", "777");
		delivery.deliverReply("reply text");
		await flush();
	});
	assert.deepEqual(calls, []);
	assert.match(output, /torus gateway: announce to 777: summary/);
	assert.match(output, /torus gateway: alert \[timeout\] to 777: the run timed out/);
	assert.match(output, /reply undelivered \(channel inert\): reply text/);
});

test("a reply frame routes through delivery to the default chat target", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	delivery.deliverReply("settled answer");
	await flush();
	assert.equal(calls.length, 1);
	assert.equal(calls[0].method, "sendMessage");
	assert.deepEqual(calls[0].payload, { chat_id: DM_CHAT, text: "settled answer" });
});

test("a reply frame with a source target lands in that chat and forum topic", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	delivery.deliverReply("settled answer", { chatId: HOST_CHAT, topicId: TOPIC_ID });
	await flush();
	assert.equal(calls.length, 1);
	assert.equal(calls[0].method, "sendMessage");
	assert.deepEqual(calls[0].payload, {
		chat_id: HOST_CHAT,
		text: "settled answer",
		message_thread_id: 777,
	});
});

test("a source target with a non-numeric topicId falls back to the default target with the named line", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		delivery.deliverReply("settled answer", { chatId: HOST_CHAT, topicId: "not-a-topic" });
		await flush();
	});
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].payload, { chat_id: DM_CHAT, text: "settled answer" });
	assert.ok(
		output.includes(
			"torus gateway delivery: reply target unresolved for chat -100123, using default target\n",
		),
		`expected the exact fallback line, got: ${output}`,
	);
});

test("a source target with a missing or empty chatId falls back the same way", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		delivery.deliverReply("no chat", { topicId: TOPIC_ID });
		delivery.deliverReply("empty chat", { chatId: "", topicId: TOPIC_ID });
		await flush();
	});
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[0].payload, { chat_id: DM_CHAT, text: "no chat" });
	assert.deepEqual(calls[1].payload, { chat_id: DM_CHAT, text: "empty chat" });
	const line =
		"torus gateway delivery: reply target unresolved for chat unknown, using default target\n";
	assert.equal(
		output.split(line).length - 1,
		2,
		`expected the fallback line once per unresolvable send, got: ${output}`,
	);
});

test("a reply frame without a target keeps the default-target route silently", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		delivery.deliverReply("settled answer", undefined);
		await flush();
	});
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].payload, { chat_id: DM_CHAT, text: "settled answer" });
	assert.ok(
		!output.includes("reply target unresolved"),
		`expected no fallback line for a targetless frame, got: ${output}`,
	);
});

test("a bridge reply frame reaches delivery through the session reply client", async () => {
	const dir = newTempDir("reply-socket");
	const socketPath = join(dir, "bridge.sock");
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });

	// A stand-in bridge: one connection, one reply frame, then held open for
	// the inject round trip (closed in the finally).
	const received = [];
	const server = net.createServer((socket) => {
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			for (const line of chunk.split("\n")) {
				if (line.length > 0) received.push(line);
			}
		});
		socket.write(`${JSON.stringify({ type: "reply", text: "bridged reply" })}\n`);
	});
	await new Promise((resolve) => {
		server.once("listening", resolve);
		server.listen(socketPath);
	});

	// The boot's wiring shape: reply frames hand straight to delivery, and
	// the handle's sendInject carries inbound text back to the session.
	const client = connectBridgeReplies(socketPath, (text) => delivery.deliverReply(text));
	try {
		await waitFor("the bridged reply to reach sendMessage", () => calls.length > 0);
		assert.equal(calls[0].method, "sendMessage");
		assert.deepEqual(calls[0].payload, { chat_id: DM_CHAT, text: "bridged reply" });
		client.sendInject("gateway inject smoke", {
			channel: "telegram",
			chatId: "000",
			chatKind: "dm",
			senderId: "000",
			senderName: "operator",
		});
		await waitFor("the structured inject frame to reach the bridge", () =>
			received.some(
				(line) =>
					line.includes('"type":"inject"') &&
					line.includes("gateway inject smoke") &&
					line.includes('"chatId":"000"'),
			),
		);
	} finally {
		client.close();
		server.close();
	}
});

test("a bridge reply frame with a target routes to its source chat and topic", async () => {
	const dir = newTempDir("reply-target-socket");
	const socketPath = join(dir, "bridge.sock");
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });

	// A stand-in bridge: one connection, one reply frame carrying its source
	// target, then held open (closed in the finally).
	const server = net.createServer((socket) => {
		socket.setEncoding("utf8");
		socket.on("data", () => {});
		socket.write(
			`${JSON.stringify({
				type: "reply",
				text: "bridged reply",
				target: { chatId: HOST_CHAT, topicId: TOPIC_ID },
			})}\n`,
		);
	});
	await new Promise((resolve) => {
		server.once("listening", resolve);
		server.listen(socketPath);
	});

	// The boot's wiring shape: the reply frame's target rides delivery's
	// source path; a frame without one keeps the default-target route.
	const client = connectBridgeReplies(socketPath, (text, target) =>
		delivery.deliverReply(text, target),
	);
	try {
		await waitFor("the targeted reply to reach sendMessage", () => calls.length > 0);
		assert.equal(calls[0].method, "sendMessage");
		assert.deepEqual(calls[0].payload, {
			chat_id: HOST_CHAT,
			text: "bridged reply",
			message_thread_id: 777,
		});
	} finally {
		client.close();
		server.close();
	}
});

test("reply frame decoding mirrors the bridge's discipline", () => {
	assert.deepEqual(decodeReplyFrame('{"type":"reply","text":"hi"}'), { text: "hi" });
	assert.deepEqual(decodeReplyFrame('{"type":"reply","text":"hi"}\n'), { text: "hi" });
	assert.deepEqual(
		decodeReplyFrame('{"type":"reply","text":"hi","target":{"chatId":"5","topicId":"7"}}'),
		{ text: "hi", target: { chatId: "5", topicId: "7" } },
	);
	assert.deepEqual(decodeReplyFrame('{"type":"reply","text":"hi","target":{"chatId":"5"}}'), {
		text: "hi",
		target: { chatId: "5" },
	});
	assert.equal(decodeReplyFrame('{"type":"reply","text":"hi","target":"nope"}'), undefined);
	assert.equal(decodeReplyFrame('{"type":"reply","text":"hi","target":{"chatId":""}}'), undefined);
	assert.equal(
		decodeReplyFrame('{"type":"reply","text":"hi","target":{"chatId":"5","topicId":7}}'),
		undefined,
	);
	assert.equal(decodeReplyFrame('{"type":"inject","text":"hi"}'), undefined);
	assert.equal(decodeReplyFrame('{"type":"reply"}'), undefined);
	assert.equal(decodeReplyFrame("{nope"), undefined);
	assert.equal(decodeReplyFrame("[]"), undefined);
	const oversized = `{"type":"reply","text":"${"x".repeat(40000)}"}`;
	assert.equal(decodeReplyFrame(oversized), undefined);
});

test("oversized text is truncated with the documented ellipsis suffix", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	delivery.announce("x".repeat(5000));
	delivery.deliverReply("y".repeat(4097));
	await flush();
	assert.equal(calls.length, 2);
	for (const call of calls) {
		assert.equal(call.method, "sendMessage");
		assert.equal(call.payload.text.length, 4096);
		assert.ok(call.payload.text.endsWith("…"));
	}
});

test("an announce without a topic target lands on the default chat target", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	delivery.announce("no-topic summary");
	await flush();
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].payload, { chat_id: DM_CHAT, text: "no-topic summary" });
});

test("an unresolvable target is skipped with a named line, never silently", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		delivery.announce("summary", "not-a-topic");
		await flush();
	});
	assert.deepEqual(calls, []);
	assert.match(output, /send skipped: target "not-a-topic"/);
});

test("a ref-returning send resolves the sent message ref the api reports", async () => {
	const { bot, calls } = makeBot({
		message_id: 4242,
		date: 0,
		chat: { id: Number(DM_CHAT), type: "private" },
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const ref = await delivery.send("queued notice");
	assert.deepEqual(ref, { kind: "sent", chatId: DM_CHAT, messageId: 4242 });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].method, "sendMessage");
	assert.deepEqual(calls[0].payload, { chat_id: DM_CHAT, text: "queued notice" });
});

test("a ref-returning send to an unresolvable target resolves skipped with today's named line", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		const result = await delivery.send("summary", "not-a-topic");
		assert.deepEqual(result, { kind: "skipped", reason: "unresolvable destination" });
	});
	assert.deepEqual(calls, []);
	assert.ok(
		output.includes(
			'torus gateway delivery: send skipped: target "not-a-topic" is neither a numeric topic id nor a resolved topic name\n',
		),
		`expected today's exact skip line, got: ${output}`,
	);
});

test("an object-target send resolves the source path directly, with no group-chat indirection", async () => {
	const { bot, calls } = makeBot({
		message_id: 4242,
		date: 0,
		chat: { id: 555, type: "supergroup" },
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const ref = await delivery.send("notice", { chatId: "555", topicId: "42" });
	assert.deepEqual(ref, { kind: "sent", chatId: "555", messageId: 4242 });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].method, "sendMessage");
	assert.deepEqual(calls[0].payload, {
		chat_id: "555",
		text: "notice",
		message_thread_id: 42,
	});
});

test("a string target on the widened send keeps the announce/alert resolution", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	await delivery.send("summary", TOPIC_ID);
	await flush();
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].payload, {
		chat_id: HOST_CHAT,
		text: "summary",
		message_thread_id: 777,
	});
});

test("a failed ref-returning send logs one scrubbed line and still rejects", async () => {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		throw new Error(`sendMessage exploded (${TOKEN})`);
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		await assert.rejects(() => delivery.send("queued notice"), /sendMessage exploded/);
	});
	assert.equal(calls.length, 1);
	assert.ok(
		output.includes("torus gateway delivery: send failed: sendMessage exploded ([redacted])\n"),
		`expected the exact scrubbed failure line, got: ${output}`,
	);
	assert.ok(!output.includes(TOKEN), "the bot token must never reach the log");
});

test("deleteMessage calls the api with the ref's chat and message ids", async () => {
	const { bot, calls } = makeBot();
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	await delivery.deleteMessage({ chatId: DM_CHAT, messageId: 4242 });
	assert.deepEqual(calls, [
		{ method: "deleteMessage", payload: { chat_id: DM_CHAT, message_id: 4242 } },
	]);
});

test("deleting an already-gone message logs one scrubbed line and does not throw", async () => {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		throw new Error(`Bad Request: message to delete not found (${TOKEN})`);
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		await delivery.deleteMessage({ chatId: DM_CHAT, messageId: 4242 });
	});
	assert.deepEqual(calls, [
		{ method: "deleteMessage", payload: { chat_id: DM_CHAT, message_id: 4242 } },
	]);
	assert.ok(
		output.includes(
			"torus gateway delivery: message delete failed: Bad Request: message to delete not found ([redacted])\n",
		),
		`expected one scrubbed delete-failure line, got: ${output}`,
	);
	assert.ok(!output.includes(TOKEN), "the bot token must never reach the log");
});

test("sendTyping sends the typing chat action, with the thread when the source carries a topic", async () => {
	const { bot, calls } = makeBot(true);
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	await delivery.sendTyping({ chatId: DM_CHAT });
	await delivery.sendTyping({ chatId: "555", topicId: "42" });
	assert.deepEqual(calls, [
		{ method: "sendChatAction", payload: { chat_id: DM_CHAT, action: "typing" } },
		{
			method: "sendChatAction",
			payload: { chat_id: "555", action: "typing", message_thread_id: 42 },
		},
	]);
});

test("sendTyping never throws and rejects with a scrubbed cause, logging nothing itself", async () => {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		throw new Error(`Bad Request: chat not found (${TOKEN})`);
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		// The call returns a promise without throwing; the rejection carries
		// the scrubbed cause for the keepalive's mute policy to log.
		const flight = delivery.sendTyping({ chatId: DM_CHAT });
		await assert.rejects(flight, /chat not found \(\[redacted\]\)/);
	});
	assert.equal(calls.length, 1);
	assert.ok(!output.includes(TOKEN), "the bot token must never reach the log");
	assert.ok(!output.includes("torus gateway delivery"), "the handle logs no typing failure line");
});

test("the inert channel's sendTyping resolves without api calls", async () => {
	const { bot, calls } = makeBot(true);
	const delivery = startTelegramDelivery({ config: config({ botToken: null }), api: bot });
	await delivery.sendTyping({ chatId: DM_CHAT });
	assert.equal(calls.length, 0);
});

test("announce stays fire-and-forget: it returns before the intercepted send settles", async () => {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	let settled = false;
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		await gate;
		settled = true;
		return { ok: true, result: true };
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	// The `=== undefined` pin fails if the sink ever turns async: fire-and-forget is the contract.
	assert.equal(delivery.announce("detached summary"), undefined);
	await flush();
	assert.equal(calls.length, 1);
	assert.ok(!settled);
	release();
	await flush();
	assert.ok(settled);
});

test("sendCard posts a silent message and resolves the sent ref", async () => {
	const { bot, calls } = makeBot({
		message_id: 4242,
		date: 0,
		chat: { id: Number(DM_CHAT), type: "private" },
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const result = await delivery.sendCard("Working", { chatId: DM_CHAT });
	assert.deepEqual(result, { kind: "sent", chatId: DM_CHAT, messageId: 4242 });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].method, "sendMessage");
	assert.deepEqual(calls[0].payload, {
		chat_id: DM_CHAT,
		text: "Working",
		disable_notification: true,
	});
});

test("sendCard keeps the source target's thread options", async () => {
	const { bot, calls } = makeBot({
		message_id: 4242,
		date: 0,
		chat: { id: 555, type: "supergroup" },
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const result = await delivery.sendCard("Working", { chatId: "555", topicId: "42" });
	assert.deepEqual(result, { kind: "sent", chatId: "555", messageId: 4242 });
	assert.deepEqual(calls[0].payload, {
		chat_id: "555",
		text: "Working",
		message_thread_id: 42,
		disable_notification: true,
	});
});

test("editCard edits a delivered card in place and resolves edited", async () => {
	const { bot, calls } = makeBot(true);
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const result = await delivery.editCard({ chatId: DM_CHAT, messageId: 4242 }, "Working\nSearch");
	assert.equal(result, "edited");
	assert.deepEqual(calls, [
		{
			method: "editMessageText",
			payload: { chat_id: DM_CHAT, message_id: 4242, text: "Working\nSearch" },
		},
	]);
});

test("editCard swallows the not-modified rejection as unchanged with no log line", async () => {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		throw new Error("Bad Request: message is not modified");
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		const result = await delivery.editCard({ chatId: DM_CHAT, messageId: 4242 }, "Working");
		assert.equal(result, "unchanged");
	});
	assert.equal(calls.length, 1);
	assert.ok(!output.includes("card edit failed"), `no failure line expected, got: ${output}`);
});

test("editCard logs one scrubbed line and resolves failed on other rejections", async () => {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		throw new Error(`Bad Request: message is too long (${TOKEN})`);
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		const result = await delivery.editCard({ chatId: DM_CHAT, messageId: 4242 }, "Working");
		assert.equal(result, "failed");
	});
	assert.equal(calls.length, 1);
	assert.ok(
		output.includes(
			"torus gateway delivery: card edit failed: Bad Request: message is too long ([redacted])\n",
		),
		`expected one scrubbed edit-failure line, got: ${output}`,
	);
	assert.ok(!output.includes(TOKEN), "the bot token must never reach the log");
});

test("deleteMessage resolves true when the api accepts the delete", async () => {
	const { bot, calls } = makeBot(true);
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const accepted = await delivery.deleteMessage({ chatId: DM_CHAT, messageId: 4242 });
	assert.equal(accepted, true);
	assert.deepEqual(calls, [
		{ method: "deleteMessage", payload: { chat_id: DM_CHAT, message_id: 4242 } },
	]);
});

test("deleteMessage resolves false when the api rejects the delete", async () => {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		throw new Error(`Bad Request: message to delete not found (${TOKEN})`);
	});
	const delivery = startTelegramDelivery({ config: config(), api: bot });
	const output = await captureOutput(async () => {
		const accepted = await delivery.deleteMessage({ chatId: DM_CHAT, messageId: 4242 });
		assert.equal(accepted, false);
	});
	assert.ok(
		output.includes(
			"torus gateway delivery: message delete failed: Bad Request: message to delete not found ([redacted])\n",
		),
		`the failure line is unchanged, got: ${output}`,
	);
});
