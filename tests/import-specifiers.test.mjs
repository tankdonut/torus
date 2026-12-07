import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Relative imports name the .ts file directly; the tests below enforce the spelling.
// Decision record: docs/adr/0002-name-the-ts-file-in-relative-imports.md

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
