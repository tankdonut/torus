#!/usr/bin/env node

// retro — the digest a retro reads first: one work ledger (JSONL, one row
// per line as extensions/work/index.ts appends it) summarized on stdout.
// The count of each event name the work ledger holds comes first, in first-seen
// order, then the rows a retro reads next, each as one line carrying its
// 1-based line number and the first 120 characters of its text: every blocked
// row, every verified row whose verdict is REJECT, every converge row, and
// every note row, and every declined follow-up an OKAY verdict or task-done
// row carries, in file order. A control character in a printed field folds
// to one space, so a row never prints as two; a printed field whose value is
// neither a string nor a number prints its fallback. A line that is not a JSON
// object carrying an event name, or whose text is not a string, is counted as
// malformed and skipped.
//
// Invocation, from any directory under plain node:
//   node skills/torus-retro/bin/retro.mjs <work ledger.jsonl>
//
// Exit 0 prints the digest; exit 1 names an unreadable work ledger; exit 2 is
// a usage error.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const USAGE = "usage: node retro.mjs <work ledger.jsonl>";

function digest(source, name) {
	const counts = new Map();
	let malformed = 0;
	const rows = [];
	const lines = source.split("\n");
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		if (line.trim() === "") continue;
		let row;
		try {
			row = JSON.parse(line);
		} catch {
			malformed++;
			continue;
		}
		if (
			typeof row !== "object" ||
			row === null ||
			typeof row.event !== "string" ||
			(row.text !== undefined && typeof row.text !== "string")
		) {
			malformed++;
			continue;
		}
		counts.set(row.event, (counts.get(row.event) ?? 0) + 1);
		rows.push({ row, line: index + 1 });
	}
	const field = (value, fallback) =>
		typeof value === "string" || typeof value === "number"
			? String(value)
					.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
					.trim()
					.slice(0, 120)
			: fallback;
	const out = [`ledger ${field(name, "")}`];
	const tally = [...counts].map(([event, count]) => `${field(event, "")}=${count}`).join(" ");
	out.push(tally ? `events ${tally} malformed=${malformed}` : `events malformed=${malformed}`);
	const text = (row) => field(row.text, "");
	const task = (row) => field(row.task, "-");
	const kept = (predicate) => rows.filter((entry) => predicate(entry.row));
	for (const { row, line } of kept((row) => row.event === "blocked")) {
		out.push(`blocked line=${line} task=${task(row)}: ${text(row)}`);
	}
	for (const { row, line } of kept((row) => row.event === "verified" && row.verdict === "REJECT")) {
		out.push(
			`reject line=${line} round=${field(row.round, "-")} lens=${field(row.lens, "-")} task=${task(row)}: ${text(row)}`,
		);
	}
	for (const { row, line } of kept((row) => row.event === "converge")) {
		out.push(`converge line=${line}: ${text(row)}`);
	}
	for (const { row, line } of kept((row) => row.event === "note")) {
		out.push(`note line=${line} task=${task(row)}: ${text(row)}`);
	}
	for (const { row } of kept(
		(row) =>
			(row.event === "task-done" || (row.event === "verified" && row.verdict === "OKAY")) &&
			row.declined !== undefined,
	)) {
		out.push(`declined task=${task(row)}: ${field(row.declined, "")}`);
	}
	return `${out.join("\n")}\n`;
}

function cli(argv) {
	if (argv.length !== 1) {
		console.error(USAGE);
		return 2;
	}
	const file = argv[0];
	let source;
	try {
		source = readFileSync(file, "utf8");
	} catch {
		console.error(`retro: cannot read ${file}`);
		return 1;
	}
	process.stdout.write(digest(source, path.basename(file)));
	return 0;
}

const invokedAsMain =
	Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedAsMain) {
	process.exitCode = cli(process.argv.slice(2));
}
