// Maps ./x.js specifiers to ./x.ts when only the TS source exists, so test
// fixtures written with .js specifiers import under
// node --experimental-strip-types (extensions/ name .ts files directly).

import { existsSync } from "node:fs";
import module, { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// The suite must run with main-session semantics no matter which shell invokes
// it: an agent-spawned shell carries the harness env of its parent session —
// TORUS_ENGINE_CHILD=1 (child sessions are no-ops for spooling and
// auto-titling), TORUS_STATE_DIR pinned at the dispatcher's project state
// (steers projectStateDir at real user state), plus the scratch/engine/root
// pins, NODE_COMPILE_CACHE, and PI_* which leak the session's identity into
// spawned children. The TORUS_* half loops over the live environment, not one
// fixed name: an enumerated list missed TORUS_HOME once already, and every new
// harness variable would drift the same way (TORUS_RUN_LOG landed after this
// list was written). Runner inputs for the container suite live outside the
// scrubbed namespaces by design: ./make.sh image-test sets CI_CONTAINER_TESTS,
// CI_IMAGE, and CI_KAGENT_IMAGE, and the docker-gated legs read those (a
// TORUS_-named exemption for them missed one and silently skipped a test
// class). Suites that need a harness variable set set it themselves after
// this hook loads. Operator-gated secrets and provider presence-keys are a
// third class: plain names outside the scrubbed namespaces (ZAI_API_KEY is
// one) that no scrub touches.
delete process.env.NODE_COMPILE_CACHE;
for (const envKey of Object.keys(process.env)) {
	if (envKey.startsWith("TORUS_") || envKey.startsWith("PI_")) {
		delete process.env[envKey];
	}
}

// Every suite loads this hook and spawned engine children inherit the env, so
// defaulting TORUS_NOTIFY=0 here keeps test runs from firing real desktop
// toasts. osNotify reads the var at call time, so tests can still opt in.
// Set after the scrub above: it is a TORUS_* variable and the scrub would
// otherwise delete it.
process.env.TORUS_NOTIFY = "0";

// Credential-gated model resolution is presence-only (hasCredential never reads
// the value), so every test file sees a consistent provider surface whether the
// host leaks real keys or runs hermetic (CI, the container image). Tests that
// assert the credential-less behavior delete these themselves.
for (const presenceKey of ["ZAI_API_KEY", "OPENCODE_API_KEY", "RADIUS_API_KEY"]) {
	if (process.env[presenceKey] === undefined) process.env[presenceKey] = "torus-test-dummy";
}

// Share V8 compile output on disk: a full suite spawns ~90 child processes
// over the same TS import graph, so after the first one populates the cache
// the rest skip re-parsing and re-stripping those modules. Best-effort: an
// unwritable or unusable cache dir degrades to compiling without a cache.
try {
	module.enableCompileCache();
} catch {
	// No compile cache; only speed is affected, never correctness.
}

// Memoized resolution decisions keyed by `${specifier}\u0000${parentDir}`:
// the target .ts URL when the rewrite applies, or false when the specifier
// falls through to default resolution. A specifier+parent pair is statted
// at most once per process; the map is cleared whole when it fills up.
const RESOLUTION_MEMO_LIMIT = 4096;
const resolutionMemo = new Map();

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.endsWith(".js") && !specifier.includes("node_modules") && context.parentURL) {
			try {
				const key = `${specifier}\u0000${fileURLToPath(context.parentURL)}`;
				const cached = resolutionMemo.get(key);
				if (cached !== undefined) {
					return nextResolve(cached || specifier, context);
				}
				const tsPath = fileURLToPath(new URL(specifier, context.parentURL)).replace(/\.js$/, ".ts");
				const resolved = existsSync(tsPath) ? pathToFileURL(tsPath).href : false;
				if (resolutionMemo.size >= RESOLUTION_MEMO_LIMIT) {
					resolutionMemo.clear();
				}
				resolutionMemo.set(key, resolved);
				return nextResolve(resolved || specifier, context);
			} catch {
				// fall through to default resolution
			}
		}
		return nextResolve(specifier, context);
	},
});
