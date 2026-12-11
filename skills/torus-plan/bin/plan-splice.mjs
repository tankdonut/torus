#!/usr/bin/env node

// plan-splice — checks a saved plan against the checkout it names, so a plan
// is proven against the tree before a lens or a builder reads it.
//
//   node plan-splice.mjs blocks <plan.md> <repo root>
//     Every Target block is present byte for byte in its file. A Target
//     block is the fenced text after the Nth `Target:` line naming a path.
//     Exit 0 prints `ok <n> blocks`; exit 1 prints one
//     `missing <file> <ordinal> (plan line <n>)` per absent block.
//
//   node plan-splice.mjs anchors <plan.md> <repo root>
//     Every `path:line` or `path:from-to` reference in the plan's prose
//     (outside fenced blocks and Target lines) names a file with at least
//     that many lines whose first and last referenced lines are not blank.
//     A bare `:line` binds to the nearest path before it on the same line.
//     A file a task's Files line marks new is skipped, and so is a path that
//     is only the tail of a longer one (`$TORUS_STATE_DIR/plans/x.md`).
//     Exit 0 prints `ok <n> anchors`; exit 1 prints one
//     `<plan>:<plan line>: <path>:<ref> <reason>` per bad reference.
//
// plan-lint.mjs runs the anchors half with `--repo <root>`.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PATH_SOURCE =
	"(?<![A-Za-z0-9_.$/-])((?:[A-Za-z0-9_.@-]+/)*[A-Za-z0-9_.@-]+\\.(?:md|ts|mjs|js|yml|yaml|json|astro|css|sh|html))";
const PATH = new RegExp(PATH_SOURCE, "g");
const REF = /:(\d+)(?:-(\d+))?(?!\d)/g;
//   node plan-splice.mjs avoid <plan.md> <GLOSSARY.md>
//     Lists every occurrence of a word the glossary lists under _Avoid_ in
//     the plan outside fenced blocks and code spans, one line per plan line
//     and word, as `<plan>:<line>: <word> (<the entry that rejects it>)`,
//     then `<n> avoid words to judge`. Whether a hit carries the rejected
//     sense is a judgment the lens or the author makes; the scan only finds.

const USAGE =
	"usage: node plan-splice.mjs <blocks|anchors> <plan.md> <repo root> | avoid <plan.md> <GLOSSARY.md>";

export function targetBlocks(lines) {
	const blocks = [];
	for (let i = 0; i < lines.length; i++) {
		const match = /^Target: (.+)$/.exec(lines[i] ?? "");
		if (!match) continue;
		let j = i + 1;
		while (j < lines.length && (lines[j] ?? "").trim() === "") j++;
		const open = /^(`{3,})/.exec(lines[j] ?? "");
		if (!open) {
			blocks.push({ paths: match[1].trim().split(/\s+/), text: null, line: i + 1 });
			continue;
		}
		const fence = open[1];
		let k = j + 1;
		while (k < lines.length && (lines[k] ?? "") !== fence) k++;
		blocks.push({
			paths: match[1].trim().split(/\s+/),
			text: lines.slice(j + 1, k).join("\n"),
			line: i + 1,
		});
		i = k;
	}
	return blocks;
}

export function checkBlocks(lines, repoRoot) {
	const seen = new Map();
	const violations = [];
	let checked = 0;
	for (const block of targetBlocks(lines)) {
		for (const file of block.paths) {
			const ordinal = (seen.get(file) ?? 0) + 1;
			seen.set(file, ordinal);
			checked++;
			let present = false;
			if (block.text !== null) {
				try {
					present = readFileSync(path.join(repoRoot, file), "utf8").includes(block.text);
				} catch {
					present = false;
				}
			}
			if (!present)
				violations.push({
					line: block.line,
					message: `missing ${file} ${ordinal} (plan line ${block.line})`,
				});
		}
	}
	return { checked, violations };
}

function newFiles(lines) {
	const marked = new Set();
	for (const line of lines) {
		if (!/^\s+Files: /.test(line)) continue;
		for (const entry of line.replace(/^\s+Files: /, "").split(",")) {
			const file = entry.replace(/\s*\(new\)\s*$/, "").trim();
			if (file) marked.add(file);
		}
	}
	return marked;
}

const isNew = (file, marked) =>
	[...marked].some((entry) => entry === file || entry.endsWith(`/${file}`));

export function checkAnchors(lines, repoRoot) {
	const marked = newFiles(lines);
	const cache = new Map();
	const textOf = (file) => {
		if (!cache.has(file)) {
			try {
				cache.set(file, readFileSync(path.join(repoRoot, file), "utf8").split("\n"));
			} catch {
				cache.set(file, null);
			}
		}
		return cache.get(file);
	};
	const violations = [];
	let checked = 0;
	let inFence = false;
	lines.forEach((line, i) => {
		if (/^(`{3,})/.test(line)) {
			inFence = !inFence;
			return;
		}
		if (inFence || /^Target: /.test(line)) return;
		const paths = [...line.matchAll(PATH)].map((m) => ({
			file: m[1],
			index: m.index,
			end: m.index + m[1].length,
		}));
		for (const ref of line.matchAll(REF)) {
			const attached = paths.find((p) => p.end === ref.index);
			const file = attached?.file ?? paths.filter((p) => p.index < ref.index).at(-1)?.file;
			if (!file) continue;
			const from = Number(ref[1]);
			const to = ref[2] ? Number(ref[2]) : from;
			const shown = ref[2] ? `${from}-${to}` : `${from}`;
			const text = textOf(file);
			if (text === null) {
				if (isNew(file, marked)) continue;
				checked++;
				violations.push({ line: i + 1, message: `${file}:${shown} no such file in the checkout` });
				continue;
			}
			checked++;
			const count = text.length - (text.at(-1) === "" ? 1 : 0);
			if (to < from || to > count) {
				violations.push({
					line: i + 1,
					message: `${file}:${shown} past the end of the file (${count} lines)`,
				});
				continue;
			}
			if ((text[from - 1] ?? "").trim() === "" || (text[to - 1] ?? "").trim() === "") {
				violations.push({
					line: i + 1,
					message: `${file}:${shown} opens or closes on a blank line`,
				});
			}
		}
	});
	return { checked, violations };
}

