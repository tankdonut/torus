import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// The gateway's progress card: the pure renderer that composes a live card
// snapshot into card text, and the per-conversation controller that gates its
// creation, throttles its edits, freezes it at settle, and deletes it after
// the final answer lands. The renderer is tested as a pure function; the
// lifecycle is observed through a fake delivery handle's call log and a fake
// clock injected into the controller, so no test waits on wall time. The
// bridge-client forwarding (progress frames + settle order) is exercised over
// a real unix socket; the card's silence is asserted against the real
// delivery handle with an intercepted bot api, the same pattern the delivery
// suite uses.
const { renderProgressCard, createProgressController } = await import(
	"../extensions/gateway/progress.ts"
);
const { startTelegramDelivery } = await import("../extensions/gateway/delivery.ts");
const { connectBridgeReplies } = await import("../extensions/gateway/session.ts");
const { Bot } = await import("grammy");

const BOT_INFO = { id: 42, is_bot: true, first_name: "GatewayBot", username: "gateway_test_bot" };
const TOKEN = "12345:fixture-token";
const DM_CHAT = "111";

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-progress-"));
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

function streaming(overrides = {}) {
	return {
		mode: "progress",
		labels: ["Working"],
		maxLines: 8,
		maxLineChars: 120,
		toolProgress: false,
		...overrides,
	};
}

function renderCfg(overrides = {}) {
	return {
		labels: ["Working"],
		maxLines: 8,
		maxLineChars: 120,
		toolProgress: false,
		...overrides,
	};
}

function snapshot(overrides = {}) {
	return { laneKey: "default:111", tools: [], ...overrides };
}

function source(overrides = {}) {
	return {
		channel: "telegram",
		chatId: DM_CHAT,
		chatKind: "dm",
		senderId: DM_CHAT,
		senderName: "operator",
		...overrides,
	};
}

/**
 * A fake clock: `now` returns the advanced virtual time, timers are recorded
 * and fired in schedule order by `advance`, so throttle intervals, the
 * creation gate, and the delete dwell are exercised without wall time.
 */
function makeClock() {
	let nowMs = 0;
	let seq = 0;
	const timers = [];
	return {
		now: () => nowMs,
		setTimeout: (fn, ms) => {
			seq += 1;
			const timer = { id: seq, fn, at: nowMs + ms };
			timers.push(timer);
			return timer;
		},
		clearTimeout: (timer) => {
			const index = timers.indexOf(timer);
			if (index !== -1) timers.splice(index, 1);
		},
		advance(ms) {
			nowMs += ms;
			for (;;) {
				const due = timers
					.filter((timer) => timer.at <= nowMs)
					.sort((a, b) => a.at - b.at || a.id - b.id)[0];
				if (due === undefined) break;
				timers.splice(timers.indexOf(due), 1);
				due.fn();
			}
		},
		pending: () => timers.length,
	};
}

/** A fake card handle: records every call with its arguments, fail modes configurable. */
function makeHandle(overrides = {}) {
	const calls = [];
	const state = {
		editMode: overrides.editMode ?? "ok",
		deleteOk: overrides.deleteOk !== false,
		typingFail: overrides.typingFail === true,
	};
	const handle = {
		async sendCard(text, target) {
			calls.push({ op: "sendCard", text, target });
			const sent = calls.filter((call) => call.op === "sendCard").length;
			return { kind: "sent", chatId: target.chatId, messageId: 500 + sent };
		},
		async editCard(ref, text) {
			calls.push({ op: "editCard", ref, text });
			if (state.editMode === "fail") return "failed";
			if (state.editMode === "unchanged") return "unchanged";
			return "edited";
		},
		async deleteMessage(ref) {
			calls.push({ op: "deleteMessage", ref });
			return state.deleteOk;
		},
		async sendTyping(target) {
			calls.push({ op: "sendTyping", target });
			if (state.typingFail) return Promise.reject(new Error("send failed"));
		},
	};
	return { handle, calls, state };
}

