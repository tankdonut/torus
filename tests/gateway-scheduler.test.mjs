import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { startScheduler } = await import("../extensions/gateway/scheduler.ts");
const { startGateway } = await import("../extensions/gateway/index.ts");

const BOOT_SPEC = join(import.meta.dirname, "fixtures", "gateway", "automations-boot.json");
const BASE_MS = 1_735_000_000_000;
const EVERY_MS = 15 * 60_000;

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-scheduler-"));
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

function fakeClock(startMs = BASE_MS) {
	let nowMs = startMs;
	return {
		now: () => nowMs,
		advance: (ms) => {
			nowMs += ms;
		},
	};
}

function recordingSink() {
	const announcements = [];
	const alerts = [];
	return {
		announcements,
		alerts,
		announce(text, target) {
			announcements.push({ text, target });
		},
		alert(cause, text, target) {
			alerts.push({ cause, text, target });
		},
	};
}

/** Fire recorder: per-job failure text ({ok:false}), rejection, and a gate that holds a run open. */
function recordingFire() {
	const calls = [];
	const failures = new Map();
	const throws = new Map();
	const gates = new Map();
	const fire = async (request) => {
		calls.push({ ...request });
		const gate = gates.get(request.job.name);
		if (gate !== undefined) await gate.promise;
		const thrown = throws.get(request.job.name);
		if (thrown !== undefined) throw thrown;
		const failure = failures.get(request.job.name);
		if (failure !== undefined) return { ok: false, error: failure };
		return { ok: true, text: `ran ${request.job.name}` };
	};
	fire.calls = calls;
	fire.failures = failures;
	fire.throws = throws;
	fire.gates = gates;
	return fire;
}

function makeJob(overrides = {}) {
	return {
		name: "job",
		schedule: { kind: "every", everyMs: EVERY_MS },
		deliver: "announce",
		tools: [],
		body: "run the thing",
		...overrides,
	};
}

function writeState(path, lastFired) {
	writeFileSync(path, `${JSON.stringify({ lastFired }, null, "\t")}\n`);
}

test("forceFire runs the job now through fire with its per-job model and tools", async () => {
	const dir = newTempDir("args");
	const fire = recordingFire();
	const clock = fakeClock();
	const job = makeJob({
		name: "digest",
		model: "litellm/glm-5.3-flash",
		tools: ["read", "web_search"],
	});
	const handle = startScheduler({
		jobs: [job],
		sink: recordingSink(),
		fire,
		now: clock.now,
		statePath: join(dir, "state.json"),
	});
	try {
		await handle.forceFire("digest");
		assert.equal(fire.calls.length, 1);
		const call = fire.calls[0];
		assert.equal(call.job, job);
		assert.equal(call.task, "run the thing");
		assert.equal(call.model, "litellm/glm-5.3-flash");
		assert.deepEqual(call.tools, ["read", "web_search"]);
	} finally {
		await handle.close();
		rmSync(dir, { force: true, recursive: true });
	}
});

test("an unknown job name throws naming it", () => {
	const dir = newTempDir("unknown");
	const handle = startScheduler({
		jobs: [makeJob({ name: "real" })],
		sink: recordingSink(),
		fire: recordingFire(),
		now: fakeClock().now,
		statePath: join(dir, "state.json"),
	});
	try {
		assert.throws(() => handle.forceFire("nope"), /unknown automation job "nope"/);
	} finally {
		void handle.close();
		rmSync(dir, { force: true, recursive: true });
	}
});

test("model and tools inherit from the automations defaults when the job omits them", async () => {
	const dir = newTempDir("defaults");
	const fire = recordingFire();
	const clock = fakeClock();
	const jobs = [makeJob({ name: "bare" }), makeJob({ name: "own-model", model: "own/model" })];
	const handle = startScheduler({
		jobs,
		sink: recordingSink(),
		fire,
		now: clock.now,
		statePath: join(dir, "state.json"),
		defaults: { model: "auto/model", tools: ["read", "grep"] },
	});
	try {
		await handle.forceFire("bare");
		await handle.forceFire("own-model");
		assert.equal(fire.calls[0].model, "auto/model");
		assert.deepEqual(fire.calls[0].tools, ["read", "grep"]);
		assert.equal(fire.calls[1].model, "own/model");
		assert.deepEqual(fire.calls[1].tools, ["read", "grep"]);
	} finally {
		await handle.close();
	}

	// No defaults at all: the engine child's own defaults apply (undefined).
	const bareFire = recordingFire();
	const bareHandle = startScheduler({
		jobs: [makeJob({ name: "bare" })],
		sink: recordingSink(),
		fire: bareFire,
		now: clock.now,
		statePath: join(dir, "bare-state.json"),
	});
	try {
		await bareHandle.forceFire("bare");
		assert.equal(bareFire.calls[0].model, undefined);
		assert.equal(bareFire.calls[0].tools, undefined);
	} finally {
		await bareHandle.close();
		rmSync(dir, { force: true, recursive: true });
	}
});

