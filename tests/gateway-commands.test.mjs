import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// The gateway's native command surface: /new, /reset, and /status are
// intercepted after the poller's policy layer and before the agent sees
// them. The suite covers three layers:
//
// 1. The command surface itself (handleGatewayCommand): detection, the
//    @botname suffix, and the disposition union — pure functions.
// 2. The intercept executor (dispatchInbound) over fakes: a command
//    restarts the session fresh and answers the source chat without ever
//    composing an inject frame; /status answers the self-report; ordinary
//    text injects exactly as before; a restart failure answers a scrubbed
//    failure line.
// 3. End to end over the injected-Bot harness (the callbacks suite's
//    pattern): real policy + real delivery, a fake session, so the
//    spec's happy and failure scenarios run against the real pipeline.
//
// The setMyCommands boot registration and the bridge client's queue-depth
// accessor are pinned here too; nothing touches the network.
const { handleGatewayCommand, dispatchInbound } = await import("../extensions/gateway/commands.ts");
const { connectBridgeReplies } = await import("../extensions/gateway/session.ts");
const { startTelegram } = await import("../extensions/gateway/telegram.ts");
const { startTelegramDelivery } = await import("../extensions/gateway/delivery.ts");
const { Bot } = await import("grammy");

const HOME = mkdtempSync(path.join(tmpdir(), "torus-gc-home-"));
const PREV_HOME = process.env["TORUS_HOME"];
process.env["TORUS_HOME"] = HOME;

after(() => {
	if (PREV_HOME === undefined) delete process.env["TORUS_HOME"];
	else process.env["TORUS_HOME"] = PREV_HOME;
	rmSync(HOME, { recursive: true, force: true });
});

const TOKEN = "12345:fixture-token";
const BOT_INFO = { id: 42, is_bot: true, first_name: "GatewayBot", username: "gateway_test_bot" };
const GROUP_ID = -100123;

const RESTART_RESPONSE = "New session started.";
const STATUS_RESPONSE =
	"Gateway status\nuptime: 1h 2m 3s\nqueue depth: 2\npending approvals: 3\nsession age: 42s\nlast error: none recorded";
const STATUS_RESPONSE_ZERO =
	"Gateway status\nuptime: 0s\nqueue depth: 0\npending approvals: 0\nsession age: 0s\nlast error: none recorded";

/** A minimal valid structured inject source; tests spread it to vary fields. */
const TG_SOURCE = {
	channel: "telegram",
	chatId: "111",
	chatKind: "dm",
	senderId: "111",
	senderName: "Ada",
};

const zeroStatus = () => ({ uptimeMs: 0, queueDepth: 0, pendingApprovals: 0, sessionAgeMs: 0 });

const flush = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (what, fn, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await sleep(10);
	}
	assert.fail(`${what} never happened within ${timeoutMs}ms`);
};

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

/** A session fake: records injects and restarts; restartImpl replaces the resolution. */
function fakeSession(restartImpl) {
	const injects = [];
	const restarts = [];
	return {
		injects,
		restarts,
		session: {
			sendInject: (text, source) => injects.push({ text, source }),
			restart:
				restartImpl ??
				(async (options) => {
					restarts.push(options);
				}),
		},
	};
}

/** A delivery fake: records every object-target send. */
function fakeDelivery() {
	const sends = [];
	return {
		sends,
		delivery: {
			send: async (text, target) => {
				sends.push({ text, target });
				return { kind: "sent", chatId: "111", messageId: 1 };
			},
		},
	};
}

function user(id, firstName = "Sender") {
	return { id, is_bot: false, first_name: firstName };
}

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

function harnessConfig(overrides = {}) {
	return {
		botToken: TOKEN,
		dmAllowlist: ["111"],
		groups: { "-100123": { requireMention: true, allowFrom: ["111"] } },
		topics: {},
		...overrides,
	};
}

/**
 * One live poller with its delivery sink over the same intercepted Bot.
 * Every API call is recorded; getUpdates consumes one queued batch per call
 * and the first queue-empty call resolves the drained promise — the
 * deterministic "the fed update has fully passed (or been dropped by) the
 * policy layer" signal the poller suites use. `onInbound` receives the
 * wiring holder so the caller can dispatch through the real delivery.
 */
function makeHarness(configOverrides = {}, onInbound = () => {}, intercept) {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	const queue = [];
	let resolveDrained;
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		if (intercept !== undefined) {
			const handled = intercept(method, payload);
			if (handled !== undefined) return handled;
		}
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
	const feed = (message) => {
		updateCounter += 1;
		const drained = new Promise((resolve) => {
			resolveDrained = resolve;
		});
		queue.push([{ update_id: updateCounter, message }]);
		return drained;
	};
	const wiring = { delivery: undefined };
	const cfg = harnessConfig(configOverrides);
	const handle = startTelegram({
		config: cfg,
		onInbound: (update) => onInbound(update, wiring),
		api: bot,
	});
	wiring.delivery = startTelegramDelivery({ config: cfg, api: bot, callbacks: handle.callbacks });
	return { bot, handle, calls, feed, wiring };
}