function controller(handle, clock, overrides = {}) {
	return createProgressController({
		config: overrides.config ?? streaming(),
		handle,
		now: clock.now,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
	});
}

/** Let the fake handle's promise callbacks settle before asserting on state. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(what, fn, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fn()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail(`${what} never happened within ${timeoutMs}ms`);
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

/** Bot whose API is intercepted in-process; records every call's method + payload. */
function makeBot(sendResult, intercept) {
	const bot = new Bot(TOKEN, { botInfo: BOT_INFO });
	const calls = [];
	bot.api.config.use(async (_prev, method, payload) => {
		calls.push({ method, payload });
		if (intercept !== undefined) return intercept(method, payload);
		return { ok: true, result: sendResult ?? true };
	});
	return { bot, calls };
}

test("an empty snapshot renders the label-only card", () => {
	assert.equal(renderProgressCard(snapshot(), renderCfg()), "Working");
});

test("a single-label pool always renders its label", () => {
	const text = renderProgressCard(snapshot({ headline: "Reading the repo" }), renderCfg());
	assert.equal(text, "Working\nReading the repo");
});

test("a multi-label pool selects deterministically by lane", () => {
	const cfg = renderCfg({ labels: ["Alpha", "Beta", "Gamma"] });
	const first = renderProgressCard(snapshot({ laneKey: "default:111" }), cfg);
	const again = renderProgressCard(snapshot({ laneKey: "default:111" }), cfg);
	assert.equal(first, again);
	assert.ok(
		["Alpha", "Beta", "Gamma"].includes(first.split("\n")[0]),
		`the label line must come from the pool, got: ${first}`,
	);
});

test("an empty label pool renders no label line", () => {
	const text = renderProgressCard(
		snapshot({ headline: "Reading the repo" }),
		renderCfg({ labels: [] }),
	);
	assert.equal(text, "Reading the repo");
});

test("a headline frame's text renders under the label", () => {
	const text = renderProgressCard(snapshot({ headline: "Waiting for a response" }), renderCfg());
	assert.equal(text, "Working\nWaiting for a response");
});

test("tool lines render only when toolProgress is on", () => {
	const snap = snapshot({ tools: [{ text: "Search", args: "q=x" }] });
	assert.equal(renderProgressCard(snap, renderCfg()), "Working");
	assert.equal(
		renderProgressCard(snap, renderCfg({ toolProgress: true })),
		"Working\nSearch · q=x",
	);
});

test("a tool line renders its detail suffix after the label", () => {
	const text = renderProgressCard(
		snapshot({ tools: [{ text: "Search" }, { text: "Read", args: "main.ts" }] }),
		renderCfg({ toolProgress: true }),
	);
	assert.equal(text, "Working\nSearch\nRead · main.ts");
});

test("a plan frame renders its checklist and the done summary last", () => {
	const text = renderProgressCard(
		snapshot({ plan: ["[x] Inspect the logs", "[ ] Write the fix"] }),
		renderCfg(),
	);
	assert.equal(text, "Working\n[x] Inspect the logs\n[ ] Write the fix\n1 of 2 done");
});

test("a fully done plan reports every step done", () => {
	const text = renderProgressCard(snapshot({ plan: ["[x] One", "[x] Two"] }), renderCfg());
	assert.equal(text, "Working\n[x] One\n[x] Two\n2 of 2 done");
});

test("maxLines trims the oldest tool lines and keeps the latest", () => {
	const tools = Array.from({ length: 12 }, (_, i) => ({ text: `T${i + 1}` }));
	const text = renderProgressCard(snapshot({ tools }), renderCfg({ toolProgress: true }));
	const lines = text.split("\n");
	assert.equal(lines.length, 8);
	assert.equal(lines[0], "Working");
	assert.ok(lines.includes("T12"), "the latest tool line must survive");
	assert.ok(!lines.includes("T1"), "the oldest tool line must be trimmed");
});

