import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// The wake gate: wake markers (team-wake batches, monitor fires) are HELD while
// the agent is mid-run and flushed as ONE combined marker when it settles, so a
// backlog of N pending notifications costs one model turn instead of N. A
// single-entry flush keeps its original customType (renderers and the model see
// the same marker as an ungated emit); only multi-entry flushes wrap in
// torus.wake-batch. Root cause this pins: pi's followUpMode default
// ("one-at-a-time") drains queued follow-ups one run each, so markers handed to
// pi while busy trickle out one wasted turn apiece — and cannot be un-queued by
// team_delete, which made a deleted team wake the session for a minute straight.
// The idle-flush pins below assume instant delivery: the debounce window is
// off here (unit-tested in the debounce tests further down).
process.env.TORUS_WAKE_COALESCE_MS = "0";
process.env.TORUS_NOTIFY = "0";

const HOME = mkdtempSync(path.join(tmpdir(), "torus-wake-gate-test-"));
process.env.TORUS_HOME = HOME;
process.env.HOME = HOME;

const registry = await import("../extensions/registry.ts");
const gate = await import("../extensions/wake-gate.ts");

const sent = [];
registry.setCustomSender((message, options) => sent.push({ message, options }));

after(() => {
	registry.setCustomSender(() => {});
	gate._resetWakeGateForTesting();
	rmSync(HOME, { recursive: true, force: true });
});

