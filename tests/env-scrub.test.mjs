import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function hookSource() {
	return readFileSync(path.join(root, ".husky", "pre-commit"), "utf8");
}

function resolveHookSource() {
	return readFileSync(path.join(root, "tests", "resolve-ts-hook.mjs"), "utf8");
}

// Both scrub sites must keep covering the full ambient surface. The pre-commit
// hook and the resolve hook loop over the live environment for TORUS_* and
// PI_* names (an enumerated list missed TORUS_HOME once and TORUS_RUN_LOG
// after it); the named pins below cover what survives outside those loops.

const HOOK_UNSET_VARS = [
	"GIT_DIR",
	"GIT_INDEX_FILE",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"TORUS_ENGINE_CHILD",
	"TORUS_STATE_DIR",
	"TORUS_SCRATCH_DIR",
	"TORUS_TRACKER",
	"TORUS_ROOT",
	"TORUS_ENGINE_BIN",
	"NODE_COMPILE_CACHE",
];

const RESOLVE_HOOK_DELETE_VARS = ["NODE_COMPILE_CACHE"];

test("pre-commit hook unsets every harness variable a torus session exports", () => {
	const source = hookSource();
	const torusLoop = source.split("\n").find((line) => line.startsWith("for torus_var in"));
	assert.ok(torusLoop, "the hook must loop over the live environment to unset TORUS_ variables");
	assert.ok(
		torusLoop.includes("TORUS_") && torusLoop.includes('unset "$torus_var"'),
		"the loop must select TORUS_-prefixed names and unset each one: an enumerated unset list missed TORUS_HOME and any future harness variable",
	);
	const unsetWords = source
		.split("\n")
		.filter((line) => line.startsWith("unset "))
		.flatMap((line) =>
			line
				.replace(/^unset\s+/, "")
				.trim()
				.split(/\s+/),
		);
	for (const name of HOOK_UNSET_VARS) {
		if (name.startsWith("TORUS_")) continue;
		assert.ok(unsetWords.includes(name), `pre-commit hook must unset ${name}`);
	}
});

test("pre-commit hook scrubs ambient PI_* variables", () => {
	const source = hookSource();
	assert.match(source, /PI_/, "pre-commit hook must cover PI_* variables");
	assert.match(
		source,
		/^for .+ in .*env.* do unset/m,
		"PI_* coverage must loop over the live environment, not one fixed name",
	);
});

test("resolve-ts-hook deletes every harness variable a child session exports", () => {
	const source = resolveHookSource();
	const deleted = new Set([...source.matchAll(/delete process\.env\.([A-Z_]+)/g)].map((m) => m[1]));
	for (const name of RESOLVE_HOOK_DELETE_VARS) {
		assert.ok(deleted.has(name), `resolve-ts-hook must delete process.env.${name}`);
	}
});

test("resolve-ts-hook loops over the live environment for TORUS_* variables", () => {
	assert.match(
		resolveHookSource(),
		/startsWith\("TORUS_"\)/,
		"TORUS_* coverage must loop over the live environment, not one fixed name: an enumerated list missed TORUS_HOME once and TORUS_RUN_LOG after it",
	);
});

test("resolve-ts-hook scrubs ambient PI_* variables", () => {
	assert.match(
		resolveHookSource(),
		/startsWith\("PI_"\)/,
		"resolve-ts-hook must loop over PI_* variables",
	);
});