test("the checklist and its summary claim from the same line budget", () => {
	const tools = [{ text: "T1" }, { text: "T2" }, { text: "T3" }, { text: "T4" }, { text: "T5" }];
	const text = renderProgressCard(
		snapshot({
			tools,
			plan: ["[ ] One", "[ ] Two", "[ ] Three", "[ ] Four", "[ ] Five", "[ ] Six"],
		}),
		renderCfg({ toolProgress: true }),
	);
	const lines = text.split("\n");
	assert.equal(lines.length, 8);
	assert.ok(lines.includes("0 of 6 done"));
	assert.ok(!lines.includes("T1"), "tool lines yield their budget to the checklist");
});

test("a plan longer than the budget is capped and still reports its summary", () => {
	const text = renderProgressCard(
		snapshot({ plan: ["[ ] One", "[ ] Two", "[ ] Three", "[ ] Four", "[ ] Five", "[ ] Six"] }),
		renderCfg({ maxLines: 4 }),
	);
	const lines = text.split("\n");
	assert.equal(lines.length, 4);
	assert.equal(lines[0], "Working");
	assert.ok(lines.includes("[ ] One"));
	assert.ok(!lines.includes("[ ] Four"));
	assert.equal(lines[3], "0 of 6 done");
});

test("maxLineChars middle-ellipsizes a long line, keeping head and tail", () => {
	const long = "A".repeat(60) + "B".repeat(80) + "C".repeat(80);
	const text = renderProgressCard(
		snapshot({ tools: [{ text: long }] }),
		renderCfg({ toolProgress: true }),
	);
	const lines = text.split("\n");
	assert.equal(lines.length, 2);
	const line = lines[1];
	assert.equal(line.length, 120);
	assert.ok(line.includes("…"));
	assert.ok(line.startsWith("A".repeat(54)), `expected the kept head, got: ${line.slice(0, 60)}`);
	assert.ok(line.endsWith("C".repeat(65)), `expected the kept tail, got: ${line.slice(-66)}`);
	assert.ok(!line.includes("B"), "the middle must be elided");
});

test("the first progress event schedules card creation at the gate delay", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	progress.onProgress({ type: "progress", kind: "start" }, source());
	assert.equal(calls.length, 0);
	clock.advance(1499);
	assert.equal(calls.length, 0);
	clock.advance(1);
	await flush();
	assert.equal(calls.length, 1);
	assert.equal(calls[0].op, "sendCard");
	assert.equal(calls[0].text, "Working");
});

test("a tool event creates the card immediately", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	progress.onProgress({ type: "progress", kind: "tool", text: "Search", args: "q=x" }, source());
	await flush();
	assert.equal(calls.length, 1);
	assert.equal(calls[0].op, "sendCard");
});

test("a wait event creates the card immediately", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	progress.onProgress({ type: "progress", kind: "wait", text: "Waiting for a response" }, source());
	await flush();
	assert.equal(calls.length, 1);
	assert.equal(calls[0].op, "sendCard");
});

test("a turn that settles before the gate elapses produces no card and no api calls", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	progress.onProgress({ type: "progress", kind: "start" }, source());
	progress.onTurnSettle(source());
	clock.advance(5000);
	await flush();
	assert.equal(calls.length, 0);
});

test("card creation is silent and the controller holds the sent ref", async () => {
	const clock = makeClock();
	const { bot, calls } = makeBot({
		message_id: 4242,
		date: 0,
		chat: { id: Number(DM_CHAT), type: "private" },
	});
	const delivery = startTelegramDelivery({
		config: { botToken: TOKEN, dmAllowlist: [DM_CHAT], groups: {}, topics: {} },
		api: bot,
	});
	const progress = controller(delivery, clock, { config: streaming({ toolProgress: true }) });
	progress.onProgress({ type: "progress", kind: "tool", text: "Search" }, source());
	await flush();
	assert.equal(calls.length, 1);
	assert.equal(calls[0].method, "sendMessage");
	assert.equal(calls[0].payload.disable_notification, true);
	// The held ref: a throttled edit later targets the sent message's coordinates.
	progress.onProgress({ type: "progress", kind: "tool", text: "Read" }, source());
	clock.advance(1000);
	await flush();
	assert.equal(calls.length, 2);
	assert.equal(calls[1].method, "editMessageText");
	assert.deepEqual(calls[1].payload, {
		chat_id: DM_CHAT,
		message_id: 4242,
		text: "Working\nSearch\nRead",
	});
});

