import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// The stale-scratch sweep must never run on the session-start path: on a large
// scratch tree its walk held every session (main window and rpc children
// alike) for the whole walk. It now runs once per process, after the first run
// settles. Env is set before the imports (each test file is its own process
// under node --test), so the live project state is never touched.

const HOME = mkdtempSync(path.join(tmpdir(), "torus-scratch-sweep-home-"));
process.env.TORUS_HOME = HOME;
delete process.env.TORUS_STATE_DIR;
const SCRATCH = mkdtempSync(path.join(tmpdir(), "torus-scratch-sweep-root-"));
process.env.TORUS_SCRATCH_DIR = SCRATCH;
process.env.TORUS_NOTIFY = "0";
process.env.TORUS_TMUX = "0";

const registry = await import("../extensions/registry.ts");
const roster = await import("../extensions/roster/index.ts");

const DAY_MS = 86_400_000;
const STAMP = ".prune-stamp.json";

function plantAged(name) {
	const dir = path.join(SCRATCH, name);
	mkdirSync(dir);
	writeFileSync(path.join(dir, "dust.txt"), "{}", "utf8");
	const stamp = new Date(Date.now() - 40 * DAY_MS);
	utimesSync(path.join(dir, "dust.txt"), stamp, stamp);
	utimesSync(dir, stamp, stamp);
}

// registerRoster pushes its tools and handlers into a fake pi; the capture
// follows tests/delegation-background.test.mjs.
const handlers = new Map();
roster.registerRoster({
	registerTool() {},
	registerCommand() {},
	on(type, handler) {
		const list = handlers.get(type) ?? [];
		list.push(handler);
		handlers.set(type, list);
		return () => {};
	},
	sendMessage() {},
});
const ctx = {
	ui: { notify() {}, setStatus() {} },
	sessionManager: { getSessionId: () => "sess-sweep" },
};
const emit = async (type, event) => {
	for (const handler of handlers.get(type) ?? []) await handler(event, ctx);
};

/** Bounded wait: the settle handler starts the sweep and returns, so the tree changes a few ticks later. */
async function waitFor(gone, file, deadlineMs = 5000) {
	const deadline = Date.now() + deadlineMs;
	while (Date.now() < deadline && existsSync(file) === gone) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.equal(existsSync(file), !gone, gone ? `${file} should be gone` : `${file} should exist`);
}

after(() => {
	registry.setCustomSender(() => {});
	registry.resetRegistryForTesting();
	rmSync(HOME, { recursive: true, force: true });
	rmSync(SCRATCH, { recursive: true, force: true });
});

test("session_start does not sweep; the first agent_settled sweeps, once per process", async () => {
	plantAged("stale-at-start");
	await emit("session_start", { type: "session_start", reason: "startup" });
	assert.ok(
		existsSync(path.join(SCRATCH, "stale-at-start")),
		"session start must not wait for the sweep",
	);
	assert.ok(!existsSync(path.join(SCRATCH, STAMP)), "no sweep has run yet");

	await emit("agent_settled", { type: "agent_settled" });
	await waitFor(true, path.join(SCRATCH, "stale-at-start"));
	assert.ok(existsSync(path.join(SCRATCH, STAMP)));

	plantAged("stale-later");
	await emit("agent_settled", { type: "agent_settled" });
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.ok(
		existsSync(path.join(SCRATCH, "stale-later")),
		"one sweep per process; a later session (or the next sweep window) gets it",
	);
});
