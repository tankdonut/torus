import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Layering rule: a manifest entry imports modules and its own directory only;
// shared code lives in non-entry modules (extensions/config/, extensions/models/,
// extensions/automode-policy/, delegation.ts and siblings), never in another
// entry's directory. See "The entry bar" in docs/reference/extensions.md.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CROSS_ENTRY = /from "\.\.\/([a-z-]+)(\/[a-z.-]+)?"/g;

function crossEntryImports(source, entryNames) {
	const hits = [];
	for (const match of source.matchAll(CROSS_ENTRY)) {
		if (entryNames.has(match[1])) hits.push(match[0]);
	}
	return hits;
}

function tsSourceFiles(dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...tsSourceFiles(file));
		else if (file.endsWith(".ts")) out.push(file);
	}
	return out;
}

test("manifest entries never import another manifest entry's directory", () => {
	const manifest = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).pi.extensions;
	const entryNames = new Set(manifest.map((p) => path.basename(p)));
	const offenders = [];
	for (const manifestPath of manifest) {
		const dir = path.join(ROOT, manifestPath);
		for (const file of tsSourceFiles(dir)) {
			for (const hit of crossEntryImports(readFileSync(file, "utf8"), entryNames)) {
				offenders.push(`${path.basename(manifestPath)}: ${hit} (${path.relative(ROOT, file)})`);
			}
		}
	}
	assert.deepEqual(
		offenders,
		[],
		`entries must not import other entries' internals:\n${offenders.join("\n")}`,
	);
});

test("self-check: the scan catches a hypothetical cross-entry import", () => {
	const entryNames = new Set(["roster"]);
	assert.deepEqual(crossEntryImports(`import { roster } from "../roster/index.ts";`, entryNames), [
		'from "../roster/index.ts"',
	]);
	assert.deepEqual(
		crossEntryImports(`import { config } from "../config/index.ts";`, entryNames),
		[],
	);
	assert.deepEqual(crossEntryImports(`import { text } from "../text.ts";`, entryNames), []);
});
