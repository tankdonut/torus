import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The child loadout: every torus module a spawned engine loads through the
// canonical child extension set, pinned as a snapshot. AGENTS.md requires a
// before/after bench comparison for any change that grows what a spawned
// engine loads; this gate makes the growth show up in the diff instead of
// relying on the author to notice it. `import type` statements are stripped
// first (type-stripping erases them at runtime), static and dynamic relative
// imports both count, and only files under extensions/ are followed. The
// TORUS_HOME sandbox keeps the registry import off the real user state.
const SANDBOX = mkdtempSync(path.join(tmpdir(), "torus-child-loadout-test-"));
process.env["TORUS_HOME"] = SANDBOX;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = path.join(root, "tests", "fixtures", "child-loadout.json");
const EXTENSIONS_DIR = path.join(root, "extensions");

const { childExtensionArgs } = await import("../extensions/engine-child.ts");

after(() => {
	rmSync(SANDBOX, { recursive: true, force: true });
});

function runtimeImports(file) {
	const source = readFileSync(file, "utf8").replace(/import\s+type\s[^;]*?from\s+"[^"]+";?/g, "");
	return [...source.matchAll(/(?:from|import)\s*\(?\s*(["'`])(\.\.?\/[^"'`]+)\1/g)].map(
		(m) => m[2],
	);
}

test("runtimeImports follows quoted statics, quoted dynamics, and template-literal dynamics, and strips import type", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "torus-loadout-imports-"));
	writeFileSync(
		path.join(dir, "a.ts"),
		[
			'import type { Shape } from "./type-only.ts";',
			'import "./static.ts";',
			'import { helper } from "./named.ts";',
			"const mod = await import(`./dynamic.ts`);",
			"",
		].join("\n"),
		"utf8",
	);
	try {
		assert.deepEqual(runtimeImports(path.join(dir, "a.ts")), [
			"./static.ts",
			"./named.ts",
			"./dynamic.ts",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function childLoadout() {
	const args = childExtensionArgs(root);
	const entries = args.filter(
		(arg, index) =>
			args[index - 1] === "--extension" && arg.startsWith(`${EXTENSIONS_DIR}${path.sep}`),
	);
	const seen = new Set();
	const queue = [...entries];
	while (queue.length > 0) {
		const file = queue.pop();
		if (seen.has(file)) continue;
		seen.add(file);
		for (const spec of runtimeImports(file)) {
			const target = path.resolve(path.dirname(file), spec);
			if (!target.startsWith(`${EXTENSIONS_DIR}${path.sep}`)) continue;
			assert.ok(
				spec.endsWith(".ts") && existsSync(target),
				`${path.relative(root, file)} imports "${spec}": the loadout walk can only follow an existing .ts file`,
			);
			queue.push(target);
		}
	}
	return [...seen].map((file) => path.relative(root, file).split(path.sep).join("/")).sort();
}

test("childExtensionArgs passes the verdict extension to spawned engine children", () => {
	const args = childExtensionArgs(root);
	const index = args.indexOf(path.join(root, "extensions", "verdict", "index.ts"));
	assert.ok(index > 0, "verdict extension missing from childExtensionArgs");
	assert.equal(args[index - 1], "--extension", "the verdict extension must ride a --extension arg");
});

test("the verdict extension rides the spawned-engine module graph", () => {
	const loadout = childLoadout();
	assert.ok(
		loadout.includes("extensions/verdict/index.ts"),
		"the verdict extension does not load in a spawned child",
	);
});

function snapshot(actual) {
	let expected;
	try {
		expected = JSON.parse(readFileSync(FIXTURE, "utf8"));
	} catch {
		expected = null;
	}
	assert.ok(
		Array.isArray(expected) && expected.length > 0,
		`missing or malformed snapshot ${path.relative(root, FIXTURE)}; write this array to it:\n${JSON.stringify(actual, null, 1)}\n`,
	);
	return expected;
}

test("the spawned-engine module graph matches its snapshot; growth carries a bench comparison", () => {
	const actual = childLoadout();
	assert.ok(actual.length > 20, `loadout walk looks broken (found ${actual.length} modules)`);
	const expected = snapshot(actual);
	const added = actual.filter((file) => !expected.includes(file));
	const removed = expected.filter((file) => !actual.includes(file));
	const rule =
		"AGENTS.md: a change that grows what a spawned engine loads carries a before/after comparison (npm run bench:startup, npm run bench:overhead) in the same change; update tests/fixtures/child-loadout.json alongside it with this array:\n";
	assert.deepEqual(added, [], `${rule}${JSON.stringify(actual, null, 1)}\n`);
	assert.deepEqual(
		removed,
		[],
		`modules left the child loadout; update tests/fixtures/child-loadout.json with this array:\n${JSON.stringify(actual, null, 1)}\n`,
	);
});
