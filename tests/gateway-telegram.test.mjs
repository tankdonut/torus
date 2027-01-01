import assert from "node:assert/strict";
import { test } from "node:test";

const { startTelegram } = await import("../extensions/gateway/telegram.ts");
const { Bot } = await import("grammy");

const BOT_INFO = { id: 42, is_bot: true, first_name: "GatewayBot", username: "gateway_test_bot" };
const GROUP_ID = -100123;
const TOKEN = "12345:fixture-token";
const MENTION_TEXT = "@gateway_test_bot ping";

let updateId = 0;

function user(id, firstName = "Sender") {
	return { id, is_bot: false, first_name: firstName };
}

const MENTION_ENTITY = { offset: 0, length: MENTION_TEXT.indexOf(" "), type: "mention" };
function dmMessage(from, text) {
	return {
		message_id: 1,
		date: 0,
		chat: { id: from.id, type: "private", first_name: from.first_name },
		from,
		text,
	};
}

function groupMessage(from, text, extras = {}) {
	return {
		message_id: 2,
		date: 0,
		chat: { id: GROUP_ID, type: "supergroup", title: "Gateway Test Group" },
		from,
		text,
		...extras,
	};
}

function config(overrides = {}) {
	return {
		botToken: TOKEN,
		dmAllowlist: ["111"],
		groups: { "-100123": { requireMention: true, allowFrom: ["111"] } },
		topics: {},
		...overrides,
	};
}

/**
 * Intercept every Bot API call: getUpdates consumes one queued batch per
 * call, and every getUpdates that finds the queue empty resolves the current
 * drained promise. Since grammY handles a fetched batch to completion before
 * the next getUpdates call, awaiting drained is a deterministic "the fed
 * update has fully passed (or been dropped by) the policy layer" signal.
 */
function makeHarness(configOverrides, onInbound) {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const queue = [];
	let resolveDrained;
	bot.api.config.use(async (_prev, method) => {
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
			return { ok: true, result: [] };
		}
		return { ok: true, result: true };
	});
	const feed = (message) => {
		updateId += 1;
		const drained = new Promise((resolve) => {
			resolveDrained = resolve;
		});
		queue.push([{ update_id: updateId, message }]);
		return drained;
	};
	const handle = startTelegram({ config: config(configOverrides), onInbound, api: bot });
	return { bot, handle, feed };
}

async function captureStderr(run) {
	const lines = [];
	const original = process.stderr.write;
	process.stderr.write = (chunk) => {
		lines.push(String(chunk));
		return true;
	};
	try {
		await run();
	} finally {
		process.stderr.write = original;
	}
	return lines.join("");
}

test("allowlisted DM update reaches onInbound with source metadata", async () => {
	const seen = [];
	const { handle, feed } = makeHarness({}, (update) => seen.push(update));
	try {
		await feed(dmMessage(user(111, "Alice"), "hello gateway"));
		assert.equal(seen.length, 1);
		assert.deepEqual(seen[0], {
			text: "hello gateway",
			source: {
				channel: "telegram",
				chatId: "111",
				chatKind: "dm",
				senderId: "111",
				senderName: "Alice",
			},
		});
	} finally {
		await handle.close();
	}
});

test("non-allowlisted DM sender is ignored", async () => {
	const seen = [];
	const { handle, feed } = makeHarness({}, (update) => seen.push(update));
	try {
		await feed(dmMessage(user(222, "Eve"), "unsolicited"));
		assert.deepEqual(seen, []);
	} finally {
		await handle.close();
	}
});

test("group message without mention is ignored, with mention reaches onInbound", async () => {
	const seen = [];
	const { handle, feed } = makeHarness({}, (update) => seen.push(update));
	try {
		await feed(groupMessage(user(111), "no salute"));
		assert.deepEqual(seen, []);

		await feed(groupMessage(user(111), MENTION_TEXT, { entities: [MENTION_ENTITY] }));
		assert.equal(seen.length, 1);
		assert.equal(seen[0].text, MENTION_TEXT);
		assert.equal(seen[0].source.chatKind, "group");
	} finally {
		await handle.close();
	}
});

test("sender outside the group's allowFrom is ignored even when mentioned", async () => {
	const seen = [];
	const { handle, feed } = makeHarness({}, (update) => seen.push(update));
	try {
		await feed(groupMessage(user(222), MENTION_TEXT, { entities: [MENTION_ENTITY] }));
		assert.deepEqual(seen, []);
	} finally {
		await handle.close();
	}
});