test("persisted lastFired survives a restart and a missed job catches up exactly once", async () => {
	const dir = newTempDir("restart");
	const statePath = join(dir, "scheduler-state.json");
	const clock = fakeClock();
	const job = makeJob({ name: "digest" });

	// First scheduler fires the job once; the record persists at fire start.
	const fireA = recordingFire();
	const handleA = startScheduler({ jobs: [job], fire: fireA, now: clock.now, statePath });
	await handleA.forceFire("digest");
	await handleA.close();
	assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { lastFired: { digest: BASE_MS } });

	clock.advance(60_000);
	const fireB = recordingFire();
	const handleB = startScheduler({ jobs: [job], fire: fireB, now: clock.now, statePath });
	await handleB.close();
	assert.equal(fireB.calls.length, 0);

	clock.advance(3 * EVERY_MS);
	const fireC = recordingFire();
	const handleC = startScheduler({ jobs: [job], fire: fireC, now: clock.now, statePath });
	await handleC.close();
	assert.equal(fireC.calls.length, 1);
	assert.equal(fireC.calls[0].job.name, "digest");
	assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), {
		lastFired: { digest: BASE_MS + 60_000 + 3 * EVERY_MS },
	});
	rmSync(dir, { force: true, recursive: true });
});

test("a job exactly one interval back is not counted missed on start", async () => {
	const dir = newTempDir("boundary");
	const statePath = join(dir, "state.json");
	const clock = fakeClock();
	writeState(statePath, { edge: clock.now() });
	clock.advance(EVERY_MS); // the missed-window edge: lastFired exactly one interval back
	const fire = recordingFire();
	const handle = startScheduler({
		jobs: [makeJob({ name: "edge" })],
		sink: recordingSink(),
		fire,
		now: clock.now,
		statePath,
	});
	// Close in the same synchronous turn: the boundary job anchors its next due
	// on now, arming a delay-0 tick that close() must clear before it can run —
	// a catch-up fire would already be visible by the time close resolves.
	await handle.close();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(fire.calls.length, 0, "exactly one interval back is not a missed window");
	assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { lastFired: { edge: BASE_MS } });
	rmSync(dir, { force: true, recursive: true });
});

test("a cron job that missed its 9am window catches up exactly once, an in-window one does not", async () => {
	const dir = newTempDir("cron-catchup");
	// Mid-morning local start: a 26h window always contains exactly one 9am,
	// whatever timezone the suite runs in.
	const clock = fakeClock(new Date(2026, 2, 10, 10, 0, 0).getTime());
	const job = makeJob({
		name: "brief",
		schedule: { kind: "cron", cron: "0 9 * * *" },
		deliver: "no-deliver",
	});

	const missedState = join(dir, "missed-state.json");
	writeState(missedState, { brief: clock.now() });
	clock.advance(26 * 3_600_000);
	const fireA = recordingFire();
	const handleA = startScheduler({
		jobs: [job],
		fire: fireA,
		now: clock.now,
		statePath: missedState,
	});
	await handleA.close();
	assert.equal(fireA.calls.length, 1);

	const freshState = join(dir, "fresh-state.json");
	writeState(freshState, { brief: clock.now() });
	clock.advance(3_600_000);
	const fireB = recordingFire();
	const handleB = startScheduler({
		jobs: [job],
		fire: fireB,
		now: clock.now,
		statePath: freshState,
	});
	await handleB.close();
	assert.equal(fireB.calls.length, 0);
	rmSync(dir, { force: true, recursive: true });
});

