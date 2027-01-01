import assert from "node:assert/strict";
import { test } from "node:test";

// Gateway callback transport: inline keyboard buttons on outbound messages
// (sendWithButtons) and the callback_query seam that resolves their pending
// interaction (waitForCallback). The transport runs the same injected-Bot
// pattern the telegram poller suite uses: a Bot whose API is intercepted via
// bot.api.config.use, so every assert reads the exact sendMessage payload,
// callback answers ride the in-process intercept, and nothing touches the
// network.
const { startTelegram } = await import("../extensions/gateway/telegram.ts");
const { startTelegramDelivery } = await import("../extensions/gateway/delivery.ts");
const { Bot } = await import("grammy");

const BOT_INFO = { id: 42, is_bot: true, first_name: "GatewayBot", username: "gateway_test_bot" };
const TOKEN = "12345:fixture-token";
const GROUP_ID = -100123;
const BUTTONS = [[{ label: "Allow", value: "allow-once" }], [{ label: "Deny", value: "deny" }]];

let updateId = 0;
let queryId = 0;

function user(id, firstName = "Sender") {
	return { id, is_bot: false, first_name: firstName };
}

const DM_PEER = user(111, "Alice");

function config(overrides = {}) {
	return {
		botToken: TOKEN,
		dmAllowlist: ["111"],
		groups: { "-100123": { requireMention: true, allowFrom: ["111"] } },
		topics: {},
		...overrides,
	};
}

function callbackQuery(from, data, chat) {
	queryId += 1;
	return {
		callback_query: {
			id: `cq${queryId}`,
			from,
			chat_instance: "-100123",
			message: { message_id: 5, date: 0, chat: chat ?? { id: from.id, type: "private" } },
			data,
		},
	};
}

/**
 * One live poller with its delivery sink over the same intercepted Bot.
 * Every API call is recorded; getUpdates consumes one queued batch per call
 * and the first queue-empty call resolves the drained promise — the same
 * deterministic "the fed update has fully passed (or been dropped by) the
 * policy layer" signal the poller suite uses.
 */
function makeHarness(configOverrides = {}, deliveryOptions = {}) {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	const queue = [];
	let resolveDrained;
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		if (method === "getMe") return { ok: true, result: BOT_INFO };
		if (method === "deleteWebhook") return { ok: true, result: true };
		if (method === "getUpdates") {
			const batch = queue.shift();
			if (batch !== undefined) return { ok: true, result: batch };
			if (resolveDrained !== undefined) {
				const resolve = resolveDrained;
				resolveDrained = undefined;
				resolve();
			}
			// Pace the queue-empty poll: an instantaneous `[]` would spin the
			// long-poll loop at allocation speed for as long as the bot runs.
			await new Promise((resolve) => {
				setTimeout(resolve, 2);
			});
			return { ok: true, result: [] };
		}
		return { ok: true, result: true };
	});
	const feedUpdate = (update) => {
		updateId += 1;
		const drained = new Promise((resolve) => {
			resolveDrained = resolve;
		});
		queue.push([{ update_id: updateId, ...update }]);
		return drained;
	};
	const cfg = config(configOverrides);
	const handle = startTelegram({ config: cfg, onInbound: () => {}, api: bot });
	const delivery = startTelegramDelivery({
		config: cfg,
		api: bot,
		callbacks: handle.callbacks,
		...deliveryOptions,
	});
	return { bot, handle, delivery, calls, feedUpdate };
}

/** True while `promise` is still unsettled after `ms` — the no-resolution probe. */
async function stillPending(promise, ms = 30) {
	return Promise.race([
		promise.then(() => false),
		new Promise((resolve) => {
			setTimeout(() => resolve(true), ms);
		}),
	]);
}

function answeredCount(calls) {
	return calls.filter((call) => call.method === "answerCallbackQuery").length;
}

/**
 * Capture both streams while `run` executes; resolves with the joined output.
 * The same filtered passthrough the delivery suite uses: the runner's own
 * stdout writes must still reach the real stream, while the gateway's own
 * "torus gateway" lines are swallowed so they never leak into the suite
 * output — and come back here for named-line assertions.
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

/** Count the byte-guard drop lines in captured output — one per dropped button. */
function dropCount(output) {
	return (output.match(/callback button dropped: callback_data exceeds 64 bytes/g) ?? []).length;
}

test("sendWithButtons maps button rows to inline_keyboard callback_data", async () => {
	const { handle, delivery, calls } = makeHarness();
	try {
		const sent = delivery.sendWithButtons("Approve the deploy?", undefined, BUTTONS);
		assert.ok(sent);
		assert.match(sent.correlationId, /^cb\d+-/);
		const call = calls.find((entry) => entry.method === "sendMessage");
		assert.ok(call);
		assert.equal(call.payload.chat_id, "111");
		assert.equal(call.payload.text, "Approve the deploy?");
		assert.deepEqual(call.payload.reply_markup, {
			inline_keyboard: [
				[{ text: "Allow", callback_data: `${sent.correlationId}:allow-once` }],
				[{ text: "Deny", callback_data: `${sent.correlationId}:deny` }],
			],
		});
		// The payload keeps every button: the fixed approval labels ride
		// well under Telegram's callback_data bound (bytes, not characters).
		for (const row of call.payload.reply_markup.inline_keyboard) {
			for (const button of row) {
				assert.ok(Buffer.byteLength(button.callback_data, "utf8") <= 64);
			}
		}
	} finally {
		await handle.close();
	}
});