const teamEntry = (team, members) => ({
	customType: "team-wake",
	text: `[torus team] ${team}: ${members.length} members finished`,
	details: { team, members },
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const monitorEntry = (name) => ({
	customType: "monitor-fired",
	text: `monitor "${name}" failed (exit 1): boom`,
	details: { name, reason: "fail", exit: 1, tail: "boom" },
});

test("idle session: a queued entry flushes immediately, keeping its customType", () => {
	gate._resetWakeGateForTesting();
	sent.length = 0;
	gate._setWakeGateActiveForTesting(false);

	gate.queueWakeEntry(teamEntry("alpha", [{ member: "one" }]));

	assert.equal(sent.length, 1, "idle queue flushes at once");
	assert.equal(sent[0].message.customType, "torus.team-wake", "single entry keeps its type");
	assert.equal(sent[0].options?.triggerTurn, true);
	assert.equal(sent[0].options?.deliverAs, "followUp");
});

test("busy session: entries are held; settle flushes ALL as one torus.wake-batch", () => {
	gate._resetWakeGateForTesting();
	sent.length = 0;
	gate._setWakeGateActiveForTesting(true);

	gate.queueWakeEntry(teamEntry("alpha", [{ member: "one" }]));
	gate.queueWakeEntry(teamEntry("beta", [{ member: "two" }]));
	gate.queueWakeEntry(monitorEntry("ci-probe"));
	assert.equal(sent.length, 0, "nothing may be handed to pi while the agent runs");

	gate.wakeGateAgentSettled();

	assert.equal(sent.length, 1, "settle flushes the whole backlog as ONE marker");
	const { message, options } = sent[0];
	assert.equal(message.customType, "torus.wake-batch");
	assert.equal(options?.triggerTurn, true);
	assert.equal(options?.deliverAs, "followUp");
	const entries = message.details?.entries;
	assert.ok(Array.isArray(entries), "batch carries an entries array");
	assert.equal(entries.length, 3);
	assert.deepEqual(
		entries.map((e) => e.customType),
		["team-wake", "team-wake", "monitor-fired"],
	);
	assert.equal(entries[1].details.team, "beta");
	assert.deepEqual(
		entries.map((e) => e.text),
		message.content[0].text.split("\n"),
		"per-entry text matches the joined batch text",
	);
	assert.match(entries[2].text, /monitor "ci-probe"/, "the entry text is the wake line");
	const text = message.content[0].text;
	assert.match(text, /\[torus team\] alpha/);
	assert.match(text, /\[torus team\] beta/);
	assert.match(text, /ci-probe/);
});

test("agent_start re-arms the hold; entries queued after settle start a new batch", () => {
	gate._resetWakeGateForTesting();
	sent.length = 0;
	gate._setWakeGateActiveForTesting(false);

	gate.wakeGateAgentStart();
	gate.queueWakeEntry(monitorEntry("late"));
	assert.equal(sent.length, 0, "held again once a new run started");

	gate.wakeGateAgentSettled();
	assert.equal(sent.length, 1);
	assert.equal(
		sent[0].message.customType,
		"torus.monitor-fired",
		"single-entry batch keeps its type",
	);
});

test("dropWakeEntries removes matching held entries; the rest still flush", () => {
	gate._resetWakeGateForTesting();
	sent.length = 0;
	gate._setWakeGateActiveForTesting(true);

	gate.queueWakeEntry(teamEntry("alpha", [{ member: "one" }]));
	gate.queueWakeEntry(teamEntry("doomed", [{ member: "ghost" }]));
	gate.queueWakeEntry(monitorEntry("ci-probe"));

	const dropped = gate.dropWakeEntries(
		(e) => e.customType === "team-wake" && e.details?.team === "doomed",
	);
	assert.equal(dropped, 1, "exactly the doomed team's entry is dropped");

	gate.wakeGateAgentSettled();
	assert.equal(sent.length, 1);
	const entries = sent[0].message.details?.entries;
	assert.equal(entries.length, 2, "survivors flush together");
	assert.ok(!entries.some((e) => e.details?.team === "doomed"));
});

test("idle debounce: entries queued inside the window batch into one flush at expiry", async () => {
	gate._resetWakeGateForTesting();
	sent.length = 0;
	gate._setWakeGateActiveForTesting(false);
	process.env.TORUS_WAKE_COALESCE_MS = "50";
	try {
		gate.queueWakeEntry(teamEntry("alpha", [{ member: "one" }]));
		gate.queueWakeEntry(monitorEntry("ci-probe"));
		assert.equal(sent.length, 0, "idle entries hold for the coalesce window");

		await sleep(120);
		assert.equal(sent.length, 1, "window expiry flushes the batch exactly once");
		assert.equal(sent[0].message.customType, "torus.wake-batch");
		assert.equal(sent[0].message.details.entries.length, 2, "both entries ride one batch");
	} finally {
		process.env.TORUS_WAKE_COALESCE_MS = "0";
	}
});

test("idle debounce: a zero window flushes instantly", () => {
	gate._resetWakeGateForTesting();
	sent.length = 0;
	gate._setWakeGateActiveForTesting(false);
	process.env.TORUS_WAKE_COALESCE_MS = "0";

	gate.queueWakeEntry(teamEntry("alpha", [{ member: "one" }]));
	assert.equal(sent.length, 1, "0 disables the debounce window");
});

test("deliverWake stamps severity and toast onto the entry it queues", () => {
	gate._resetWakeGateForTesting();
	sent.length = 0;
	gate._setWakeGateActiveForTesting(true);

	gate.deliverWake({
		customType: "monitor-fired",
		origin: { label: "ci" },
		severity: "warning",
		summary: '[torus monitor] "ci" output changed',
		detail: { name: "ci" },
	});
	gate.deliverWake({
		customType: "delegation-result",
		origin: { label: "scout" },
		toast: false,
		summary: '[torus delegation] "scout" finished',
		detail: { agent: "scout" },
	});
	gate.wakeGateAgentSettled();

	assert.equal(sent.length, 1, "both events ride one wake-batch");
	const entries = sent[0].message.details?.entries;
	assert.equal(entries[0].customType, "monitor-fired");
	assert.equal(entries[0].severity, "warning");
	assert.equal(entries[0].toast, undefined, "a toastless severity fires by default");
	assert.equal(entries[1].customType, "delegation-result");
	assert.equal(entries[1].toast, false, "the opt-out rides the entry");
	assert.equal(entries[1].severity, undefined);
});

test("a flush that finds no sender drops the backlog instead of replaying it later", () => {
	gate._resetWakeGateForTesting();
	registry.setCustomSender(null);
	sent.length = 0;
	gate._setWakeGateActiveForTesting(true);
	gate.queueWakeEntry(teamEntry("gamma", [{ member: "three" }]));
	gate.wakeGateAgentSettled();

	registry.setCustomSender((message, options) => sent.push({ message, options }));
	gate._setWakeGateActiveForTesting(true);
	gate.wakeGateAgentSettled();
	assert.equal(sent.length, 0, "an undeliverable backlog must not resurrect on the next settle");
});