test("two rapid events coalesce into one throttled edit with the latest content", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock, { config: streaming({ toolProgress: true }) });
	progress.onProgress({ type: "progress", kind: "tool", text: "Search" }, source());
	await flush();
	clock.advance(100);
	progress.onProgress({ type: "progress", kind: "tool", text: "Read file" }, source());
	clock.advance(100);
	progress.onProgress({ type: "progress", kind: "tool", text: "Edit file" }, source());
	clock.advance(800);
	await flush();
	const edits = calls.filter((call) => call.op === "editCard");
	assert.equal(edits.length, 1);
	assert.equal(edits[0].text, "Working\nSearch\nRead file\nEdit file");
});

test("the edit throttle is longer in groups than in DMs", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock, { config: streaming({ toolProgress: true }) });
	const group = source({ chatId: "-100999", chatKind: "group", senderId: "222" });
	progress.onProgress({ type: "progress", kind: "tool", text: "Search" }, group);
	await flush();
	clock.advance(100);
	progress.onProgress({ type: "progress", kind: "tool", text: "Read file" }, group);
	clock.advance(3899);
	await flush();
	assert.equal(calls.filter((call) => call.op === "editCard").length, 0);
	clock.advance(1);
	await flush();
	const edits = calls.filter((call) => call.op === "editCard");
	assert.equal(edits.length, 1);
	assert.equal(edits[0].text, "Working\nSearch\nRead file");
});

test("a not-modified edit response counts as success and never stops edits", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle({ editMode: "unchanged" });
	const progress = controller(handle, clock, { config: streaming({ toolProgress: true }) });
	progress.onProgress({ type: "progress", kind: "tool", text: "T1" }, source());
	await flush();
	for (let i = 2; i <= 5; i += 1) {
		clock.advance(1000);
		progress.onProgress({ type: "progress", kind: "tool", text: `T${i}` }, source());
		await flush();
	}
	assert.equal(calls.filter((call) => call.op === "editCard").length, 4);
	// The next event still edits: "unchanged" never counts toward failure stop.
	clock.advance(1000);
	progress.onProgress({ type: "progress", kind: "tool", text: "T6" }, source());
	await flush();
	assert.equal(calls.filter((call) => call.op === "editCard").length, 5);
});

test("three consecutive edit failures stop edits, but settle still deletes the card", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle({ editMode: "fail" });
	const progress = controller(handle, clock, { config: streaming({ toolProgress: true }) });
	progress.onProgress({ type: "progress", kind: "tool", text: "T1" }, source());
	await flush();
	for (let i = 2; i <= 4; i += 1) {
		clock.advance(1000);
		progress.onProgress({ type: "progress", kind: "tool", text: `T${i}` }, source());
		await flush();
	}
	assert.equal(calls.filter((call) => call.op === "editCard").length, 3);
	// A stopped card schedules no further edits.
	clock.advance(1000);
	progress.onProgress({ type: "progress", kind: "tool", text: "T5" }, source());
	await flush();
	assert.equal(calls.filter((call) => call.op === "editCard").length, 3);
	// The settle path still deletes it.
	progress.onTurnSettle(source());
	clock.advance(4000);
	await flush();
	const deletes = calls.filter((call) => call.op === "deleteMessage");
	assert.equal(deletes.length, 1);
});