test("callback resolution wakes the waiter with the chosen value and answers the query", async () => {
	const { handle, delivery, calls, feedUpdate } = makeHarness();
	try {
		const sent = delivery.sendWithButtons("card", undefined, BUTTONS);
		const wait = delivery.waitForCallback(sent.correlationId);
		await feedUpdate(callbackQuery(DM_PEER, `${sent.correlationId}:deny`));
		assert.deepEqual(await wait, { kind: "callback", value: "deny" });
		assert.ok(answeredCount(calls) > 0);
	} finally {
		await handle.close();
	}
});

test("deadline expiry resolves the waiter with the timeout denial and the id goes stale", async () => {
	const { handle, delivery, calls, feedUpdate } = makeHarness();
	try {
		const sent = delivery.sendWithButtons("card", undefined, BUTTONS, { deadlineMs: 40 });
		const wait = delivery.waitForCallback(sent.correlationId);
		assert.deepEqual(await wait, { kind: "timeout", reason: "timeout" });
		// The aged-out interaction is stale afterwards: the late callback is
		// answered (Telegram stops spinning) and dropped, resolving nothing.
		const before = answeredCount(calls);
		await feedUpdate(callbackQuery(DM_PEER, `${sent.correlationId}:allow-once`));
		assert.equal(answeredCount(calls), before + 1);
	} finally {
		await handle.close();
	}
});

test("unknown and malformed correlation ids are answered and dropped", async () => {
	const { handle, delivery, calls, feedUpdate } = makeHarness();
	try {
		const sent = delivery.sendWithButtons("card", undefined, BUTTONS);
		const wait = delivery.waitForCallback(sent.correlationId);
		const before = answeredCount(calls);
		await feedUpdate(callbackQuery(DM_PEER, "cb404-nope:deny"));
		await feedUpdate(callbackQuery(DM_PEER, "garbage"));
		await feedUpdate(callbackQuery(DM_PEER, `${sent.correlationId}:`));
		assert.equal(answeredCount(calls), before + 3);
		assert.ok(await stillPending(wait));
	} finally {
		await handle.close();
	}
});

test("callbacks from non-allowlisted senders are answered and dropped", async () => {
	const { handle, delivery, calls, feedUpdate } = makeHarness();
	try {
		const sent = delivery.sendWithButtons("card", undefined, BUTTONS);
		const wait = delivery.waitForCallback(sent.correlationId);
		const before = answeredCount(calls);
		// A DM from a sender off the dmAllowlist, and a group callback from a
		// sender off that group's allowFrom: both answered, neither resolved.
		await feedUpdate(callbackQuery(user(222, "Eve"), `${sent.correlationId}:allow-once`));
		await feedUpdate(
			callbackQuery(user(333, "Mallory"), `${sent.correlationId}:allow-once`, {
				id: GROUP_ID,
				type: "supergroup",
			}),
		);
		assert.equal(answeredCount(calls), before + 2);
		assert.ok(await stillPending(wait));
	} finally {
		await handle.close();
	}
});

test("two concurrent waiters resolve independently", async () => {
	const { handle, delivery, feedUpdate } = makeHarness();
	try {
		const first = delivery.sendWithButtons("card one", undefined, BUTTONS);
		const second = delivery.sendWithButtons("card two", undefined, BUTTONS);
		assert.notEqual(first.correlationId, second.correlationId);
		const waitFirst = delivery.waitForCallback(first.correlationId);
		const waitSecond = delivery.waitForCallback(second.correlationId);
		await feedUpdate(callbackQuery(DM_PEER, `${second.correlationId}:deny`));
		assert.deepEqual(await waitSecond, { kind: "callback", value: "deny" });
		assert.ok(await stillPending(waitFirst));
		await feedUpdate(callbackQuery(DM_PEER, `${first.correlationId}:allow-once`));
		assert.deepEqual(await waitFirst, { kind: "callback", value: "allow-once" });
	} finally {
		await handle.close();
	}
});

test("deadline falls back to the spec's approvals timeout when the caller passes none", async () => {
	const { handle, delivery } = makeHarness({}, { approvalsTimeoutMs: 40 });
	try {
		const sent = delivery.sendWithButtons("card", undefined, BUTTONS);
		const wait = delivery.waitForCallback(sent.correlationId);
		assert.deepEqual(await wait, { kind: "timeout", reason: "timeout" });
	} finally {
		await handle.close();
	}
});

