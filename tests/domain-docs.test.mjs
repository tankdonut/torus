import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// GLOSSARY.md and docs/adr/ are domain docs whose shape the review gates
// checked from scratch scripts; this is the committed shape check. Each
// checker is proven on a mutated copy, so a checker that stops catching a
// broken shape fails here rather than in a review.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const glossary = readFileSync(path.join(root, "GLOSSARY.md"), "utf8");
const adrDir = path.join(root, "docs", "adr");

export function glossaryShape(text) {
	const lines = text.split("\n");
	const violations = [];
	if (lines[0] !== "# torus") violations.push("first line is not `# torus`");
	if (!lines.includes("## Language")) violations.push("no `## Language` heading");
	let entries = 0;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].startsWith("## ") && lines[i] !== "## Language") {
			violations.push(`line ${i + 1}: unexpected H2`);
		}
		if (!/^\*\*[^*]+\*\*:$/.test(lines[i] ?? "")) continue;
		entries++;
		const definition = lines[i + 1] ?? "";
		const avoid = lines[i + 2] ?? "";
		const after = lines[i + 3] ?? "";
		if (definition.trim() === "" || definition.startsWith("_Avoid_")) {
			violations.push(`line ${i + 1}: entry has no definition`);
		}
		if (!/^_Avoid_: \S/.test(avoid)) violations.push(`line ${i + 1}: entry has no _Avoid_ line`);
		if (after.trim() !== "")
			violations.push(`line ${i + 1}: entry is not followed by a blank line`);
	}
	return { entries, violations };
}

const PLAN_COORDINATES = /\b[WDFRISG]-?\d+\b|\bwave \d+\b|\btask \d+\b|\.ledger\.jsonl|plans\//i;

export function adrShape(name, text) {
	const violations = [];
	const lines = text.split("\n");
	if (!/^\d{4}-[a-z0-9-]+\.md$/.test(name)) violations.push(`${name}: bad file name`);
	if (lines[0] === "---") violations.push(`${name}: frontmatter is not allowed`);
	if (!/^# \S.+/.test(lines[0] ?? "")) violations.push(`${name}: first line is not an H1 title`);
	for (const heading of lines.filter((line) => line.startsWith("## "))) {
		if (!["## Considered Options", "## Consequences"].includes(heading)) {
			violations.push(`${name}: unexpected section ${heading}`);
		}
	}
	const options = text.split("## Considered Options")[1]?.split("## ")[0] ?? "";
	const bullets = options.split("\n").filter((line) => line.startsWith("- "));
	if (options === "") violations.push(`${name}: no Considered Options`);
	else {
		if (bullets.length < 2) violations.push(`${name}: fewer than two options`);
		if (!bullets.some((bullet) => bullet.includes("(chosen)"))) {
			violations.push(`${name}: no chosen option`);
		}
	}
	if (PLAN_COORDINATES.test(text)) violations.push(`${name}: plan coordinates`);
	return violations;
}

function forms(term) {
	const words = term.split(" ");
	const last = words.pop();
	const set = new Set([last, `${last}s`, `${last}es`]);
	if (last.endsWith("y")) set.add(`${last.slice(0, -1)}ies`);
	return [...set].map((form) => [...words, form].join(" "));
}

export function unboldedMentions(text) {
	const lines = text.split("\n");
	const entries = [];
	for (let i = 0; i < lines.length; i++) {
		const match = /^\*\*([^*]+)\*\*:$/.exec(lines[i] ?? "");
		if (match) entries.push({ term: match[1], definition: lines[i + 1] ?? "", line: i + 2 });
	}
	const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
	const hits = [];
	for (const entry of entries) {
		const masked = entry.definition.replace(/\*\*[^*]+\*\*/g, (span) =>
			span.replace(/[^\s]/g, "\u0001"),
		);
		for (const other of entries) {
			if (other.term === entry.term || other.term.toLowerCase() === "torus") continue;
			for (const form of forms(other.term)) {
				const re = new RegExp(`(^|[^\\w-])(${escapeRe(form)})(?=$|[^\\w-])`, "gi");
				for (const match of masked.matchAll(re)) {
					hits.push(`${entry.line} ${entry.term} mentions ${other.term} as "${match[2]}"`);
				}
			}
		}
	}
	return hits;
}

// The mentions the glossary's own sense rules exempt: "task list" is not the
// plan row, "extension" is a file name's tail, "land" and "lands" in the retro
// entry are the generic verb (a proposal is not a task branch), "coding agent"
// is the engine's generic name, and "Agent Skills" is the standard.
const EXEMPT_MENTIONS = [
	'18 engine mentions agent as "agent"',
	'50 skill mentions agent as "Agent"',
	'128 team mentions task as "task"',
	'136 wake marker mentions task as "task"',
	'146 spec stem mentions extension as "extension"',
	'150 session work mentions session as "session"',
	'150 session work mentions task as "task"',
	'206 integration branch mentions wave as "waves"',
	'264 retro mentions land as "land"',
	'264 retro mentions land as "lands"',
];

test("GLOSSARY.md keeps the entry shape, and the checker catches a broken entry", () => {
	const { entries, violations } = glossaryShape(glossary);
	assert.deepEqual(violations, []);
	assert.ok(entries > 0);
	const broken = glossary.replace("_Avoid_: journal, log, bare ledger\n", "\n");
	const brokenResult = glossaryShape(broken);
	assert.ok(
		brokenResult.violations.some((v) => /entry has no _Avoid_ line/.test(v)),
		"the checker must name a missing _Avoid_ line",
	);
});

test("every ADR keeps the record shape, and the checker catches a missing chosen option", () => {
	const files = readdirSync(adrDir).filter((name) => name.endsWith(".md"));
	assert.ok(files.length > 0);
	for (const name of files)
		assert.deepEqual(adrShape(name, readFileSync(path.join(adrDir, name), "utf8")), []);
	assert.ok(
		adrShape(
			"0001-x.md",
			"# X\n\n## Considered Options\n\n- one\n- two\n\n## Consequences\n\ntext.\n",
		).some((v) => /no chosen option/.test(v)),
	);
	assert.ok(
		adrShape(
			"0001-x.md",
			"# X\n\n## Considered Options\n\n- one (chosen)\n- two\n\n## Consequences\n\nSee wave 3.\n",
		).some((v) => /plan coordinates/.test(v)),
	);
});

test("a definition mentions another entry bolded, with the sense-exempt mentions pinned", () => {
	assert.deepEqual(
		unboldedMentions(glossary).map((hit) => hit.replace(/ \*\*/g, " ").replace(/\*\*/g, "")),
		EXEMPT_MENTIONS,
	);
	const hit = unboldedMentions(
		"# torus\n\n## Language\n\n**a**:\nText.\n_Avoid_: x\n\n**b**:\nMentions a here.\n_Avoid_: y\n",
	);
	assert.deepEqual(hit, ['10 b mentions a as "a"']);
});
