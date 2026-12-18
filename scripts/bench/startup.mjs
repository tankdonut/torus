#!/usr/bin/env node
// torus startup bench — cold-start wall-clock cost of the harness layer:
// `torus --list-models` through runtime/bin/torus.mjs vs the bare pinned
// engine, interleaved run-for-run with rotated order, warmups discarded,
// medians reported. A third leg spawns the engine the way a delegation gets
// it (the canonical childExtensionArgs set, TORUS_ENGINE_CHILD=1), since
// children are the most frequent spawns and load a different extension set.
// `--list-models` exits before any model call, so no tokens are spent; a
// spawn is keyless (same path make.sh smoke uses).
// The stock leg runs with NODE_COMPILE_CACHE unset: the launcher exports that
// cache to the engine and the engine to its tools, so a bench started from
// inside a torus session would otherwise hand the bare engine the harness's
// V8 cache. The torus leg keeps the launcher's own setting, which is part of
// the harness layer being measured, but drops TORUS_ROOT and TORUS_PI_BIN:
// the launcher resolves the root from TORUS_ROOT first, so a bench started
// from inside a torus session would otherwise measure that session's
// checkout instead of the tree under test.
//
// Run from the repo root:
//   npm run bench:startup
//   node scripts/bench/startup.mjs --runs 7 --warmup 2

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { childExtensionArgs } from "../../extensions/engine-child.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const STOCK_BIN = path.join(ROOT, "node_modules", ".bin", "pi");
const TORUS_LAUNCHER = path.join(ROOT, "runtime", "bin", "torus.mjs");

const USAGE = `torus startup bench — torus and child vs stock engine cold-start wall time

Usage:
  npm run bench:startup -- [flags]
  node scripts/bench/startup.mjs [same flags]

Each measured round runs all configs back to back (which config goes first
rotates per round), through a full spawn of \`--list-models\`, keyless and
token-free. Warmup rounds are discarded. Reports median/min/max per config
plus the torus-minus-stock and child-minus-stock deltas. Exits non-zero if
any measured run fails.
// The stock leg runs with NODE_COMPILE_CACHE unset (bare engine); the torus leg
// drops TORUS_ROOT and TORUS_PI_BIN so the launcher resolves this checkout.

Options:
  --runs N          measured rounds (default: 5)
  --warmup N        discarded warmup rounds (default: 1)
  --timeout <sec>   per-spawn wall-clock cap (default: 60)
  -h, --help        show this help
`;

function fail(message) {
	console.error(`startup: ${message}`);
	process.exit(1);
}

function parseArgs(argv) {
	const opts = { runs: 5, warmup: 1, timeoutSec: 60 };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") {
			process.stdout.write(USAGE);
			process.exit(0);
		} else if (arg === "--runs" || arg === "--warmup" || arg === "--timeout") {
			const value = Number(argv[++i]);
			if (!Number.isInteger(value) || value < 1) fail(`${arg} needs a positive integer`);
			if (arg === "--runs") opts.runs = value;
			else if (arg === "--warmup") opts.warmup = value;
			else opts.timeoutSec = value;
		} else {
			fail(`unknown flag: ${arg}\n\n${USAGE}`);
		}
	}
	return opts;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function enginePin() {
	try {
		const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
		return pkg.devDependencies?.["@earendil-works/pi-coding-agent"] ?? null;
	} catch {
		return null;
	}
}

export function stockEnv(inherited) {
	const env = { ...inherited };
	delete env["NODE_COMPILE_CACHE"];
	return env;
}

/** The torus leg's env: the launcher must resolve the tree under test, not the session the bench runs in. */
export function launcherEnv(inherited) {
	const env = { ...inherited };
	delete env["TORUS_ROOT"];
	delete env["TORUS_PI_BIN"];
	return env;
}

