import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Sandbox first, before any import under extensions/ (the tests/tracker.test.mjs
// convention): TORUS_HOME derives every state path, and ambient TORUS_* exports
// from the running session must not leak in.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-tracker-initiative-test-"));
delete process.env.TORUS_STATE_DIR;
delete process.env.TORUS_SCRATCH_DIR;
delete process.env.TORUS_TRACKER;
process.env.TORUS_HOME = HOME;

const { parseRoadmap } = await import("../extensions/tracker/roadmap.ts");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const linter = path.join(root, "skills", "torus-initiative", "bin", "initiative-lint.mjs");
const samplePath = path.join(root, "tests", "fixtures", "initiative-sample.md");
const examplePath = path.join(
	root,
	"skills",
	"torus-initiative",
	"assets",
	"INITIATIVE.example.md",
);
const SAMPLE = readFileSync(samplePath, "utf8");
const R1_PROSE =
	"The transport decides how much crash context a report can carry, and every channel after it inherits that limit.";
const dir = mkdtempSync(path.join(tmpdir(), "torus-tracker-initiative-cli-"));

after(() => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(HOME, { recursive: true, force: true });
});

// The 1-based line of the row that opens with `needle`, in the fixture or in a
// variant of it; a missing needle fails loudly instead of quietly numbering the wrong row.
function lineOf(needle, text = SAMPLE) {
	const at = text.split("\n").findIndex((line) => line.startsWith(needle));
	assert.ok(at >= 0, `the text no longer carries a row starting with "${needle}"`);
	return at + 1;
}

// The fixture with each [from, to] pair applied in order; every anchor must be
// present so a stale one fails loudly instead of parsing the clean fixture.
function variant(...pairs) {
	assert.ok(
		pairs.every((pair) => Array.isArray(pair) && pair.length === 2),
		"variant() takes [from, to] pairs",
	);
	let content = SAMPLE;
	for (const [from, to] of pairs) {
		assert.ok(content.includes(from), `corrupt anchor "${from}" is missing from the fixture`);
		content = content.replace(from, to);
	}
	return content;
}

function item(result, id) {
	const found = result.items.find((candidate) => candidate.id === id);
	assert.ok(found, `the parse lost item ${id}`);
	return found;
}