test("settle freezes, the final send lands, then the card deletes after the dwell", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock, { config: streaming({ toolProgress: true }) });
	progress.onProgress({ type: "progress", kind: "tool", text: "Search" }, source());
	await flush();
	clock.advance(100);
	progress.onProgress({ type: "progress", kind: "tool", text: "Read file" }, source());
	clock.advance(900);
	await flush();
	// Settle precedes the final send; the deletion scheduling rides the settle
	// and its dwell keeps the delete after the final send in the call log.
	progress.onTurnSettle(source());
	await flush();
	assert.deepEqual(
		calls.map((call) => call.op),
		["sendCard", "editCard"],
		"nothing deletes before the dwell elapses",
	);
	clock.advance(2999);
	await flush();
	assert.deepEqual(
		calls.map((call) => call.op),
		["sendCard", "editCard"],
	);
	clock.advance(1);
	await flush();
	assert.deepEqual(
		calls.map((call) => call.op),
		["sendCard", "editCard", "deleteMessage"],
	);
});

test("a finalize frame freezes edits but leaves deletion to the settle", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock, { config: streaming({ toolProgress: true }) });
	progress.onProgress({ type: "progress", kind: "tool", text: "Search" }, source());
	await flush();
	progress.onProgress({ type: "progress", kind: "finalize" }, source());
	clock.advance(5000);
	progress.onProgress({ type: "progress", kind: "tool", text: "Late tool" }, source());
	clock.advance(5000);
	await flush();
	const edits = calls.filter((call) => call.op === "editCard");
	assert.equal(edits.length, 0, "a frozen card never edits");
	assert.equal(
		calls.filter((call) => call.op === "deleteMessage").length,
		0,
		"finalize never deletes",
	);
	// The settle owns deletion.
	progress.onTurnSettle(source());
	clock.advance(4000);
	await flush();
	assert.equal(calls.filter((call) => call.op === "deleteMessage").length, 1);
});

test("a finalize frame before the gate elapses yields no card at all", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	progress.onProgress({ type: "progress", kind: "start" }, source());
	progress.onProgress({ type: "progress", kind: "finalize" }, source());
	clock.advance(5000);
	await flush();
	assert.equal(calls.length, 0);
});

test("mode off is fully inert: one named line total, zero api calls", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock, { config: streaming({ mode: "off" }) });
	const output = await captureOutput(async () => {
		for (const kind of ["start", "tool", "plan", "headline", "wait", "finalize"]) {
			progress.onProgress({ type: "progress", kind, text: "x" }, source());
		}
		progress.onProgress({ type: "progress", kind: "tool", text: "x" }, undefined);
		progress.onTurnSettle(source());
		clock.advance(10000);
		await flush();
	});
	assert.equal(calls.length, 0);
	const disabled = output.split("\n").filter((line) => line.includes("progress card disabled"));
	assert.equal(disabled.length, 1, `exactly one disabled line expected, got: ${output}`);
	assert.match(disabled[0], /torus gateway: progress card disabled \(streaming mode off\)/);
});

test("a frame with no active turn is ignored with one named line and no state", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	const output = await captureOutput(async () => {
		progress.onProgress({ type: "progress", kind: "tool", text: "Search" }, undefined);
		clock.advance(5000);
		await flush();
	});
	assert.equal(calls.length, 0);
	assert.match(output, /torus gateway: progress frame with no active turn ignored/);
	// No state was created: a later sourced frame still gates from scratch.
	progress.onProgress({ type: "progress", kind: "start" }, source());
	assert.equal(calls.length, 0);
	clock.advance(1500);
	await flush();
	assert.equal(calls.length, 1);
});

