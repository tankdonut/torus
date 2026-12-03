import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// pi loads every manifest entry through its own jiti instance, and jiti's
// resolver treats "./x.js" as an extensionless path: it stats 19 nonexistent
// candidates (x.js.js, x.js/index.ctsx, ...) before swapping to x.ts. Naming
// the .ts file directly resolves on the first stat. With 36 entries re-resolving
// a shared graph, that spelling difference was the bulk of torus's startup cost
// (npm run bench:startup), so the convention is mechanical and enforced here.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELATIVE_JS = /(["'])(\.{1,2}\/[^"'\n]+?)\.js\1/g;

function tsSourceFiles(dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...tsSourceFiles(file));
		else if (file.endsWith(".ts")) out.push(file);
	}
	return out;
}

test("relative imports under extensions/ name .ts files directly, never .js", () => {
	const offenders = [];
	for (const file of tsSourceFiles(path.join(ROOT, "extensions"))) {
		for (const match of readFileSync(file, "utf8").matchAll(RELATIVE_JS)) {
			const target = path.resolve(path.dirname(file), `${match[2]}.ts`);
			if (existsSync(target)) offenders.push(`${path.relative(ROOT, file)}: ${match[2]}.js`);
		}
	}
	assert.deepEqual(offenders, [], `respell these specifiers to .ts:\n${offenders.join("\n")}`);
});

test("tsconfig keeps allowImportingTsExtensions so .ts specifiers typecheck", () => {
	const tsconfig = JSON.parse(readFileSync(path.join(ROOT, "tsconfig.json"), "utf8"));
	assert.equal(tsconfig.compilerOptions.allowImportingTsExtensions, true);
});
