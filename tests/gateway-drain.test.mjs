import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { closeGateway, startGateway } = await import("../extensions/gateway/index.ts");

const FIXTURES = join(import.meta.dirname, "fixtures", "gateway");

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-drain-"));
let dirCounter = 0;
after(() => {
	rmSync(tmpRoot, { force: true, recursive: true });
});

function newDir(prefix) {
	dirCounter += 1;
	return join(tmpRoot, `${prefix}-${dirCounter}`);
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

/** Let the close chain's microtasks settle so its await is armed before ticking. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Inert stand-ins for the close surfaces, recording their call order. */
function makeSurfaces() {
	const order = [];
	return {
		order,
		listener: {
			close: async () => {
				order.push("listener");
			},
		},
		scheduler: {
			close: async () => {
				order.push("scheduler");
			},
			inFlight: () => 0,
		},
		telegram: {
			close: async () => {
				order.push("telegram");
			},
		},
		session: {
			stop: async () => {
				order.push("session");
			},
		},
	};
}

test("close stops ingress first, then settles the scheduler, then the channel surfaces", async () => {
	const surfaces = makeSurfaces();
	const output = await captureOutput(() => closeGateway(surfaces, 1000));
	assert.deepEqual(surfaces.order, ["listener", "scheduler", "telegram", "session"]);
	assert.match(output, /drain started \(budget 1000ms\)/);
	assert.match(output, /drained in time \(budget 1000ms\)/);
});

test("a scheduler-less gateway still logs the drain and closes", async () => {
	const surfaces = makeSurfaces();
	const output = await captureOutput(() => closeGateway({ listener: surfaces.listener }, 1000));
	assert.deepEqual(surfaces.order, ["listener"]);
	assert.match(output, /drain started \(budget 1000ms\)/);
	assert.match(output, /drained in time \(budget 1000ms\)/);
});

test("an in-flight delegation outliving the budget is abandoned at the budget", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const budget = 1000;
	const surfaces = makeSurfaces();
	const inFlight = 1;
	const scheduler = {
		// The real scheduler's close settles in-flight fires within its
		// close grace (wired to the budget); a fire outliving it resolves
		// at exactly the budget with the fire still active. setTimeout is
		// the mock-timer-backed global here.
		close: () => {
			surfaces.order.push("scheduler");
			return new Promise((resolve) => {
				setTimeout(resolve, budget);
			});
		},
		inFlight: () => inFlight,
	};
	const pending = captureOutput(() =>
		closeGateway({ listener: surfaces.listener, scheduler }, budget),
	);
	// The drain must reach its scheduler await (arming the mocked timer)
	// before the clock advances; advancing exactly the budget then completes
	// the drain: the exit is bounded by the budget, never by the delegation.
	await flush();
	t.mock.timers.tick(budget);
	const output = await pending;
	assert.deepEqual(surfaces.order, ["listener", "scheduler"]);
	assert.match(output, /drain started \(budget 1000ms\)/);
	assert.match(output, /abandoned 1 in-flight delegation at budget 1000ms/);
});

test("an in-flight delegation inside the budget drains fully", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const budget = 5000;
	const surfaces = makeSurfaces();
	let inFlight = 1;
	const scheduler = {
		close: async () => {
			await new Promise((resolve) => {
				setTimeout(resolve, 200);
			});
			inFlight = 0;
			surfaces.order.push("scheduler");
		},
		inFlight: () => inFlight,
	};
	const pending = captureOutput(() =>
		closeGateway({ listener: surfaces.listener, scheduler }, budget),
	);
	await flush();
	t.mock.timers.tick(200);
	const output = await pending;
	assert.deepEqual(surfaces.order, ["listener", "scheduler"]);
	assert.match(output, /drain started \(budget 5000ms\)/);
	assert.match(output, /drained in time \(budget 5000ms\)/);
});

test("a failing scheduler close still logs the outcome and tears the channel down", async () => {
	const surfaces = makeSurfaces();
	const scheduler = {
		close: async () => {
			surfaces.order.push("scheduler");
			throw new Error("state write failed");
		},
		inFlight: () => 0,
	};
	const output = await captureOutput(() =>
		closeGateway({ ...surfaces, scheduler }, 1000).catch(() => "rejected"),
	);
	assert.deepEqual(surfaces.order, ["listener", "scheduler", "telegram", "session"]);
	assert.match(output, /drained in time \(budget 1000ms\)/);
});

test("the gateway section's drainBudgetMs feeds the close path's drain", async () => {
	const home = newDir("home");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "config.json"), JSON.stringify({ gateway: { drainBudgetMs: 1234 } }));
	const data = newDir("data");
	const previousHome = process.env.TORUS_HOME;
	process.env.TORUS_HOME = home;
	let output;
	try {
		let port;
		output = await captureOutput(async () => {
			const handle = await startGateway({
				specPath: join(FIXTURES, "boot.json"),
				data,
				port: 0,
				bind: "127.0.0.1",
			});
			port = handle.port;
			await handle.close();
		});
		await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
	} finally {
		if (previousHome === undefined) delete process.env.TORUS_HOME;
		else process.env.TORUS_HOME = previousHome;
	}
	assert.match(output, /drain started \(budget 1234ms\)/);
	assert.match(output, /drained in time \(budget 1234ms\)/);
});

test("a configured drainBudgetMs of 0 abandons in-flight work immediately", async (t) => {
	// Booting with drainBudgetMs: 0 must drain at budget 0ms; the coercion
	// this locks out fell back to the 30000ms default.
	const home = newDir("home-zero");
	mkdirSync(home, { recursive: true });
	writeFileSync(join(home, "config.json"), JSON.stringify({ gateway: { drainBudgetMs: 0 } }));
	const data = newDir("data-zero");
	const previousHome = process.env.TORUS_HOME;
	process.env.TORUS_HOME = home;
	let bootOutput;
	try {
		let port;
		bootOutput = await captureOutput(async () => {
			const handle = await startGateway({
				specPath: join(FIXTURES, "boot.json"),
				data,
				port: 0,
				bind: "127.0.0.1",
			});
			port = handle.port;
			await handle.close();
		});
		await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
	} finally {
		if (previousHome === undefined) delete process.env.TORUS_HOME;
		else process.env.TORUS_HOME = previousHome;
	}
	assert.match(bootOutput, /drain started \(budget 0ms\)/);
	assert.match(bootOutput, /drained in time \(budget 0ms\)/);
	assert.doesNotMatch(bootOutput, /budget 30000ms/);

	// At budget 0 no grace window is armed: completing after the single
	// tick(0) proves it, since a wider armed grace would hang the drain.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const surfaces = makeSurfaces();
	const scheduler = {
		// Mirrors the real close: the grace sleep is wired to the budget, so
		// at 0 it wins immediately with the fire unsettled.
		close: () => {
			surfaces.order.push("scheduler");
			return new Promise((resolve) => {
				setTimeout(resolve, 0);
			});
		},
		inFlight: () => 1,
	};
	const pending = captureOutput(() => closeGateway({ listener: surfaces.listener, scheduler }, 0));
	await flush();
	t.mock.timers.tick(0);
	const drainOutput = await pending;
	assert.deepEqual(surfaces.order, ["listener", "scheduler"]);
	assert.match(drainOutput, /drain started \(budget 0ms\)/);
	assert.match(drainOutput, /abandoned 1 in-flight delegation at budget 0ms/);
	assert.doesNotMatch(drainOutput, /budget 30000ms/);
});