let updateCounter = 0;

/** The queue suite's fake bridge peer, trimmed to what the depth pin needs. */
function startPeer(sockPath) {
	const sockets = new Set();
	const frames = [];
	const server = net.createServer((socket) => {
		sockets.add(socket);
		let buf = "";
		socket.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			let index = buf.indexOf("\n");
			while (index !== -1) {
				frames.push(JSON.parse(buf.slice(0, index)));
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
		writeReply(text) {
			const line = `${JSON.stringify({ type: "reply", text })}\n`;
			for (const socket of sockets) socket.write(line);
		},
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise((resolve) => server.close(() => resolve()));
			rmSync(sockPath, { force: true });
		},
	};
}

// --- The command surface: detection and dispositions ---

test("command surface: /new yields the restart disposition with the exact response", () => {
	assert.deepEqual(handleGatewayCommand("/new", "111", TG_SOURCE), {
		kind: "command",
		action: "restart",
		response: RESTART_RESPONSE,
	});
});

test("command surface: /reset is the same restart disposition as /new", () => {
	assert.deepEqual(
		handleGatewayCommand("/reset", "111", TG_SOURCE),
		handleGatewayCommand("/new", "111", TG_SOURCE),
	);
});

test("command surface: /status yields the status disposition", () => {
	const disposition = handleGatewayCommand("/status", "111", TG_SOURCE, zeroStatus);
	assert.equal(disposition.kind, "command");
	assert.equal(disposition.action, "status");
});

test("command surface: the @botname suffix is stripped and ignored", () => {
	assert.deepEqual(handleGatewayCommand("/new@gatewaybot", "111", TG_SOURCE), {
		kind: "command",
		action: "restart",
		response: RESTART_RESPONSE,
	});
	assert.equal(handleGatewayCommand("/status@foo", "111", TG_SOURCE, zeroStatus).action, "status");
});

test("command surface: trailing whitespace after the command still matches", () => {
	assert.equal(handleGatewayCommand("/reset  ", "111", TG_SOURCE).action, "restart");
});

test("command surface: unknown slash commands are not commands", () => {
	for (const text of ["/help", "/foo bar", "/newer"]) {
		assert.deepEqual(handleGatewayCommand(text, "111", TG_SOURCE), { kind: "not-a-command" });
	}
});

test("command surface: ordinary and empty text are not commands", () => {
	for (const text of ["hello there", "", " /new", "please /new now"]) {
		assert.deepEqual(handleGatewayCommand(text, "111", TG_SOURCE), { kind: "not-a-command" });
	}
});

// --- The /status self-report format ---

test("command surface: /status renders the greppable self-report fields", () => {
	const disposition = handleGatewayCommand("/status", "111", TG_SOURCE, () => ({
		uptimeMs: 3_723_000,
		queueDepth: 2,
		pendingApprovals: 3,
		sessionAgeMs: 42_000,
	}));
	assert.equal(disposition.response, STATUS_RESPONSE);
});

test("command surface: /status renders zeros as zero durations and counts", () => {
	const disposition = handleGatewayCommand("/status", "111", TG_SOURCE, zeroStatus);
	assert.equal(disposition.response, STATUS_RESPONSE_ZERO);
});

test("command surface: /status durations name only the nonzero units", () => {
	const disposition = handleGatewayCommand("/status", "111", TG_SOURCE, () => ({
		uptimeMs: 3_600_000,
		queueDepth: 0,
		pendingApprovals: 0,
		sessionAgeMs: 61_000,
	}));
	assert.match(disposition.response, /(^|\n)uptime: 1h(\n|$)/);
	assert.match(disposition.response, /(^|\n)session age: 1m 1s(\n|$)/);
});

test("command surface: /status without a status provider renders the zero report", () => {
	const disposition = handleGatewayCommand("/status", "111", TG_SOURCE);
	assert.equal(disposition.response, STATUS_RESPONSE_ZERO);
});

// --- The intercept executor over fakes ---

test("intercept wiring: a policy-passing /new restarts fresh and answers without injecting", async () => {
	const { session, injects, restarts } = fakeSession();
	const { delivery, sends } = fakeDelivery();
	await dispatchInbound({ text: "/new", source: TG_SOURCE }, { session, delivery });
	assert.deepEqual(restarts, [{ fresh: true }]);
	assert.deepEqual(sends, [{ text: RESTART_RESPONSE, target: { chatId: "111" } }]);
	assert.deepEqual(injects, []);
});

test("intercept wiring: /reset rides the same fresh restart", async () => {
	const { session, injects, restarts } = fakeSession();
	const { delivery, sends } = fakeDelivery();
	await dispatchInbound({ text: "/reset", source: TG_SOURCE }, { session, delivery });
	assert.deepEqual(restarts, [{ fresh: true }]);
	assert.deepEqual(sends, [{ text: RESTART_RESPONSE, target: { chatId: "111" } }]);
	assert.deepEqual(injects, []);
});

test("intercept wiring: /status answers the self-report and restarts nothing", async () => {
	const { session, injects, restarts } = fakeSession();
	const { delivery, sends } = fakeDelivery();
	await dispatchInbound(
		{ text: "/status", source: TG_SOURCE },
		{
			session,
			delivery,
			status: () => ({ uptimeMs: 5_000, queueDepth: 1, pendingApprovals: 2, sessionAgeMs: 3_000 }),
		},
	);
	assert.deepEqual(restarts, []);
	assert.deepEqual(injects, []);
	assert.equal(sends.length, 1);
	assert.match(sends[0].text, /uptime: 5s/);
	assert.match(sends[0].text, /queue depth: 1/);
	assert.match(sends[0].text, /pending approvals: 2/);
	assert.match(sends[0].text, /session age: 3s/);
});

test("intercept wiring: a non-command text injects with its source as before", async () => {
	const { session, injects, restarts } = fakeSession();
	const { delivery, sends } = fakeDelivery();
	await dispatchInbound({ text: "hello there", source: TG_SOURCE }, { session, delivery });
	assert.deepEqual(injects, [{ text: "hello there", source: TG_SOURCE }]);
	assert.deepEqual(restarts, []);
	assert.deepEqual(sends, []);
});

test("intercept wiring: the command response routes to the source chat and topic", async () => {
	const { session } = fakeSession();
	const { delivery, sends } = fakeDelivery();
	const source = { ...TG_SOURCE, topicId: "77" };
	await dispatchInbound({ text: "/new", source }, { session, delivery });
	assert.deepEqual(sends[0].target, { chatId: "111", topicId: "77" });
});

test("intercept wiring: a restart failure answers the scrubbed failure line and injects nothing", async () => {
	const { session, injects, restarts } = fakeSession(async () => {
		throw new Error(`boom ${TOKEN}`);
	});
	const { delivery, sends } = fakeDelivery();
	await dispatchInbound({ text: "/new", source: TG_SOURCE }, { session, delivery, token: TOKEN });
	assert.deepEqual(restarts, []);
	assert.deepEqual(injects, []);
	assert.deepEqual(sends, [
		{ text: "session restart failed: boom [redacted]", target: { chatId: "111" } },
	]);
});

test("intercept wiring: without a token the failure line carries the cause verbatim", async () => {
	const { session } = fakeSession(async () => {
		throw new Error("boom");
	});
	const { delivery, sends } = fakeDelivery();
	await dispatchInbound({ text: "/new", source: TG_SOURCE }, { session, delivery });
	assert.equal(sends.length, 1);
	assert.equal(sends[0].text, "session restart failed: boom");
});

// --- The boot's setMyCommands registration ---

test("boot registration: the bot registers the three commands once at start", async () => {
	const { handle, calls } = makeHarness({}, () => {});
	try {
		await flush();
		await flush();
		const registrations = calls.filter((call) => call.method === "setMyCommands");
		assert.equal(registrations.length, 1);
		assert.deepEqual(registrations[0].payload, {
			commands: [
				{ command: "new", description: "Start a fresh session" },
				{ command: "reset", description: "Start a fresh session" },
				{ command: "status", description: "Gateway status report" },
			],
		});
	} finally {
		await handle.close();
	}
});

test("boot registration: a registration failure logs one scrubbed line and the bot keeps working", async () => {
	const seen = [];
	const output = await captureStderr(async () => {
		const { handle, feed } = makeHarness(
			{},
			(update) => seen.push(update),
			(method) => {
				if (method === "setMyCommands") throw new Error(`registry down ${TOKEN}`);
				return undefined;
			},
		);
		try {
			await flush();
			await flush();
			await feed(dmMessage(user(111), "hello gateway"));
			assert.equal(seen.length, 1);
		} finally {
			await handle.close();
		}
	});
	const failures = output
		.split("\n")
		.filter((line) => line.includes("command registration failed"));
	assert.equal(failures.length, 1);
	assert.ok(failures[0].includes("[redacted]"), `expected scrubbed line, got: ${failures[0]}`);
	assert.ok(!failures[0].includes(TOKEN), "the failure line must not carry the token");
});

// --- The bridge client's queue-depth accessor ---

let sockSeq = 0;

test("session accessors: the bridge client reports its parked message count", async () => {
	sockSeq += 1;
	const sockPath = path.join(HOME, `qd-${sockSeq}.sock`);
	const peer = startPeer(sockPath);
	await peer.ready;
	const client = connectBridgeReplies(sockPath, () => {});
	try {
		await waitFor("the client to connect", peer.hasClient);
		assert.equal(client.queueDepth(), 0);
		client.sendInject("first", TG_SOURCE);
		client.sendInject("second", TG_SOURCE);
		assert.equal(client.queueDepth(), 1);
		peer.writeReply("done first");
		await waitFor("the parked frame to dispatch", () => peer.frames.length >= 2);
		assert.equal(client.queueDepth(), 0);
	} finally {
		client.close();
		await peer.close();
	}
});

// --- End to end over the real policy + delivery pipeline ---

test("end to end: an authorized /status replies with the self-report and injects nothing", async () => {
	const { session, injects, restarts } = fakeSession();
	const { handle, calls, feed, wiring } = makeHarness({}, (update) =>
		dispatchInbound(update, {
			session,
			delivery: wiring.delivery,
			status: zeroStatus,
			token: TOKEN,
		}),
	);
	try {
		await feed(dmMessage(user(111), "/status"));
		await waitFor("the status reply to send", () => calls.some((c) => c.method === "sendMessage"));
		const sends = calls.filter((c) => c.method === "sendMessage");
		assert.equal(sends.length, 1);
		assert.equal(String(sends[0].payload.chat_id), "111");
		assert.match(sends[0].payload.text, /uptime: 0s/);
		assert.match(sends[0].payload.text, /queue depth: 0/);
		assert.match(sends[0].payload.text, /pending approvals: 0/);
		assert.match(sends[0].payload.text, /session age: 0s/);
		assert.match(sends[0].payload.text, /last error: none recorded/);
		assert.deepEqual(injects, []);
		assert.deepEqual(restarts, []);
	} finally {
		await handle.close();
	}
});

test("end to end: /new from a non-allowlisted sender is dropped with no reply and no restart", async () => {
	const { session, injects, restarts } = fakeSession();
	const seen = [];
	const { handle, calls, feed, wiring } = makeHarness({ dmAllowlist: ["111"] }, (update) => {
		seen.push(update);
		return dispatchInbound(update, {
			session,
			delivery: wiring.delivery,
			token: TOKEN,
		});
	});
	try {
		await feed(dmMessage(user(222), "/new"));
		assert.deepEqual(seen, [], "the policy layer must drop the update before the intercept");
		assert.deepEqual(restarts, []);
		assert.deepEqual(injects, []);
		assert.equal(
			calls.filter((c) => c.method === "sendMessage").length,
			0,
			"a dropped command must not produce a reply",
		);
	} finally {
		await handle.close();
	}
});

test("end to end: a bare /new in a requireMention group is dropped by the mention gate", async () => {
	const { session, injects, restarts } = fakeSession();
	const seen = [];
	const { handle, calls, feed, wiring } = makeHarness({}, (update) => {
		seen.push(update);
		return dispatchInbound(update, {
			session,
			delivery: wiring.delivery,
			token: TOKEN,
		});
	});
	try {
		await feed(groupMessage(user(111), "/new"));
		assert.deepEqual(seen, [], "commands get no mention-gate bypass");
		assert.deepEqual(restarts, []);
		assert.deepEqual(injects, []);
		assert.equal(calls.filter((c) => c.method === "sendMessage").length, 0);
	} finally {
		await handle.close();
	}
});

test("end to end: /new@botname from an allowlisted group sender restarts and replies to the group", async () => {
	const { session, injects, restarts } = fakeSession();
	const { handle, calls, feed, wiring } = makeHarness(
		{ groups: { "-100123": { requireMention: false, allowFrom: ["111"] } } },
		(update) =>
			dispatchInbound(update, {
				session,
				delivery: wiring.delivery,
				token: TOKEN,
			}),
	);
	try {
		await feed(groupMessage(user(111), "/new@gateway_test_bot"));
		await waitFor("the restart reply to send", () => calls.some((c) => c.method === "sendMessage"));
		const sends = calls.filter((c) => c.method === "sendMessage");
		assert.equal(sends.length, 1);
		assert.equal(String(sends[0].payload.chat_id), "-100123");
		assert.equal(sends[0].payload.text, RESTART_RESPONSE);
		assert.deepEqual(restarts, [{ fresh: true }]);
		assert.deepEqual(injects, []);
	} finally {
		await handle.close();
	}
});