function avoidItems(glossary) {
	const items = [];
	const headwords = new Set();
	let term = null;
	for (const line of glossary) {
		const head = /^\*\*(.+?)\*\*:$/.exec(line);
		if (head) {
			term = head[1];
			headwords.add(head[1].toLowerCase());
		}
		const list = /^_Avoid_: (.+)$/.exec(line);
		if (!list || !term) continue;
		let depth = 0;
		let current = "";
		const parts = [];
		for (const ch of list[1]) {
			if (ch === "(") depth++;
			if (ch === ")") depth--;
			if (ch === "," && depth === 0) {
				parts.push(current);
				current = "";
				continue;
			}
			current += ch;
		}
		parts.push(current);
		for (let part of parts) {
			part = part
				.trim()
				.replace(/\s*\(.*\)\s*$/, "")
				.replace(/^bare /, "")
				.trim();
			if (part) items.push({ word: part, term, headword: headwords.has(part.toLowerCase()) });
		}
	}
	return { items, heads: [...headwords] };
}

function reportAvoid(lines, glossary, planPath) {
	const { items, heads } = avoidItems(glossary);
	let hits = 0;
	let qualified = 0;
	let senses = 0;
	let inFence = false;
	lines.forEach((line, i) => {
		if (/^(`{3,})/.test(line)) {
			inFence = !inFence;
			return;
		}
		if (inFence) return;
		const bare = line.replace(/`[^`]*`/g, "");
		for (const { word, term, headword } of items) {
			const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const matches = [
				...bare.matchAll(new RegExp(`(^|[^A-Za-z'-])(${escaped})([^A-Za-z'-]|$)`, "gid")),
			];
			if (matches.length === 0) continue;
			if (headword) {
				senses += matches.length;
				continue;
			}
			const bareOnes = matches.filter((m) => {
				const tail = bare.slice(0, m.indices[2][1]).toLowerCase();
				return !heads.some((h) => h.includes(" ") && tail.endsWith(h));
			});
			qualified += matches.length - bareOnes.length;
			if (bareOnes.length === 0) continue;
			hits += bareOnes.length;
			console.log(`${planPath}:${i + 1}: ${word} (${term})`);
		}
	});
	console.log(
		`${hits} avoid words to judge, ${qualified} qualified uses, ${senses} headword senses to judge`,
	);
	return 0;
}

function cli(argv) {
	const [mode, planPath, repoRoot] = argv;
	if ((mode !== "blocks" && mode !== "anchors" && mode !== "avoid") || !planPath || !repoRoot) {
		console.error(USAGE);
		return 2;
	}
	const lines = readFileSync(planPath, "utf8").split("\n");
	if (mode === "avoid") {
		return reportAvoid(lines, readFileSync(repoRoot, "utf8").split("\n"), planPath);
	}
	const { checked, violations } =
		mode === "blocks" ? checkBlocks(lines, repoRoot) : checkAnchors(lines, repoRoot);
	if (violations.length > 0) {
		for (const { line, message } of violations) {
			console.log(mode === "anchors" ? `${planPath}:${line}: ${message}` : message);
		}
		return 1;
	}
	console.log(`ok ${checked} ${mode}`);
	return 0;
}

const invokedAsMain =
	Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (invokedAsMain) {
	process.exitCode = cli(process.argv.slice(2));
}