test("forum topic id rides in source metadata", async () => {
	const seen = [];
	const { handle, feed } = makeHarness({}, (update) => seen.push(update));
	try {
		await feed(
			groupMessage(user(111), MENTION_TEXT, {
				entities: [MENTION_ENTITY],
				is_topic_message: true,
				message_thread_id: 77,
			}),
		);
		assert.equal(seen.length, 1);
		assert.equal(seen[0].source.topicId, "77");
	} finally {
		await handle.close();
	}
});

test("oversized media is dropped with the cap named; under-cap caption delivers", async () => {
	const seen = [];
	let output = "";
	const { handle, feed } = makeHarness(
		{ mediaMaxMb: 1, groups: { "-100123": { requireMention: false, allowFrom: ["111"] } } },
		(update) => seen.push(update),
	);
	try {
		output = await captureStderr(async () => {
			await feed(
				groupMessage(user(111), "big file", {
					document: { file_id: "f1", file_unique_id: "u1", file_size: 2 * 1024 * 1024 },
				}),
			);
			assert.deepEqual(seen, []);

			await feed(
				groupMessage(user(111), undefined, {
					caption: "under the cap",
					document: { file_id: "f2", file_unique_id: "u2", file_size: 1024 },
				}),
			);
		});
		assert.equal(seen.length, 1);
		assert.equal(seen[0].text, "under the cap");
		assert.match(output, /media dropped: 2097152 bytes exceeds the 1 MB cap/);
	} finally {
		await handle.close();
	}
});

test("missing token starts inert and closes without throwing", async () => {
	const seen = [];
	const output = await captureStderr(async () => {
		for (const botToken of [null, ""]) {
			const handle = startTelegram({
				config: config({ botToken }),
				onInbound: (update) => seen.push(update),
			});
			assert.equal(handle.inert, true);
			await handle.close();
		}
	});
	assert.deepEqual(seen, []);
	assert.match(output, /channel inert: no bot token configured/);
});

test("close() stops the polling loop cleanly and is idempotent", async () => {
	const seen = [];
	const { bot, handle, feed } = makeHarness({}, (update) => seen.push(update));
	try {
		await feed(dmMessage(user(111), "hello"));
		assert.equal(seen.length, 1);
		assert.equal(bot.isRunning(), true);
		await handle.close();
		await handle.close();
		assert.equal(bot.isRunning(), false);
	} finally {
		await handle.close();
	}
});

test("handler errors are logged with the bot token scrubbed", async () => {
	let output = "";
	const { handle, feed } = makeHarness({}, () => {
		throw new Error(`delivery broke: ${TOKEN}`);
	});
	try {
		output = await captureStderr(async () => {
			await feed(dmMessage(user(111), "boom"));
		});
		assert.match(output, /update handler failed: delivery broke: \[redacted\]/);
		assert.ok(!output.includes(TOKEN), "the bot token must never appear in logs");
	} finally {
		await handle.close();
	}
});

test("topic-env targets resolve at start; missing or non-numeric env goes inert", async () => {
	process.env["GATEWAY_TELEGRAM_TOPIC_APPROVALS"] = "77";
	process.env["GATEWAY_TELEGRAM_TOPIC_BAD"] = "not-a-number";
	let output = "";
	try {
		output = await captureStderr(() => {
			const handle = startTelegram({
				config: config({
					botToken: null,
					topics: {
						approvals: { topicEnv: "GATEWAY_TELEGRAM_TOPIC_APPROVALS" },
						daily: { topicEnv: "GATEWAY_TELEGRAM_TOPIC_DAILY" },
						bad: { topicEnv: "GATEWAY_TELEGRAM_TOPIC_BAD" },
					},
				}),
				onInbound: () => {},
			});
			assert.deepEqual(handle.topics, { approvals: "77" });
		});
	} finally {
		delete process.env["GATEWAY_TELEGRAM_TOPIC_APPROVALS"];
		delete process.env["GATEWAY_TELEGRAM_TOPIC_BAD"];
	}
	assert.match(output, /topic "daily" target inert: GATEWAY_TELEGRAM_TOPIC_DAILY is unset/);
	assert.match(
		output,
		/topic "bad" target inert: GATEWAY_TELEGRAM_TOPIC_BAD does not hold a numeric topic id/,
	);
});