test("a button whose callback_data exceeds 64 bytes is dropped and the waiter still settles at the deadline", async () => {
	const { handle, delivery, calls } = makeHarness();
	try {
		let sent;
		const output = await captureOutput(async () => {
			sent = delivery.sendWithButtons(
				"Deploy the release?",
				undefined,
				[[{ label: "Go", value: "v".repeat(100) }]],
				{ deadlineMs: 40 },
			);
			assert.ok(sent);
			// The dropped button's card still registers its pending
			// interaction: the timeout denial settles the approval-style
			// consumer instead of hanging forever.
			const wait = delivery.waitForCallback(sent.correlationId);
			assert.ok(wait);
			assert.deepEqual(await wait, { kind: "timeout", reason: "timeout" });
		});
		const call = calls.find((entry) => entry.method === "sendMessage");
		assert.ok(call);
		assert.equal(call.payload.text, "Deploy the release?");
		assert.equal(call.payload.reply_markup, undefined);
		assert.equal(dropCount(output), 1);
	} finally {
		await handle.close();
	}
});

test("a multibyte value is dropped by byte length, not char count", async () => {
	const { handle, delivery, calls } = makeHarness();
	try {
		// 30 BMP CJK characters: 30 chars but 90 UTF-8 bytes — a char-count
		// guard would let the button ride; the byte guard must drop it.
		const value = "按".repeat(30);
		assert.equal(value.length, 30);
		assert.equal(Buffer.byteLength(value, "utf8"), 90);
		const output = await captureOutput(async () => {
			const sent = delivery.sendWithButtons("card", undefined, [[{ label: "Go", value }]]);
			assert.ok(sent);
		});
		const call = calls.find((entry) => entry.method === "sendMessage");
		assert.ok(call);
		assert.equal(call.payload.reply_markup, undefined);
		assert.equal(dropCount(output), 1);
	} finally {
		await handle.close();
	}
});

test("mixed buttons keep the fitting ones and drop only the oversized ones", async () => {
	const { handle, delivery, calls } = makeHarness();
	try {
		let sameRow;
		let splitRows;
		const output = await captureOutput(async () => {
			sameRow = delivery.sendWithButtons("card", undefined, [
				[
					{ label: "Big", value: "x".repeat(100) },
					{ label: "Ok", value: "ok" },
				],
			]);
			// Split rows: the emptied row goes with its button — an empty
			// row must not ride in the markup Telegram would reject.
			splitRows = delivery.sendWithButtons("card", undefined, [
				[{ label: "Big", value: "y".repeat(100) }],
				[{ label: "Ok", value: "ok" }],
			]);
			assert.ok(sameRow);
			assert.ok(splitRows);
		});
		const sends = calls.filter((entry) => entry.method === "sendMessage");
		assert.equal(sends.length, 2);
		assert.deepEqual(sends[0].payload.reply_markup, {
			inline_keyboard: [[{ text: "Ok", callback_data: `${sameRow.correlationId}:ok` }]],
		});
		assert.deepEqual(sends[1].payload.reply_markup, {
			inline_keyboard: [[{ text: "Ok", callback_data: `${splitRows.correlationId}:ok` }]],
		});
		assert.equal(dropCount(output), 2);
	} finally {
		await handle.close();
	}
});

test("a card whose every button drops still sends text-only with its interaction registered", async () => {
	const { handle, delivery, calls } = makeHarness();
	try {
		let sent;
		const output = await captureOutput(async () => {
			sent = delivery.sendWithButtons(
				"Deploy the release?",
				undefined,
				[[{ label: "Allow", value: "a".repeat(100) }], [{ label: "Deny", value: "d".repeat(100) }]],
				{ deadlineMs: 40 },
			);
			assert.ok(sent);
			const wait = delivery.waitForCallback(sent.correlationId);
			assert.ok(wait);
			assert.deepEqual(await wait, { kind: "timeout", reason: "timeout" });
		});
		const call = calls.find((entry) => entry.method === "sendMessage");
		assert.ok(call);
		assert.equal(call.payload.text, "Deploy the release?");
		assert.equal(call.payload.reply_markup, undefined);
		assert.equal(dropCount(output), 2);
	} finally {
		await handle.close();
	}
});

test("the seam fails closed without a registry, without answerable buttons, and on unknown ids", async () => {
	const { bot, handle, delivery, calls } = makeHarness();
	try {
		// A delivery handle wired without the poller registry would produce
		// buttons that answer nothing: skip the send instead of pretending.
		const solo = startTelegramDelivery({ config: config(), api: bot });
		assert.equal(solo.sendWithButtons("card", undefined, BUTTONS), undefined);
		assert.equal(solo.waitForCallback("cb1-x"), undefined);
		assert.equal(delivery.sendWithButtons("card", undefined, []), undefined);
		assert.equal(
			delivery.sendWithButtons("card", undefined, [[{ label: "A", value: "" }]]),
			undefined,
		);
		assert.equal(delivery.waitForCallback("cb999-nope"), undefined);
		assert.ok(await stillPending(new Promise(() => {}), 1));
		assert.equal(calls.filter((call) => call.method === "sendMessage").length, 0);
	} finally {
		await handle.close();
	}
});