test("two conversations hold two independent cards", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock, { config: streaming({ toolProgress: true }) });
	const other = source({ chatId: "222", senderId: "222" });
	progress.onProgress({ type: "progress", kind: "tool", text: "A1" }, source());
	progress.onProgress({ type: "progress", kind: "tool", text: "B1" }, other);
	await flush();
	assert.equal(calls.filter((call) => call.op === "sendCard").length, 2);
	// Each conversation throttles its own edits.
	clock.advance(100);
	progress.onProgress({ type: "progress", kind: "tool", text: "A2" }, source());
	progress.onProgress({ type: "progress", kind: "tool", text: "B2" }, other);
	clock.advance(900);
	await flush();
	const edits = calls.filter((call) => call.op === "editCard");
	assert.equal(edits.length, 2);
	assert.equal(edits[0].ref.chatId, DM_CHAT);
	assert.equal(edits[1].ref.chatId, "222");
	// Settling one conversation deletes only its card.
	progress.onTurnSettle(source());
	clock.advance(4000);
	await flush();
	const deletes = calls.filter((call) => call.op === "deleteMessage");
	assert.equal(deletes.length, 1);
	assert.equal(deletes[0].ref.chatId, DM_CHAT);
	assert.equal(deletes[0].ref.messageId, 501);
});

test("a delete failure retries once and then gives up", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle({ deleteOk: false });
	const progress = controller(handle, clock);
	progress.onProgress({ type: "progress", kind: "tool", text: "T1" }, source());
	await flush();
	progress.onTurnSettle(source());
	clock.advance(4000);
	await flush();
	assert.equal(calls.filter((call) => call.op === "deleteMessage").length, 1);
	clock.advance(4000);
	await flush();
	assert.equal(calls.filter((call) => call.op === "deleteMessage").length, 2);
	clock.advance(10000);
	await flush();
	assert.equal(calls.filter((call) => call.op === "deleteMessage").length, 2);
});

test("a card still pending deletion resumes for the next turn of its conversation", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock, { config: streaming({ toolProgress: true }) });
	progress.onProgress({ type: "progress", kind: "tool", text: "T1" }, source());
	await flush();
	progress.onTurnSettle(source());
	clock.advance(100);
	assert.equal(calls.filter((call) => call.op === "deleteMessage").length, 0);
	// The next turn's first frame cancels the pending delete and resumes the card.
	progress.onProgress({ type: "progress", kind: "tool", text: "T2" }, source());
	await flush();
	clock.advance(10000);
	await flush();
	assert.equal(calls.filter((call) => call.op === "deleteMessage").length, 0);
	const edits = calls.filter((call) => call.op === "editCard");
	assert.equal(edits.length, 1, "the resumed card edits again for the new turn");
	clock.advance(1000);
	await flush();
	assert.equal(edits.length, 1);
	// And the resumed card deletes when the new turn settles.
	progress.onTurnSettle(source());
	clock.advance(4000);
	await flush();
	assert.equal(calls.filter((call) => call.op === "deleteMessage").length, 1);
});

test("typing start sends one beat immediately and keeps alive every 4 seconds", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	progress.onTyping("start", source());
	await flush();
	const beats = calls.filter((call) => call.op === "sendTyping");
	assert.equal(beats.length, 1, "the first beat fires immediately");
	assert.deepEqual(beats[0].target, { chatId: DM_CHAT });
	clock.advance(3999);
	assert.equal(calls.filter((call) => call.op === "sendTyping").length, 1);
	clock.advance(1);
	await flush();
	assert.equal(calls.filter((call) => call.op === "sendTyping").length, 2);
	clock.advance(4000);
	await flush();
	assert.equal(calls.filter((call) => call.op === "sendTyping").length, 3);
});

test("typing stop ends the keepalive loop, and the next turn starts a fresh one", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	progress.onTyping("start", source());
	await flush();
	progress.onTyping("stop", source());
	await flush();
	const stopped = calls.length;
	clock.advance(10000);
	await flush();
	assert.equal(calls.length, stopped, "no beats fire after the stop");
	// Re-start on the next turn: a fresh immediate beat, then the 4s cadence.
	progress.onTyping("start", source());
	await flush();
	assert.equal(calls.length, stopped + 1);
	clock.advance(4000);
	await flush();
	assert.equal(calls.length, stopped + 2);
});