function lint(args, { env = {}, node = [] } = {}) {
	const childEnv = { ...process.env };
	delete childEnv.TORUS_INITIATIVE_LINT_BOOTSTRAPPED;
	const run = spawnSync(process.execPath, [...node, linter, ...args], {
		cwd: root,
		encoding: "utf8",
		env: { ...childEnv, ...env },
	});
	assert.equal(run.error, undefined, `node ${args.join(" ")} did not run: ${run.error}`);
	return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

// ---- the parsed view ----

test("the fixture parses clean into its title, gist, items, and lanes", () => {
	const { result, violations } = parseRoadmap(SAMPLE);
	assert.deepEqual(violations, []);
	assert.deepEqual(result, {
		title: "Harbor release pipeline",
		gist: [
			"Destination: Harbor ships signed, self-contained releases from one CI run, with an update feed for every minor release.",
			"Scope: the release job, the signing step, the feed, the update channel, and the crash-report transport.",
			"Non-goals: a plugin registry and a storefront listing; the decision log records why each was dropped.",
		].join("\n\n"),
		items: [
			{
				id: "R1",
				title: "Pick the crash-report transport",
				status: "planned",
				depends: [],
				type: "research",
				note: "candidates are a hosted endpoint and a mailto address; compare what each reveals about a crash",
				prose:
					"The transport decides how much crash context a report can carry, and every channel after it inherits that limit.",
			},
			{
				id: "R2",
				title: "Grill the maintainers on update-prompt behavior",
				status: "planned",
				depends: ["R1"],
				type: "grilling",
				prose: "",
			},
			{
				id: "R3",
				title: "Ship the auto-update channel behind a flag",
				status: "planned",
				depends: ["R2", "R4"],
				type: "task",
				prose: "",
			},
			{
				id: "R4",
				title: "Generate the release feed from the manifest",
				status: "in-flight",
				depends: ["R6", "R7"],
				type: "prototype",
				prose: "",
			},
			{
				id: "R5",
				title: "Storefront listing on Windows",
				status: "deferred",
				depends: ["R7"],
				note: "blocked on a signed organization account for the storefront; revisit when the maintainers' paperwork clears",
				prose: "",
			},
			{
				id: "R6",
				title: "Adopt the self-contained archive layout",
				status: "done",
				depends: [],
				prose: "",
			},
			{
				id: "R7",
				title: "Sign the archives inside the release job",
				status: "done",
				depends: ["R6"],
				prose: "",
			},
			{ id: "R8", title: "Plugin registry", status: "dropped", depends: [], prose: "" },
		],
		decisions: [
			{
				id: "D1",
				date: "2026-11-04",
				text: "Adopted this initiative: Harbor ships as a self-contained, signed binary first; channels follow; each channel lands as its own plan run",
			},
			{
				id: "D2",
				date: "2026-11-15",
				text: "Dropped the plugin registry: no third-party plugins exist yet and the feed can list them if some appear; revisit on the first real plugin",
			},
		],
		lanes: { Now: ["R1", "R4"], Next: ["R2", "R3"], Later: [] },
	});
});

test("the decision log parses into the result's decisions in file order, id, date, and text, and a malformed row stays out", () => {
	const { result } = parseRoadmap(SAMPLE);
	assert.deepEqual(
		result.decisions,
		[
			"- D1 (2026-11-04): Adopted this initiative: Harbor ships as a self-contained, signed binary first; channels follow; each channel lands as its own plan run",
			"- D2 (2026-11-15): Dropped the plugin registry: no third-party plugins exist yet and the feed can list them if some appear; revisit on the first real plugin",
		].map((row) => {
			const match = /^- (D\d+) \((\d{4}-\d{2}-\d{2})\): (.*)$/.exec(row);
			return { id: match[1], date: match[2], text: match[3] };
		}),
	);
	const { result: broken } = parseRoadmap(variant(["- D2 (2026-11-15): Dropped", "- D2 Dropped"]));
	assert.deepEqual(
		broken.decisions.map((row) => row.id),
		["D1"],
	);
});

test("the shipped example parses clean with its Depends chain, its lanes, and its decision item", () => {
	const { result, violations } = parseRoadmap(readFileSync(examplePath, "utf8"));
	assert.deepEqual(violations, []);
	assert.equal(result.title, "Mosswind distribution");
	assert.equal(result.gist, "");
	assert.deepEqual(
		result.items.map(({ id, status }) => [id, status]),
		[
			["R1", "done"],
			["R2", "done"],
			["R3", "in-flight"],
			["R4", "planned"],
			["R5", "deferred"],
			["R6", "dropped"],
			["R7", "done"],
		],
	);
	assert.deepEqual(
		result.items.map((entry) => entry.depends),
		[[], [], ["R1", "R2"], ["R3"], ["R2"], [], []],
	);
	assert.deepEqual(result.lanes, { Now: ["R3"], Next: ["R4"], Later: [] });
	assert.deepEqual(
		result.items.map((entry) => entry.note),
		[
			undefined,
			undefined,
			undefined,
			"update prompts must respect a --no-update flag (maintainer request, 2026-10-18)",
			"blocked on a signed organization account for the storefront; revisit when the maintainers' paperwork clears",
			undefined,
			undefined,
		],
	);
	assert.deepEqual(
		result.items.map((entry) => entry.type),
		[undefined, undefined, undefined, undefined, undefined, undefined, "research"],
	);
	assert.deepEqual(
		result.items.map((entry) => entry.kind),
		[undefined, undefined, undefined, undefined, undefined, undefined, "decision"],
	);
	assert.deepEqual(
		result.items.map((entry) => entry.prose),
		["", "", "", "", "", "", ""],
	);
});

test("an initiative without header prose has an empty gist, and a parked Status is still valid", () => {
	const { result, violations } = parseRoadmap(
		[
			"# Initiative — Bare",
			"Created: 2026-11-04",
			"Status: parked",
			"",
			"## Items",
			"",
			"- R1. One thing — planned",
			"",
			"## Now / Next / Later",
			"",
			"- Now: R1",
			"- Next: none",
			"- Later: none",
			"",
			"## Decision log",
			"",
			"- D1 (2026-11-04): Adopted",
			"",
		].join("\n"),
	);
	assert.deepEqual(violations, []);
	assert.equal(result.title, "Bare");
	assert.equal(result.gist, "");
	assert.deepEqual(result.lanes, { Now: ["R1"], Next: [], Later: [] });
});

test("the initiative-level Status is validated against its three values and never exported", () => {
	const clean = parseRoadmap(SAMPLE);
	assert.equal(Object.hasOwn(clean.result, "status"), false);
	assert.deepEqual(parseRoadmap(variant(["Status: active", "Status: wip"])).violations, [
		{
			line: lineOf("Status: active"),
			message: 'Status must be one of active|completed|parked, got "wip"',
		},
	]);
});

test("a UTF-8 BOM and CRLF line endings normalize away", () => {
	const { result, violations } = parseRoadmap(`\uFEFF${SAMPLE.replaceAll("\n", "\r\n")}`);
	assert.deepEqual(violations, []);
	assert.deepEqual(result, parseRoadmap(SAMPLE).result);
});

test("an H1 that is not an initiative title leaves the title empty and is reported on line 1", () => {
	// The retired Roadmap prefix (spelled with an em dash, as the \u2014 below) is now a violation, like any other H1.
	const { result, violations } = parseRoadmap(
		variant(["# Initiative — Harbor release pipeline", `# Roadmap \u2014 Harbor release pipeline`]),
	);
	assert.deepEqual(violations, [
		{ line: 1, message: 'first line must be an H1 starting with "# Initiative —"' },
	]);
	assert.equal(result.title, "");
	assert.equal(result.items.length, 8);
});

// ---- detail lines ----

test("Depends refs split on commas and spaces, list each ref once, and leave malformed tokens to the violations", () => {
	const dependsLine = lineOf("  Depends: R1");
	const { result, violations } = parseRoadmap(
		variant(["  Depends: R1\n", "  Depends: R1 R7,R1\n  Depends: R7, r2\n"]),
	);
	assert.deepEqual(item(result, "R2").depends, ["R1", "R7"]);
	assert.deepEqual(violations, [
		{ line: dependsLine + 1, message: 'Depends has invalid reference "r2"' },
	]);
});

test("Note lines join by newlines, and an item without one carries no note", () => {
	const { result, violations } = parseRoadmap(
		variant([
			"  Note: candidates are a hosted endpoint and a mailto address; compare what each reveals about a crash",
			"  Note: first\n  Note: second",
		]),
	);
	assert.deepEqual(violations, []);
	assert.equal(item(result, "R1").note, "first\nsecond");
	assert.equal(Object.hasOwn(item(result, "R2"), "note"), false);
});

test("Type comes from the first Type line that names one of the four decision types", () => {
	const { result, violations } = parseRoadmap(
		variant(["  Type: research", "  Type: spike\n  Type: Research\n  Type: research"]),
	);
	assert.deepEqual(violations, []);
	assert.equal(item(result, "R1").type, "research");
});

test("a Type line naming anything else adds no type and no violation, and stays out of the prose", () => {
	const { result, violations } = parseRoadmap(variant(["  Type: research", "  Type: spike"]));
	assert.deepEqual(violations, []);
	assert.equal(Object.hasOwn(item(result, "R1"), "type"), false);
	assert.equal(item(result, "R1").prose, R1_PROSE);
});

test("a Kind: decision item is a decision item: Type required, Plan refused, Decision required when done", () => {
	const clean = variant(["  Type: research\n", "  Type: research\n  Kind: decision\n"]);
	const parsed = parseRoadmap(clean);
	assert.deepEqual(parsed.violations, []);
	const r1 = item(parsed.result, "R1");
	assert.equal(r1.kind, "decision");
	assert.equal(r1.type, "research");
	assert.equal(parsed.result.items.filter((entry) => entry.kind !== undefined).length, 1);
	const withPlan = variant(["  Type: task\n", "  Type: task\n  Kind: decision\n"]);
	const planned = parseRoadmap(withPlan);
	assert.deepEqual(
		planned.violations.map(({ line, message }) => [line, message]),
		[
			[
				lineOf("  Plan: check the feed", withPlan),
				"decision item R3 carries a Plan detail; a decision item is resolved by its type, never planned",
			],
		],
	);
	const done = variant([
		"  Evidence: v0.3.0 shipped",
		"  Kind: decision\n  Type: research\n  Evidence: v0.3.0 shipped",
	]);
	assert.deepEqual(parseRoadmap(done).violations, []);
	const unresolved = variant(
		[
			"  Evidence: v0.3.0 shipped",
			"  Kind: decision\n  Type: research\n  Evidence: v0.3.0 shipped",
		],
		["  Decision: D1\n", ""],
	);
	assert.deepEqual(
		parseRoadmap(unresolved).violations.map(({ line, message }) => [line, message]),
		[
			[
				lineOf("- R6. Adopt the self-contained", unresolved),
				"done item R6 missing Decision detail",
			],
		],
	);
});

test("a Kind line with another value is reported on its line and adds no kind", () => {
	const text = variant(["  Type: grilling\n", "  Type: grilling\n  Kind: research\n"]);
	const parsed = parseRoadmap(text);
	assert.equal(item(parsed.result, "R2").kind, undefined);
	assert.deepEqual(
		parsed.violations.map(({ line, message }) => [line, message]),
		[[lineOf("  Kind: research", text), 'Kind must be "decision", got "research"']],
	);
});

test("a decision item without a Type is reported on its row", () => {
	const text = variant(["  Type: grilling\n", "  Kind: decision\n"]);
	const parsed = parseRoadmap(text);
	assert.deepEqual(
		parsed.violations.map(({ line, message }) => [line, message]),
		[
			[
				lineOf("- R2. Grill the maintainers", text),
				"decision item R2 missing a Type naming research|prototype|grilling|task",
			],
		],
	);
});

test("a Not yet specified section takes prose, refuses item rows, and a second one is reported", () => {
	const withSection = variant([
		"## Decision log\n",
		"## Not yet specified\n\n- A second storefront, once the first clears review\n\n## Decision log\n",
	]);
	const parsed = parseRoadmap(withSection);
	assert.deepEqual(parsed.violations, []);
	assert.deepEqual(parsed.result.lanes, { Now: ["R1", "R4"], Next: ["R2", "R3"], Later: [] });
	const withItem = variant([
		"## Decision log\n",
		"## Not yet specified\n\n- R9. A question the initiative cannot size — planned\n\n## Decision log\n",
	]);
	assert.deepEqual(
		parseRoadmap(withItem).violations.map(({ line, message }) => [line, message]),
		[
			[
				lineOf("- R9.", withItem),
				"Not yet specified holds no item rows: R9 looks like an item; move it to Items or write it as prose",
			],
		],
	);
	const twice = variant([
		"## Decision log\n",
		"## Not yet specified\n\n- prose\n\n## Not yet specified\n\n- more prose\n\n## Decision log\n",
	]);
	const headings = twice
		.split("\n")
		.map((line, index) => (line === "## Not yet specified" ? index + 1 : 0))
		.filter(Boolean);
	assert.deepEqual(
		parseRoadmap(twice).violations.map(({ line, message }) => [line, message]),
		[[headings[1], 'duplicate "## Not yet specified" section']],
	);
});
test("in flight a decision item needs only its Type, deferred it needs a Note, dropped it needs a Decision, and a statusless item row under Not yet specified is flagged", () => {
	const inFlight = variant(
		[
			"  Plan: derive the feed from the release manifest inside the release job; the template is reviewed in the packaging channel before v0.4.0\n",
			"",
		],
		["  Type: prototype\n", "  Type: prototype\n  Kind: decision\n"],
	);
	const parsed = parseRoadmap(inFlight);
	assert.deepEqual(parsed.violations, []);
	assert.equal(item(parsed.result, "R4").kind, "decision");

	const deferred = variant(
		[
			"  Note: blocked on a signed organization account for the storefront; revisit when the maintainers' paperwork clears\n",
			"",
		],
		["  Depends: R7\n", "  Depends: R7\n  Kind: decision\n  Type: research\n"],
	);
	assert.deepEqual(
		parseRoadmap(deferred).violations.map(({ line, message }) => [line, message]),
		[
			[
				lineOf("- R5. Storefront listing on Windows", deferred),
				"deferred item R5 missing Note detail",
			],
		],
	);

	const dropped = variant(["  Decision: D2\n", "  Kind: decision\n  Type: task\n"]);
	assert.deepEqual(
		parseRoadmap(dropped).violations.map(({ line, message }) => [line, message]),
		[[lineOf("- R8. Plugin registry", dropped), "dropped item R8 missing Decision detail"]],
	);

	const statusless = variant([
		"## Decision log\n",
		"## Not yet specified\n\n- R9. A question the initiative cannot size\n\n## Decision log\n",
	]);
	assert.deepEqual(
		parseRoadmap(statusless).violations.map(({ line, message }) => [line, message]),
		[
			[
				lineOf("- R9.", statusless),
				"Not yet specified holds no item rows: R9 looks like an item; move it to Items or write it as prose",
			],
		],
	);
});

test("a Kind line with another value before the first item row is reported on its line", () => {
	const text = variant(["## Items\n\n", "## Items\n\n  Kind: research\n"]);
	assert.deepEqual(
		parseRoadmap(text).violations.map(({ line, message }) => [line, message]),
		[[lineOf("  Kind: research", text), 'Kind must be "decision", got "research"']],
	);
});

test("prose is the indented lines no key claims, trimmed and in file order; keyed rows stay out", () => {
	const { result, violations } = parseRoadmap(
		variant([
			"  Type: grilling\n  Depends: R1\n",
			"  Type: grilling\n  Depends: R1\n  both maintainers in one call\n  Depends: R7\n    a deeper indent reads as prose too\n   \n  Note: a keyed note\n",
		]),
	);
	assert.deepEqual(violations, []);
	const r2 = item(result, "R2");
	assert.equal(r2.prose, "both maintainers in one call\na deeper indent reads as prose too");
	assert.equal(r2.note, "a keyed note");
	assert.equal(r2.type, "grilling");
	assert.deepEqual(r2.depends, ["R1", "R7"]);
	assert.equal(item(result, "R3").prose, "", "prose never spills into the next item");
});

test("free prose under a row the grammar rejects belongs to no item", () => {
	const badRow = "- R4. Generate the release feed from the manifest — wip\n  dangling prose";
	const { result } = parseRoadmap(
		variant(["- R4. Generate the release feed from the manifest — in-flight", badRow]),
	);
	assert.equal(item(result, "R3").prose, "");
	assert.equal(item(result, "R5").prose, "");
});

// ---- violations accumulate in line order; nothing throws ----

test("a lane row naming an item the initiative lacks is reported on that row's line", () => {
	const { result, violations } = parseRoadmap(variant(["- Next: R2, R3", "- Next: R2, R9"]));
	assert.deepEqual(violations, [
		{
			line: lineOf("- R3. Ship the auto-update channel behind a flag — planned"),
			message: "item R3 planned but absent from Now/Next/Later",
		},
		{ line: lineOf("- Next: R2, R3"), message: "Next list references unknown item R9" },
	]);
	assert.deepEqual(result.lanes.Next, ["R2", "R9"]);
	assert.equal(result.items.length, 8);
});

test("a Depends ref to an item the initiative lacks is reported on the Depends line", () => {
	const { result, violations } = parseRoadmap(variant(["  Depends: R6, R7", "  Depends: R6, R99"]));
	assert.deepEqual(violations, [
		{ line: lineOf("  Depends: R6, R7"), message: "Depends references unknown item R99" },
	]);
	assert.deepEqual(item(result, "R4").depends, ["R6", "R99"]);
});

test("a dropped item without its Decision detail is reported on the item row", () => {
	const { result, violations } = parseRoadmap(variant(["  Decision: D2\n", ""]));
	assert.deepEqual(violations, [
		{
			line: lineOf("- R8. Plugin registry — dropped"),
			message: "dropped item R8 missing Decision detail",
		},
	]);
	assert.deepEqual(item(result, "R8"), {
		id: "R8",
		title: "Plugin registry",
		status: "dropped",
		depends: [],
		prose: "",
	});
});

test("a malformed decision-log row is reported along with the reference that no longer resolves", () => {
	const text = variant(["- D1 (2026-11-04): Adopted", "- D1 Adopted"]);
	const { result, violations } = parseRoadmap(text);
	assert.deepEqual(violations, [
		{ line: lineOf("  Decision: D1"), message: "Decision references unknown decision D1" },
		{
			line: lineOf("- D1 Adopted", text),
			message: 'decision row must be "- D<n> (<yyyy-mm-dd>): <text>"',
		},
	]);
	assert.equal(result.items.length, 8);
});

test("an item row the grammar rejects stays out of the items, and what pointed at it is reported", () => {
	const badRow = "- R4. Generate the release feed from the manifest — wip";
	const text = variant(["- R4. Generate the release feed from the manifest — in-flight", badRow]);
	const { result, violations } = parseRoadmap(text);
	assert.deepEqual(violations, [
		{ line: lineOf("  Depends: R2, R4"), message: "Depends references unknown item R4" },
		{
			line: lineOf(badRow, text),
			message:
				'item R4 has invalid status "wip" (expected planned|in-flight|done|deferred|dropped)',
		},
		{ line: lineOf("- Now: R1, R4"), message: "Now list references unknown item R4" },
	]);
	assert.deepEqual(
		result.items.map((entry) => entry.id),
		["R1", "R2", "R3", "R5", "R6", "R7", "R8"],
	);
});

test("every rule a file breaks accumulates in line order, and nothing throws", () => {
	const text = variant(
		["# Initiative — Harbor release pipeline", `# Roadmap \u2014 Harbor release pipeline`],
		["Status: active", "Status: live"],
		["- R8. Plugin registry — dropped\n  Decision: D2\n", ""],
		["- Later: none", "- Later: R1"],
		["- D2 (2026-11-15)", "- D2 (15 Nov)"],
	);
	let parsed;
	assert.doesNotThrow(() => {
		parsed = parseRoadmap(text);
	});
	assert.deepEqual(parsed.violations, [
		{ line: 1, message: 'first line must be an H1 starting with "# Initiative —"' },
		{
			line: lineOf("Status: active"),
			message: 'Status must be one of active|completed|parked, got "live"',
		},
		{
			line: lineOf("- Later: R1", text),
			message: "item R1 is already listed under Now; listed again under Later",
		},
		{
			line: lineOf("- D2 (15 Nov)", text),
			message: 'decision row must be "- D<n> (<yyyy-mm-dd>): <text>"',
		},
	]);
	assert.equal(parsed.result.title, "");
	assert.deepEqual(
		parsed.result.items.map((entry) => entry.id),
		["R1", "R2", "R3", "R4", "R5", "R6", "R7"],
	);
});

test("empty input is one violation at line 1 beside an empty result", () => {
	assert.deepEqual(parseRoadmap(" \n\t\n"), {
		result: {
			title: "",
			gist: "",
			items: [],
			decisions: [],
			lanes: { Now: [], Next: [], Later: [] },
		},
		violations: [{ line: 1, message: "file is empty" }],
	});
});

// ---- the lint CLI prints the same parser ----

test("the lint CLI reports the fixture clean", () => {
	const out = lint([samplePath]);
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stdout, `ok ${samplePath}\n`);
	assert.equal(out.stderr, "");
});