test("a failing job pushes a canned per-cause alert; announce delivery carries the target", async () => {
	const dir = newTempDir("alerts");
	process.env["GATEWAY_SCHEDULER_TEST_TOPIC"] = "thread-42";
	const fire = recordingFire();
	fire.failures.set("limiter", "provider returned 429 rate limit exceeded");
	fire.throws.set("slow", new Error("run timed out after 300s"));
	const jobs = [
		makeJob({ name: "limiter", topicEnv: "GATEWAY_SCHEDULER_TEST_TOPIC" }),
		makeJob({ name: "slow", deliver: "no-deliver" }),
		makeJob({ name: "poster", topicEnv: "GATEWAY_SCHEDULER_TEST_TOPIC" }),
	];
	const sink = recordingSink();
	const clock = fakeClock();
	const handle = startScheduler({
		jobs,
		sink,
		fire,
		now: clock.now,
		statePath: join(dir, "state.json"),
	});
	try {
		await handle.forceFire("limiter");
		await handle.forceFire("slow");
		await handle.forceFire("poster");
		assert.equal(sink.alerts.length, 2);
		assert.equal(sink.alerts[0].cause, "rate_limit");
		assert.match(sink.alerts[0].text, /Automation "limiter"/);
		assert.equal(sink.alerts[0].target, "thread-42");
		assert.equal(sink.alerts[1].cause, "timeout");
		assert.equal(sink.announcements.length, 1);
		assert.equal(sink.announcements[0].text, "ran poster");
		assert.equal(sink.announcements[0].target, "thread-42");
	} finally {
		delete process.env["GATEWAY_SCHEDULER_TEST_TOPIC"];
		await handle.close();
		rmSync(dir, { force: true, recursive: true });
	}
});

test("a no-deliver success pushes nothing to the sink", async () => {
	const dir = newTempDir("quiet");
	const fire = recordingFire();
	const sink = recordingSink();
	const handle = startScheduler({
		jobs: [makeJob({ name: "quiet", deliver: "no-deliver" })],
		sink,
		fire,
		now: fakeClock().now,
		statePath: join(dir, "state.json"),
	});
	try {
		await handle.forceFire("quiet");
		assert.equal(fire.calls.length, 1);
		assert.equal(sink.announcements.length, 0);
		assert.equal(sink.alerts.length, 0);
	} finally {
		await handle.close();
		rmSync(dir, { force: true, recursive: true });
	}
});

test("failure causes map from the provider error text", async () => {
	const dir = newTempDir("causes");
	const cases = [
		["too many requests (429)", "rate_limit"],
		["billing quota exhausted", "billing"],
		["upstream sent 502 bad gateway", "server_error"],
		["context deadline exceeded", "timeout"],
		["something completely unexplained", "unknown"],
	];
	const fire = recordingFire();
	const jobs = [];
	for (const [index, [error]] of cases.entries()) {
		fire.failures.set(`job-${index}`, error);
		jobs.push(makeJob({ name: `job-${index}`, deliver: "no-deliver" }));
	}
	const sink = recordingSink();
	const clock = fakeClock();
	const handle = startScheduler({
		jobs,
		sink,
		fire,
		now: clock.now,
		statePath: join(dir, "state.json"),
	});
	try {
		for (const [index, [, cause]] of cases.entries()) {
			await handle.forceFire(`job-${index}`);
			assert.equal(sink.alerts[index]?.cause, cause, `case ${index}: ${cases[index][0]}`);
		}
		assert.equal(sink.alerts.length, cases.length);
	} finally {
		await handle.close();
		rmSync(dir, { force: true, recursive: true });
	}
});

test("a scheduled tick skips while the same job's fire is still in flight", async () => {
	const dir = newTempDir("skip");
	const clock = fakeClock();
	const statePath = join(dir, "state.json");
	// Seed a fire five intervals back so the job starts missed and catch-up
	// fires immediately, held open by a gate.
	writeState(statePath, { loop: clock.now() - 5 * EVERY_MS });
	const fire = recordingFire();
	let releaseFire;
	fire.gates.set("loop", {
		promise: new Promise((resolve) => {
			releaseFire = resolve;
		}),
	});
	const handle = startScheduler({
		jobs: [makeJob({ name: "loop", schedule: { kind: "every", everyMs: 1 } })],
		sink: recordingSink(),
		fire,
		now: clock.now,
		statePath,
		closeGraceMs: 10,
	});
	try {
		assert.equal(fire.calls.length, 1);
		// Let real scheduled ticks run for a moment: every one must skip.
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(fire.calls.length, 1);
	} finally {
		await handle.close();
		releaseFire();
	}
	assert.equal(fire.calls.length, 1);
	assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { lastFired: { loop: BASE_MS } });
	rmSync(dir, { force: true, recursive: true });
});

test("close() flushes state and stops the scheduled loop", async () => {
	const dir = newTempDir("close");
	const statePath = join(dir, "state.json");
	const clock = fakeClock();
	const fire = recordingFire();
	const handle = startScheduler({
		jobs: [makeJob({ name: "tick", schedule: { kind: "every", everyMs: 1 } })],
		sink: recordingSink(),
		fire,
		now: clock.now,
		statePath,
	});
	await handle.forceFire("tick");
	await handle.close();
	assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { lastFired: { tick: BASE_MS } });
	// The armed 1ms timer must not fire after close.
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(fire.calls.length, 1);
	rmSync(dir, { force: true, recursive: true });
});