/** Times one spawn; failures throw instead of returning a sample. */
function timedSpawn(command, args, timeoutSec, env) {
	const start = performance.now();
	const run = spawnSync(command, args, {
		stdio: ["ignore", "ignore", "pipe"],
		timeout: timeoutSec * 1000,
		encoding: "utf8",
		env,
	});
	const ms = performance.now() - start;
	const failed = run.error !== undefined || run.status !== 0 || (run.signal ?? "") !== "";
	if (failed) {
		const why =
			run.error?.message ??
			(run.signal ? `killed by ${run.signal} (timeout?)` : `exit ${run.status}`);
		const tail = (run.stderr ?? "").split("\n").filter(Boolean).slice(-3).join("\n\t");
		throw new Error(`${why}${tail ? `\n\t${tail}` : ""}`);
	}
	return ms;
}

function fmtMs(ms) {
	return ms >= 100 ? ms.toFixed(1) : ms.toFixed(2);
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (!existsSync(STOCK_BIN)) {
		fail(`stock engine missing at ${STOCK_BIN} — run npm install first`);
	}

	const configs = [
		{ id: "stock", command: STOCK_BIN, args: ["--list-models"], env: stockEnv(process.env) },
		{
			id: "torus",
			command: process.execPath,
			args: [TORUS_LAUNCHER, "--list-models"],
			env: launcherEnv(process.env),
		},
		{
			id: "child",
			command: process.execPath,
			args: [STOCK_BIN, ...childExtensionArgs(ROOT), "--list-models"],
			env: { ...process.env, TORUS_ROOT: ROOT, TORUS_ENGINE_CHILD: "1" },
		},
	];
	const samples = { stock: [], torus: [], child: [] };

	const totalRounds = opts.warmup + opts.runs;
	for (let round = 0; round < totalRounds; round++) {
		const warmup = round < opts.warmup;
		// rotate which config leads each round so background drift hits every side
		const lead = round % configs.length;
		const order = [...configs.slice(lead), ...configs.slice(0, lead)];
		for (const config of order) {
			const ms = timedSpawn(config.command, config.args, opts.timeoutSec, config.env);
			if (!warmup) samples[config.id].push(ms);
			console.log(
				`${warmup ? "warmup" : `run ${samples[config.id].length}/${opts.runs}`} ` +
					`${config.id} ${fmtMs(ms)}ms`,
			);
		}
	}

	const pin = enginePin();
	const meta = {
		date: new Date().toISOString(),
		node: process.version,
		platform: `${process.platform}/${process.arch}`,
		enginePin: pin ?? "unknown",
		runs: opts.runs,
		warmup: opts.warmup,
	};
	const results = configs.map((config) => {
		const values = samples[config.id];
		return {
			config: config.id,
			medianMs: median(values),
			minMs: Math.min(...values),
			maxMs: Math.max(...values),
		};
	});
	const medianFor = (id) => results.find((r) => r.config === id)?.medianMs ?? 0;
	const delta = medianFor("torus") - medianFor("stock");
	const childDelta = medianFor("child") - medianFor("stock");

	console.log(JSON.stringify({ meta, results, deltaMs: delta, childDeltaMs: childDelta }, null, 2));
	console.log();
	console.log("---");
	console.log();
	console.log(
		`# startup bench — ${meta.platform}, node ${meta.node}, pi@${meta.enginePin}, ${meta.date}`,
	);
	console.log();
	console.log(
		`Cold start via \`--list-models\`, ${opts.runs} measured runs, ${opts.warmup} warmup discarded, order rotated; stock runs with \`NODE_COMPILE_CACHE\` unset.`,
	);
	console.log();
	console.log("| config | median ms | min ms | max ms | runs |");
	console.log("| ------ | --------: | -----: | -----: | ---: |");
	for (const r of results) {
		console.log(
			`| \`${r.config}\` | ${fmtMs(r.medianMs)} | ${fmtMs(r.minMs)} | ${fmtMs(r.maxMs)} | ${opts.runs} |`,
		);
	}
	console.log();
	console.log(
		`Δ torus − stock: **${fmtMs(delta)}ms** median cold-start cost of the harness layer.`,
	);
	console.log(
		`Δ child − stock: **${fmtMs(childDelta)}ms** median cold-start cost of the child extension set.`,
	);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