test("the lint CLI prints the parser's violations verbatim, one file:line: message line each", () => {
	const file = path.join(dir, "corrupt.md");
	const text = variant(["- Later: none", "- Later: R1"], ["- D2 (2026-11-15)", "- D2 (15 Nov)"]);
	writeFileSync(file, text, "utf8");
	const { violations } = parseRoadmap(text);
	assert.ok(violations.length >= 2, "the corrupt variant must break at least two rules");
	const out = lint([file]);
	assert.equal(out.status, 1, out.stderr);
	assert.equal(
		out.stdout,
		`${violations.map(({ line, message }) => `${file}:${line}: ${message}`).join("\n")}\n`,
	);
});

test("the launcher re-execs itself under --experimental-strip-types on a node without default stripping", {
	skip: !process.features.typescript && "this node has no default type stripping to turn off",
}, () => {
	const out = lint([samplePath], { node: ["--no-experimental-strip-types"] });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stdout, `ok ${samplePath}\n`);
	assert.equal(out.stderr, "");
});

test("the launcher imports extensions/tracker/roadmap.ts and keeps no grammar of its own", () => {
	const launcher = readFileSync(linter, "utf8");
	const target = /import\(\s*pathToFileURL\(\s*path\.join\(([^)]*)\)/.exec(launcher);
	assert.ok(target !== null, "the launcher no longer imports pathToFileURL(path.join(...))");
	const segments = [...target[1].matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
	assert.deepEqual(segments, ["..", "..", "..", "extensions", "tracker", "roadmap.ts"]);
	assert.equal(
		path.resolve(path.dirname(linter), ...segments),
		path.join(root, "extensions", "tracker", "roadmap.ts"),
	);
	assert.deepEqual(
		[...launcher.matchAll(/^(?:async )?function (\w+)/gm)].map((match) => match[1]),
		["lintInitiative", "cli"],
	);
	assert.equal(/\.exec\(|new RegExp\(|\.test\(/.test(launcher), false);
});