test("the turn settle ends the keepalive loop without a typing stop frame", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	progress.onTyping("start", source());
	await flush();
	progress.onTurnSettle(source());
	await flush();
	const stopped = calls.length;
	clock.advance(10000);
	await flush();
	assert.equal(calls.length, stopped, "settle stops the loop even with no card in flight");
});

test("two conversations keep independent typing loops", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	const other = source({ chatId: "222", senderId: "222" });
	progress.onTyping("start", source());
	progress.onTyping("start", other);
	await flush();
	assert.equal(calls.length, 2);
	progress.onTyping("stop", other);
	await flush();
	clock.advance(4000);
	await flush();
	assert.equal(calls.length, 3, "only the stopped conversation's loop ends");
	assert.deepEqual(calls[2].target, { chatId: DM_CHAT }, "the survivor beats into its own chat");
});

test("mode off ignores typing entirely: zero beats and the one disabled line", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock, { config: streaming({ mode: "off" }) });
	const output = await captureOutput(async () => {
		progress.onTyping("start", source());
		clock.advance(10000);
		await flush();
	});
	assert.equal(calls.length, 0);
	const disabled = output.split("\n").filter((line) => line.includes("progress card disabled"));
	assert.equal(disabled.length, 1);
});

test("a typing frame with no active turn is ignored with one named line", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle();
	const progress = controller(handle, clock);
	const output = await captureOutput(async () => {
		progress.onTyping("start", undefined);
		progress.onTyping("stop", undefined);
		clock.advance(10000);
		await flush();
	});
	assert.equal(calls.length, 0);
	assert.match(output, /typing frame with no active turn ignored/);
});

test("the first typing failure logs once, later failures stay muted until the loop restarts", async () => {
	const clock = makeClock();
	const { handle, calls } = makeHandle({ typingFail: true });
	const progress = controller(handle, clock);
	const output = await captureOutput(async () => {
		progress.onTyping("start", source());
		await flush();
		assert.equal(calls.length, 1);
		clock.advance(4000);
		await flush();
		assert.equal(calls.length, 2);
		clock.advance(4000);
		await flush();
		assert.equal(calls.length, 3);
		progress.onTyping("stop", source());
		progress.onTyping("start", source());
		await flush();
		assert.equal(calls.length, 4);
	});
	const failures = output.split("\n").filter((line) => line.includes("typing keepalive failed"));
	assert.equal(failures.length, 2, `one failure line per loop expected, got: ${output}`);
	assert.match(failures[0], /torus gateway: typing keepalive failed: send failed/);
});

test("QA happy: tool events edit the card in order and it deletes after the final message", async () => {
	const clock = makeClock();
	const { bot, calls } = makeBot({
		message_id: 4242,
		date: 0,
		chat: { id: Number(DM_CHAT), type: "private" },
	});
	const delivery = startTelegramDelivery({
		config: { botToken: TOKEN, dmAllowlist: [DM_CHAT], groups: {}, topics: {} },
		api: bot,
	});
	const progress = controller(delivery, clock, { config: streaming({ toolProgress: true }) });
	progress.onProgress({ type: "progress", kind: "tool", text: "Search", args: "q=x" }, source());
	await flush();
	clock.advance(100);
	progress.onProgress({ type: "progress", kind: "tool", text: "Read file" }, source());
	clock.advance(900);
	await flush();
	// The settle hook runs before the reply forwarding, exactly as the bridge
	// client orders them; the reply path then delivers the final answer.
	progress.onTurnSettle(source());
	delivery.deliverReply("All done.", { chatId: DM_CHAT });
	await flush();
	// The delete waits out the dwell after creation before it fires.
	clock.advance(2999);
	await flush();
	clock.advance(1);
	await flush();
	const methods = calls.map((call) => call.method);
	assert.deepEqual(methods, ["sendMessage", "editMessageText", "sendMessage", "deleteMessage"]);
	assert.equal(calls[0].payload.disable_notification, true, "the card send is silent");
	assert.equal(
		calls[2].payload.disable_notification,
		undefined,
		"the final send keeps its semantics",
	);
	assert.ok(calls[3].payload.chat_id === DM_CHAT && calls[3].payload.message_id === 4242);
});

