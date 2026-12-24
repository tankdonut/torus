#!/usr/bin/env node

// initiative-lint — the CLI for extensions/tracker/roadmap.ts: lints an
// initiative file against the initiative grammar, which that module implements
// once for this lint and for the tracker. A valid file looks like this:
//
//   # Initiative — <title>
//   Created: 2026-10-30
//   Status: active
//
//   ## Items
//
//   - R1. <title> — planned
//     Plan: <text>
//     Depends: R2, R3
//
//   - R2. <title> — done
//     Evidence: <text>
//     Decision: D1
//
// Item status is one of planned, in-flight, done, deferred, dropped. Detail
// lines sit under their item, indented by exactly two spaces, and carry one
// of the keys Plan, Evidence, Depends, Note, Decision, a Kind or Type line,
// or free prose.
//
//   ## Now / Next / Later
//
//   - Now: R1, R2
//   - Next: R3
//   - Later: none
//
// One row per lane; each row is the bare word none or a comma-separated list
// of item references.
//
//   ## Decision log
//
//   - D1 (2026-10-30): <text>
//
// The parts cross-check each other (unique ids, the status-dependent detail,
// Depends and Decision references that resolve, lanes that agree with the
// statuses); the parser reports every rule a file breaks.
//
// The parser module is TypeScript. Node with default stripping (>=23.6,
// 22.18+) runs it as-is; an older Node is re-exec'd once with
// --experimental-strip-types --no-warnings. The launcher names the .ts file
// directly, so plain node resolves it once stripping is on and no resolve
// hook is needed.

import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Pre-strip-types Node cannot load the .ts parser module; re-exec this script
// with the flag once (the env marker prevents any loop on nodes that lack
// the flag entirely — they exit with a bad-option error instead).
if (!process.features.typescript && !process.env["TORUS_INITIATIVE_LINT_BOOTSTRAPPED"]) {
	const reexec = spawnSync(
		process.execPath,
		["--experimental-strip-types", "--no-warnings", process.argv[1], ...process.argv.slice(2)],
		{ stdio: "inherit", env: { ...process.env, TORUS_INITIATIVE_LINT_BOOTSTRAPPED: "1" } },
	);
	process.exit(reexec.status ?? 1);
}

const { parseRoadmap } = await import(
	pathToFileURL(
		path.join(import.meta.dirname, "..", "..", "..", "extensions", "tracker", "roadmap.ts"),
	).href
);

const USAGE = "usage: node initiative-lint.mjs <file>...";

function lintInitiative(path) {
	let source;
	try {
		source = readFileSync(path, "utf8");
	} catch {
		return [{ line: 0, message: "file not found" }];
	}
	return parseRoadmap(source).violations;
}

function cli(argv) {
	if (argv.length === 0) {
		console.error(USAGE);
		return 2;
	}
	let failed = false;
	for (const path of argv) {
		const violations = lintInitiative(path);
		if (violations.length === 0) {
			console.log(`ok ${path}`);
			continue;
		}
		failed = true;
		for (const { line, message } of violations) {
			console.log(`${path}:${line}: ${message}`);
		}
	}
	return failed ? 1 : 0;
}

const invokedAsMain =
	Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedAsMain) {
	process.exitCode = cli(process.argv.slice(2));
}
