import assert from "node:assert/strict";
import { test } from "node:test";
import { stockEnv } from "../scripts/bench/startup.mjs";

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