test("QA failure: every edit rejected three times abandons the card, the final message still delivers", async () => {
	const clock = makeClock();
	const { bot, calls } = makeBot(undefined, (method) => {
		if (method === "editMessageText") {
			throw new Error("Bad Request: message is too long");
		}
		return {
			ok: true,
			result: { message_id: 4242, date: 0, chat: { id: Number(DM_CHAT), type: "private" } },
		};
	});
	const delivery = startTelegramDelivery({
		config: { botToken: TOKEN, dmAllowlist: [DM_CHAT], groups: {}, topics: {} },
		api: bot,
	});
	const progress = controller(delivery, clock, { config: streaming({ toolProgress: true }) });
	progress.onProgress({ type: "progress", kind: "tool", text: "T1" }, source());
	await flush();
	for (let i = 2; i <= 4; i += 1) {
		clock.advance(1000);
		progress.onProgress({ type: "progress", kind: "tool", text: `T${i}` }, source());
		await flush();
	}
	assert.equal(calls.filter((call) => call.method === "editMessageText").length, 3);
	clock.advance(1000);
	progress.onProgress({ type: "progress", kind: "tool", text: "T5" }, source());
	await flush();
	assert.equal(calls.filter((call) => call.method === "editMessageText").length, 3);
	// The reply path is untouched: the final answer still delivers.
	progress.onTurnSettle(source());
	delivery.deliverReply("Final answer.", { chatId: DM_CHAT });
	clock.advance(4000);
	await flush();
	const methods = calls.map((call) => call.method);
	assert.deepEqual(methods, [
		"sendMessage",
		"editMessageText",
		"editMessageText",
		"editMessageText",
		"sendMessage",
		"deleteMessage",
	]);
});

test("the bridge client forwards progress frames and settles the turn in order", async () => {
	const dir = newTempDir("progress-socket");
	const socketPath = join(dir, "bridge.sock");
	const events = [];
	const turnSource = source();
	const spy = {
		onProgress(frame, active) {
			events.push(["progress", frame, active]);
		},
		onTurnSettle(active) {
			events.push(["settle", active]);
		},
	};

	const server = net.createServer((socket) => {
		socket.setEncoding("utf8");
		let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk;
			if (!buffer.includes("\n")) return;
			buffer = "";
			socket.write(`${JSON.stringify({ type: "progress", kind: "tool", text: "Search" })}\n`);
			socket.write(`${JSON.stringify({ type: "reply", text: "done" })}\n`);
		});
	});
	await new Promise((resolve) => {
		server.once("listening", resolve);
		server.listen(socketPath);
	});

	const client = connectBridgeReplies(
		socketPath,
		(text) => events.push(["reply", text]),
		{},
		undefined,
		spy,
	);
	try {
		client.sendInject("run", turnSource);
		await waitFor("the settle to reach the controller", () =>
			events.some((event) => event[0] === "settle"),
		);
		const kinds = events.map((event) => event[0]);
		assert.ok(kinds.includes("progress"), `progress frame must forward, got: ${kinds}`);
		const progressAt = kinds.indexOf("progress");
		const settleAt = kinds.indexOf("settle");
		const replyAt = kinds.indexOf("reply");
		assert.ok(
			progressAt < settleAt && settleAt < replyAt,
			`settle must precede the reply forward, got: ${kinds}`,
		);
		assert.deepEqual(events[progressAt][1], { type: "progress", kind: "tool", text: "Search" });
		assert.deepEqual(events[progressAt][2], turnSource, "the frame rides the active turn's source");
		assert.deepEqual(events[settleAt][1], turnSource);
	} finally {
		client.close();
		server.close();
	}
});