test("close() resolves only after an in-flight fire that settles within the grace", async () => {
	const dir = newTempDir("drain-release");
	const clock = fakeClock();
	const statePath = join(dir, "state.json");
	// Seed a fire five intervals back so the catch-up path opens the gated
	// fire at start without the test awaiting it.
	writeState(statePath, { held: clock.now() - 5 * EVERY_MS });
	const events = [];
	let releaseFire;
	const fire = async () => {
		await new Promise((resolve) => {
			releaseFire = resolve;
		});
		events.push("fire-released");
		return { ok: true, text: "ran held" };
	};
	const handle = startScheduler({
		jobs: [makeJob({ name: "held" })],
		sink: recordingSink(),
		fire,
		now: clock.now,
		statePath,
		closeGraceMs: 500,
	});
	try {
		assert.equal(handle.inFlight(), 1, "the gated fire must be in flight at start");
		const closePromise = handle.close().then(() => {
			events.push("close-resolved");
		});
		// One macrotask hop: a close that stopped waiting on the in-flight
		// fires would resolve here, before the release below.
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(events, [], "close must still be waiting on the in-flight fire");
		releaseFire();
		await closePromise;
		assert.deepEqual(events, ["fire-released", "close-resolved"]);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("close() abandons an in-flight fire still running at the grace and resolves anyway", async () => {
	const dir = newTempDir("drain-abandon");
	const clock = fakeClock();
	const statePath = join(dir, "state.json");
	writeState(statePath, { stuck: clock.now() - 5 * EVERY_MS });
	const events = [];
	const fire = async () => {
		await new Promise(() => {}); // never releases
		events.push("fire-released");
		return { ok: true, text: "ran stuck" };
	};
	const handle = startScheduler({
		jobs: [makeJob({ name: "stuck" })],
		sink: recordingSink(),
		fire,
		now: clock.now,
		statePath,
		closeGraceMs: 50,
	});
	try {
		assert.equal(handle.inFlight(), 1, "the gated fire must be in flight at start");
		const closePromise = handle.close().then(() => {
			events.push("close-resolved");
		});
		// The drain is bounded: if close() ever waits on the unfinished fire
		// past the grace, the watchdog fails the test instead of hanging it.
		let watchdog;
		const started = Date.now();
		try {
			await Promise.race([
				closePromise,
				new Promise((_, reject) => {
					watchdog = setTimeout(
						() => reject(new Error("close() never resolved past the grace")),
						2_000,
					);
				}),
			]);
		} finally {
			clearTimeout(watchdog);
		}
		assert.ok(Date.now() - started < 1_000, "close must resolve within the grace");
		// closeResolved is recorded with the fire still gated: the drain
		// abandons what the grace cannot settle instead of waiting forever.
		assert.deepEqual(events, ["close-resolved"]);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("a state write failure surfaces instead of silently dropping the record", async () => {
	const dir = newTempDir("writefail");
	// statePath's parent is a regular file, so every write fails.
	const blocker = join(dir, "blocker");
	writeFileSync(blocker, "x");
	const fire = recordingFire();
	const handle = startScheduler({
		jobs: [makeJob({ name: "doomed" })],
		sink: recordingSink(),
		fire,
		now: fakeClock().now,
		statePath: join(blocker, "state.json"),
	});
	try {
		await assert.rejects(handle.forceFire("doomed"));
		assert.equal(fire.calls.length, 0);
		await assert.rejects(handle.close());
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("gateway boot starts the scheduler over the spec automations dir", async () => {
	const dir = newTempDir("boot");
	const data = join(dir, "data");
	mkdirSync(join(data, "automations"), { recursive: true });
	writeFileSync(
		join(data, "automations", "nightly.md"),
		[
			"---",
			"name: nightly",
			"every: 6h",
			"deliver: no-deliver",
			"---",
			"",
			"Keep the nightly run going.",
			"",
		].join("\n"),
	);
	const lines = [];
	const originalWrite = process.stdout.write.bind(process.stdout);
	process.stdout.write = (chunk) => {
		lines.push(String(chunk));
		return true;
	};
	let handle;
	try {
		handle = await startGateway({ specPath: BOOT_SPEC, data, port: 0, bind: "127.0.0.1" });
		assert.ok(
			lines.some((line) => line.includes("scheduler started (1 automation job)")),
			`expected a scheduler boot line, got: ${lines.join(" | ")}`,
		);
		assert.ok(lines.some((line) => line.includes("torus gateway listening")));
	} finally {
		process.stdout.write = originalWrite;
		if (handle !== undefined) await handle.close();
		rmSync(dir, { force: true, recursive: true });
	}
});
