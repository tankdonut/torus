import assert from "node:assert/strict";
import { test } from "node:test";
import { launcherEnv, stockEnv } from "../scripts/bench/startup.mjs";

// The launcher exports NODE_COMPILE_CACHE to the engine and the engine to its
// tools, so a bench started from inside a torus session inherits it. The stock
// leg is documented as the bare pinned engine; without pinning, the baseline
// silently gains the harness's V8 cache and the delta undercounts the harness.
test("startup bench: the stock leg runs bare, without the harness's NODE_COMPILE_CACHE", () => {
	const inherited = { PATH: "/bin", NODE_COMPILE_CACHE: "/tmp/compile", TORUS_ROOT: "/repo" };
	const env = stockEnv(inherited);
	assert.deepEqual(env, { PATH: "/bin", TORUS_ROOT: "/repo" });
	assert.deepEqual(inherited, {
		PATH: "/bin",
		NODE_COMPILE_CACHE: "/tmp/compile",
		TORUS_ROOT: "/repo",
	});
});

// The launcher resolves its payload root from TORUS_ROOT before its own
// location, so a bench started from inside a torus session would measure that
// session's checkout instead of the tree under test.
test("startup bench: the torus leg drops the session's TORUS_ROOT and TORUS_PI_BIN", () => {
	const inherited = {
		PATH: "/bin",
		TORUS_ROOT: "/other/checkout",
		TORUS_PI_BIN: "/other/engine",
		TORUS_STATE_DIR: "/state",
	};
	const env = launcherEnv(inherited);
	assert.deepEqual(env, { PATH: "/bin", TORUS_STATE_DIR: "/state" });
	assert.equal(inherited.TORUS_ROOT, "/other/checkout");
});
