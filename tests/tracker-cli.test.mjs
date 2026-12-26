import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Sandbox first, before any import that could reach extensions/fsutil.ts
// (the tests/tracker.test.mjs convention): TORUS_HOME derives every state
// path, and ambient TORUS_* exports from the running session must not leak
// in. Every case spawns the real launcher, skills/torus-publish/bin/
// publish.mjs, as its own process under plain node with a scrubbed
// environment, so the CLI's whole import graph is exercised the way a skill
// invokes it.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-tracker-cli-test-"));
delete process.env.TORUS_STATE_DIR;
delete process.env.TORUS_SCRATCH_DIR;
delete process.env.TORUS_TRACKER;
process.env.TORUS_HOME = HOME;

const { parseSpec } = await import("../extensions/specgrammar.ts");
const { specBody, taskIssueBody } = await import("../extensions/tracker/core.ts");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(root, "skills", "torus-publish", "bin", "publish.mjs");
const FIXTURE = path.join(root, "tests", "fixtures", "tracker-plan.md");
const STEM = "tracker-plan";
const FIXTURE_TEXT = readFileSync(FIXTURE, "utf8");

/** The fixture's task `id` as the parser reads it, the row `taskIssueBody` renders. */
function fixtureTask(id) {
	const task = parseSpec(FIXTURE_TEXT)
		.waves.flatMap((wave) => wave.tasks)
		.find((candidate) => candidate.id === id);
	assert.ok(task !== undefined, `the fixture has no task ${id}`);
	return task;
}

/** A published ticket's body as a local ticket file holds it: `taskIssueBody` without its header block, which the file header carries. */
function localBody(id) {
	const body = taskIssueBody(fixtureTask(id), STEM);
	return body.slice(body.indexOf("\n\n") + 2);
}

const tmpDirs = [];
function tmpDir(prefix) {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

// Ambient GIT_* redirects (a git hook exports GIT_DIR and GIT_INDEX_FILE)
// must not steer `git init` into another repository.
const GIT_REDIRECTS = ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"];
function gitEnv() {
	const env = { ...process.env };
	for (const name of GIT_REDIRECTS) delete env[name];
	return env;
}

function git(cwd, ...args) {
	const result = spawnSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" });
	assert.equal(result.status, 0, `git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
	return result.stdout.trim();
}

/** A fresh `git init -q` repository with the given origin, or none; no commit is needed. */
function gitRepo(origin) {
	const dir = tmpDir("torus-tracker-cli-repo-");
	git(dir, "init", "-q");
	if (origin !== undefined) git(dir, "remote", "add", "origin", origin);
	return dir;
}

/** What a spawned CLI sees: no engine-child marker, TORUS_HOME in the sandbox, and nothing of this session's tracker state. An `extra` value of undefined removes its variable. */
function cliEnv(extra) {
	const env = { ...process.env };
	for (const name of [
		"TORUS_ENGINE_CHILD",
		"TORUS_STATE_DIR",
		"TORUS_SCRATCH_DIR",
		"TORUS_TRACKER",
		"TORUS_PUBLISH_BOOTSTRAPPED",
	]) {
		delete env[name];
	}
	env.TORUS_HOME = HOME;
	// The wait between two GitHub writes is a real one-second pause for
	// GitHub's rate limit; the shim has none, so every run here pins it to 0.
	env.TORUS_TRACKER_SPACING_MS = "0";
	for (const [name, value] of Object.entries(extra)) {
		if (value === undefined) delete env[name];
		else env[name] = value;
	}
	return env;
}

/** One run of the real launcher: plain node, the CLI, and its arguments. `node` prepends node flags. */
function run(args, { cwd, env = {}, node = [] }) {
	const result = spawnSync(process.execPath, [...node, CLI, ...args], {
		cwd,
		env: cliEnv(env),
		encoding: "utf8",
	});
	assert.equal(result.error, undefined, `node ${args.join(" ")} did not run: ${result.error}`);
	assert.equal(result.signal, null, `node ${args.join(" ")} died to ${result.signal}`);
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function lines(text) {
	return text.split("\n").filter((line) => line !== "");
}

/** Today's local date as `yyyy-mm-dd`, the way the CLI dates its comments. */
function today() {
	const pad = (n) => String(n).padStart(2, "0");
	const now = new Date();
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

after(() => {
	rmSync(HOME, { recursive: true, force: true });
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

// ---- local backend ----

const repo = gitRepo();
const store = path.join(repo, "docs", "issues", STEM);
const POINTER = path.join("docs", "agents", "tracker.md");

/** The ticket file of `ref` in the store, found by its `NN-` prefix whatever the slug. */
function ticketFile(dir, ref) {
	const prefix = `${String(ref).padStart(2, "0")}-`;
	const name = readdirSync(dir).find((entry) => entry.startsWith(prefix));
	assert.ok(name !== undefined, `no ticket file for #${ref} under ${dir}`);
	return path.join(dir, name);
}

/** The store's files with their bytes and mtimes, to prove a run rewrote nothing. */
function snapshot(dir) {
	return Object.fromEntries(
		readdirSync(dir)
			.sort()
			.map((name) => [
				name,
				[readFileSync(path.join(dir, name), "utf8"), statSync(path.join(dir, name)).mtimeMs],
			]),
	);
}

/** Every file under `dir` with its bytes, `.git` aside: a repository tree before and after a run that must write nothing into it. */
function tree(dir) {
	const out = {};
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			if (entry.name === ".git") continue;
			const file = path.join(current, entry.name);
			if (entry.isDirectory()) walk(file);
			else out[path.relative(dir, file)] = readFileSync(file, "utf8");
		}
	};
	walk(dir);
	return out;
}

/** What every backend's pointer carries: the pointers, the scope arbiter, the conventions, the `AGENTS.md` recommendation, and no copy of the vocabulary. */
function assertPointerShape(text) {
	assert.match(text, /^# Tracker\n\nThe tracker /);
	assert.ok(text.includes("skills/torus-publish/bin/publish.mjs"), "names the tracker CLI");
	assert.ok(text.includes("skills/torus-publish/SKILL.md"), "points at the command reference");
	assert.ok(
		text.includes("node <skill dir of torus-publish>/bin/publish.mjs --cwd <repo> labels"),
		"points at the read-only labels verb instead of copying a table",
	);
	assert.ok(
		!/torus:decision\/grilling/.test(text),
		"no label table: a copied vocabulary would go stale",
	);
	assert.ok(text.includes("skills/torus-triage/SKILL.md"), "points at the triage entry point");
	assert.match(text, /^The `torus-triage` skill decides what enters the tracker's triage flow\. /m);
	assert.ok(text.includes("`docs/out-of-scope/`"), "names the out-of-scope knowledge base");
	assert.match(text, /^- Refer to an issue by its title/m);
	assert.ok(text.includes("file paths and code snippets"), "names the staleness convention");
	assert.ok(
		text.includes("\n```text\n> *This was generated by AI during triage.*\n```\n"),
		"carries the disclaimer line",
	);
	assert.match(
		text,
		/^Reference this file from the repository's `AGENTS\.md`, as the exact line `@docs\/agents\/tracker\.md` on a line of its own under a suitable existing section\./m,
	);
	assert.match(text, /^## Locations$/m);
	assert.ok(text.includes("/<slug>.md`"), "names the initiative directory");
	assert.ok(text.includes("initiatives.path"), "names the initiatives knob");
	// A pointer, not a store: no label name and no table.
	for (const label of INIT_LABELS) {
		assert.ok(!text.includes(label), `the pointer does not list the label ${label}`);
	}
	assert.ok(!text.includes("|"), "the pointer carries no table");
	// A repository may be the torus checkout, where docs/contrib/style.md's rules apply to the file.
	const prose = text.replace(/`[^`\n]*`/g, "");
	assert.doesNotMatch(
		prose,
		/—|\b(easy|simple|quick|just|very|really|simply)\b/i,
		"no em dash and no filler outside code spans",
	);
	assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"), "ends on a single newline");
}

/** A plan file under the stem `tracker-plan`: the fixture, or `text` in its place. */
function planFile(text) {
	const file = path.join(tmpDir("torus-tracker-cli-plan-"), `${STEM}.md`);
	writeFileSync(file, text ?? FIXTURE_TEXT);
	return file;
}

/** The fixture cut after its first wave, the final verification wave kept so the lint still passes: a plan whose wave 2 arrives later. */
function waveOnePlan() {
	const cut = FIXTURE_TEXT.indexOf("### Wave 2");
	const final = FIXTURE_TEXT.indexOf("### Final verification wave");
	assert.ok(cut !== -1 && final !== -1, "the fixture no longer has the headings this copy cuts at");
	return planFile(`${FIXTURE_TEXT.slice(0, cut)}${FIXTURE_TEXT.slice(final)}`);
}

/** A lint-clean plan of `waves` waves of `perWave` open tasks, every one with an Acceptance line, ids running from 1. */
function generatedPlan(waves, perWave) {
	const out = [
		"# Plan — Generated",
		"",
		"## Destination",
		"",
		"A plan built to cross the publish limits.",
		"",
		"## Stopping condition",
		"",
		"Every task is published, or the plan is refused as a whole.",
		"",
		"## Waves",
		"",
	];
	for (let wave = 1; wave <= waves; wave += 1) {
		out.push(`### Wave ${wave} — Increment ${wave}`, "");
		for (let task = 1; task <= perWave; task += 1) {
			out.push(
				`- [ ] ${(wave - 1) * perWave + task}. Task ${task} of wave ${wave}`,
				"  Acceptance: node --version exits 0",
				"",
			);
		}
	}
	out.push("### Final verification wave", "", "- [ ] F1. Plan-compliance review", "");
	const file = path.join(tmpDir("torus-tracker-cli-plan-"), "generated-plan.md");
	writeFileSync(file, out.join("\n"));
	return file;
}

/** A lint-clean plan whose wave task ids run 6 to 10, disjoint from the fixture's 1 to 5, under a stem of its own. */
function disjointPlan(stem) {
	const out = [
		"# Plan — Disjoint",
		"",
		"## Destination",
		"",
		"A plan built to prove one tracker keeps two plans apart.",
		"",
		"## Stopping condition",
		"",
		"Every task is published beside the fixture plan's own, and neither answers for the other.",
		"",
		"## Waves",
		"",
		"### Wave 1 — Increment 1",
		"",
	];
	for (let id = 6; id <= 10; id += 1) {
		out.push(
			`- [ ] ${id}. Task ${id} of the disjoint plan`,
			"  Acceptance: node --version exits 0",
			"",
		);
	}
	out.push("### Final verification wave", "", "- [ ] F1. Plan-compliance review", "");
	const file = path.join(tmpDir("torus-tracker-cli-plan-"), `${stem}.md`);
	writeFileSync(file, out.join("\n"));
	return file;
}

/**
 * A lint-clean plan under the fixture's stem, from the `Blocked by` value of each
 * row: `[[null, "1"], ["2"]]` is wave 1 with task 2 waiting on task 1, and wave 2
 * with task 3 waiting on task 2. Ids run from 1 through the waves in order; every
 * row has an Acceptance line, and null is a row without a Blocked by line.
 */
function rowBlockersPlan(waves) {
	const out = [
		"# Plan — Row blockers",
		"",
		"## Destination",
		"",
		"A plan whose task rows name the tasks they wait on.",
		"",
		"## Stopping condition",
		"",
		"Every task is published with the edges its row names.",
		"",
		"## Waves",
		"",
	];
	let id = 1;
	for (const [index, rows] of waves.entries()) {
		out.push(`### Wave ${index + 1} — Increment ${index + 1}`, "");
		for (const blockedBy of rows) {
			out.push(`- [ ] ${id}. Task ${id}`, "  Acceptance: node --version exits 0");
			if (blockedBy !== null) out.push(`  Blocked by: ${blockedBy}`);
			out.push("");
			id += 1;
		}
	}
	out.push("### Final verification wave", "", "- [ ] F1. Plan-compliance review", "");
	const file = path.join(tmpDir("torus-tracker-cli-plan-"), `${STEM}.md`);
	writeFileSync(file, out.join("\n"));
	return file;
}

// ---- an initiative projection ----

const ROADMAP = path.join(root, "tests", "fixtures", "initiative-sample.md");
const ROADMAP_STEM = "initiative-sample";
const SAMPLE_TEXT = readFileSync(ROADMAP, "utf8");

/** an initiative file under the stem `initiative-sample`: the fixture, or `text` in its place. */
function roadmapFile(text) {
	const file = path.join(tmpDir("torus-tracker-cli-roadmap-"), `${ROADMAP_STEM}.md`);
	writeFileSync(file, text ?? SAMPLE_TEXT);
	return file;
}

/** The fixture with each [from, to] pair applied in order; every anchor must be present so a stale one fails loudly. */
function roadmapVariant(...pairs) {
	let content = SAMPLE_TEXT;
	for (const [from, to] of pairs) {
		assert.ok(
			content.includes(from),
			`the initiative fixture no longer carries ${JSON.stringify(from)}`,
		);
		content = content.replace(from, to);
	}
	return content;
}

/** The 1-based line of the row that opens with `needle` in `text`. */
function lineOf(needle, text) {
	const at = text.split("\n").findIndex((line) => line.startsWith(needle));
	assert.ok(at >= 0, `the text no longer carries a row starting with ${JSON.stringify(needle)}`);
	return at + 1;
}

/** The fixture with R2 done, its Evidence line added and its lane place given up: an initiative whose item left the open statuses. */
const R2_DONE = roadmapVariant(
	[
		"- R2. Grill the maintainers on update-prompt behavior — planned",
		"- R2. Grill the maintainers on update-prompt behavior — done\n  Evidence: the maintainers chose prompt on startup",
	],
	["- Next: R2, R3", "- Next: R3"],
);

/** The stem two alike-named initiative files share. */
const CONVENTIONAL_STEM = "ROADMAP";

/** An initiative file named `${CONVENTIONAL_STEM}.md` in a directory of its own: two alike-named files share the stem, so a projection over one'''s tickets must be refused over the other'''s. */
function conventionalRoadmap(text) {
	const file = path.join(tmpDir("torus-tracker-cli-roadmap-dir-"), `${CONVENTIONAL_STEM}.md`);
	writeFileSync(file, text);
	return file;
}

/**
 * Another initiative: other titles for R2 to R4 and its own H1,
 * with R2 done, so a projection over the first initiative's tickets would
 * close its open R2 as retired. R1 keeps its title.
 */
const OTHER_ROADMAP = roadmapVariant(
	["# Initiative — Harbor release pipeline", "# Initiative — Harbor telemetry pipeline"],
	[
		"- R2. Grill the maintainers on update-prompt behavior — planned",
		"- R2. Grill the maintainers on telemetry retention — done\n  Evidence: the maintainers chose a thirty-day retention",
	],
	[
		"- R3. Ship the auto-update channel behind a flag — planned",
		"- R3. Ship the telemetry channel behind a flag — planned",
	],
	[
		"- R4. Generate the release feed from the manifest — in-flight",
		"- R4. Generate the telemetry feed from the manifest — in-flight",
	],
	["- Next: R2, R3", "- Next: R3"],
);

/** Another initiative that differs from the fixture in its H1 alone: every held ticket matches, so only the spec's title gives it away. */
const OTHER_TITLE_ONLY = roadmapVariant([
	"# Initiative — Harbor release pipeline",
	"# Initiative — Harbor telemetry pipeline",
]);

/** How a stem-collision refusal ends, on both backends. */
const FOREIGN_STEM_ADVICE = `; the stem ${CONVENTIONAL_STEM} belongs to a different initiative (publish from a differently named initiative file or use a distinct stem)`;

/** A lint-clean initiative of `count` planned, unblocked items, all in the Now lane: one built to cross the publish limit. */
function generatedRoadmap(count) {
	const ids = Array.from({ length: count }, (_, index) => `R${index + 1}`);
	return [
		"# Initiative — Generated",
		"",
		"Created: 2026-11-04",
		"Status: active",
		"",
		"Destination: a roadmap built to cross the publish limit.",
		"",
		"## Items",
		"",
		...ids.flatMap((id) => [`- ${id}. Item ${id} — planned`, ""]),
		"## Now / Next / Later",
		"",
		`- Now: ${ids.join(", ")}`,
		"- Next: none",
		"- Later: none",
		"",
		"## Decision log",
		"",
		"- D1 (2026-11-04): Adopted this initiative: generated to cross the publish limit",
		"",
	].join("\n");
}

/** The header block of a decision ticket file as the local store writes it. */
const decisionHeader = (task, labels) =>
	[
		`Spec: ${ROADMAP_STEM}`,
		`Task: ${task}`,
		"Wave:",
		`Labels: ${labels}`,
		"Status: open",
		"Assignee:",
	].join("\n");

/** The initiative's spec body, as `publish-decisions` renders it from the fixture: the stem-key lines, the gist, the lane and decision map, the pointer sentence. */
const ROADMAP_SPEC_BODY = [
	`Spec: ${ROADMAP_STEM}`,
	`Initiative: ${ROADMAP_STEM}`,
	"",
	"Destination: Harbor ships signed, self-contained releases from one CI run, with an update feed for every minor release.",
	"",
	"Scope: the release job, the signing step, the feed, the update channel, and the crash-report transport.",
	"",
	"Non-goals: a plugin registry and a storefront listing; the decision log records why each was dropped.",
	"",
	"## Now",
	"- R1. Pick the crash-report transport — planned",
	"- R4. Generate the release feed from the manifest — in-flight",
	"",
	"## Next",
	"- R2. Grill the maintainers on update-prompt behavior — planned",
	"- R3. Ship the auto-update channel behind a flag — planned",
	"",
	"## Later",
	"- none",
	"",
	"## Decisions so far",
	"- D1 (2026-11-04): Adopted this initiative: Harbor ships as a self-contained, signed binary first; channels follow; each channel lands as its own plan run",
	"- D2 (2026-11-15): Dropped the plugin registry: no third-party plugins exist yet and the feed can list them if some appear; revisit on the first real plugin",
	"",
	`Lanes, item statuses, and the decision log live in ${ROADMAP_STEM}.md; an item's ticket is open or closed as its status says, so the lanes are not repeated here.`,
	"",
].join("\n");

/** The map of an initiative whose Next lane lists R3 before R2: the lanes moved, so the map moves with them. */
const NEXT_SWAPPED = roadmapVariant(["- Next: R2, R3", "- Next: R3, R2"]);
/** The spec body of `NEXT_SWAPPED`: the two Next rows in their new order, everything else as the fixture renders it. */
const NEXT_SWAPPED_SPEC_BODY = ROADMAP_SPEC_BODY.replace(
	"- R2. Grill the maintainers on update-prompt behavior — planned\n- R3. Ship the auto-update channel behind a flag — planned",
	"- R3. Ship the auto-update channel behind a flag — planned\n- R2. Grill the maintainers on update-prompt behavior — planned",
);
/** The spec body of `R2_DONE`: R2 has left the lanes, so the Next row is gone; the decision rows do not move. */
const R2_DONE_SPEC_BODY = ROADMAP_SPEC_BODY.replace(
	"- R2. Grill the maintainers on update-prompt behavior — planned\n",
	"",
);

/** The spec as the local store writes it: its header block, then the body. */
const ROADMAP_SPEC_FILE = [
	`Spec: ${ROADMAP_STEM}`,
	"Labels: torus:decision",
	"Status: open",
	"",
	ROADMAP_SPEC_BODY,
].join("\n");

/**
 * The spec file of an initiative variant after the map refreshed: the local store
 * rewrites through its parse/render round-trip, which renders the header block
 * it was published with, the variant's body, and the empty Comments log every
 * rendered file carries behind it.
 */
const roadmapSpecFile = (body) =>
	`${[`Spec: ${ROADMAP_STEM}`, "Labels: torus:decision", "Status: open"].join("\n")}\n\n${body}\n## Comments\n\n`;

/** What the local store prints for a first publish of the fixture: the spec, a ticket per open item in file order, then each Depends edge. */
const FIRST_PUBLISH = [
	`publish-spec ${ROADMAP_STEM} -> #0`,
	"publish-task R1 -> #1",
	"publish-task R2 -> #2",
	"publish-task R3 -> #3",
	"publish-task R4 -> #4",
	"edge R2 -> #2",
	"edge R3 -> #3",
	"edge R3 -> #3",
];

/** A decision ticket file's body block and its empty `## Comments` log, as the local store renders them: no header lines, which the file header carries. */
const decisionBody = (lines) => `${[...lines, "", "## Comments", ""].join("\n")}\n`;
/** The first initiative item's ticket body below the header lines, `Part of #<n>` inserted where the GitHub backend writes it and the local store leaves it out. */
const R1_TICKET_LINES = (partOf) => [
	"Delivers: Pick the crash-report transport",
	"",
	"Roadmap status: planned",
	"",
	"Note: candidates are a hosted endpoint and a mailto address; compare what each reveals about a crash",
	"",
	...(partOf === undefined ? [] : [`Part of #${partOf}`, ""]),
	"---",
	"",
	"The transport decides how much crash context a report can carry, and every channel after it inherits that limit.",
];

test("local: init prints the kind, ensures no labels, and writes only the pointer", () => {
	const out = run(["init"], { cwd: repo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.deepEqual(lines(out.stdout), ["kind local", "labels ensured 0"]);
	assert.ok(!existsSync(path.join(repo, ".torus")), "init leaves the store untouched");
	assert.deepEqual(Object.keys(tree(repo)), [POINTER], "the pointer is the one file init writes");
});

test("local: init creates docs/agents/ with a pointer naming the local backend, and a rerun leaves it byte-identical", () => {
	const fresh = gitRepo();
	assert.ok(
		!existsSync(path.join(fresh, "docs")),
		"the repository starts without a docs directory",
	);
	const out = run(["init"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	const file = path.join(fresh, POINTER);
	assert.ok(
		statSync(path.join(fresh, "docs", "agents")).isDirectory(),
		"init creates docs/agents/",
	);
	const text = readFileSync(file, "utf8");
	assert.match(
		text,
		/^Kind `local`: committed markdown under `docs\/issues\/`\. Commit the directory with the work\.$/m,
	);
	assert.match(
		text,
		/^The store lives at `docs\/issues\/` \(`tracker\.issuesPath` in the torus config\): one directory per spec stem, committed with the work\./m,
	);
	assertPointerShape(text);

	const before = [text, statSync(file).mtimeMs];
	assert.deepEqual(run(["init"], { cwd: fresh }), out, "a second init prints the same lines");
	assert.deepEqual(
		[readFileSync(file, "utf8"), statSync(file).mtimeMs],
		before,
		"and leaves the pointer byte-identical",
	);
});

test("local: init writes the pointer with the configured store and initiative paths", () => {
	const fresh = gitRepo();
	mkdirSync(path.join(fresh, ".torus"));
	writeFileSync(
		path.join(fresh, ".torus", "config.json"),
		`${JSON.stringify({
			tracker: { issuesPath: "state/tickets" },
			initiatives: { path: "notes/initiatives" },
		})}\n`,
	);
	const out = run(["init"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	const text = readFileSync(path.join(fresh, POINTER), "utf8");
	assert.match(
		text,
		/^Kind `local`: committed markdown under `state\/tickets\/`\. Commit the directory with the work\.$/m,
	);
	assert.match(
		text,
		/^The store lives at `state\/tickets\/` \(`tracker\.issuesPath` in the torus config\): one directory per spec stem, committed with the work\./m,
	);
	assert.match(
		text,
		/`state\/tickets\/` \(`tracker\.issuesPath` in the torus config\): one directory per spec stem, committed with the work\. The initiative files live at `notes\/initiatives\/<slug>\.md` \(`initiatives\.path`\), committed with the work they direct\./,
	);
	assert.ok(!text.includes("docs/issues"), "no default path remains in the pointer");
	assertPointerShape(text);
});

test("init keeps a docs/agents/tracker.md that already exists, byte-identical", () => {
	const fresh = gitRepo();
	const file = path.join(fresh, POINTER);
	mkdirSync(path.dirname(file), { recursive: true });
	const mine = "# Tracker, our way\n\nAsk Dana before any triage.\n";
	writeFileSync(file, mine);
	const before = [readFileSync(file, "utf8"), statSync(file).mtimeMs];
	const out = run(["init"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.deepEqual(lines(out.stdout), ["kind local", "labels ensured 0"]);
	assert.deepEqual(
		[readFileSync(file, "utf8"), statSync(file).mtimeMs],
		before,
		"the hand-written pointer is not rewritten",
	);
});

test("init warns once on stderr and exits 0 when it cannot write the pointer", () => {
	const fresh = gitRepo();
	// A file where the pointer's directory belongs: no mkdir under it can succeed.
	writeFileSync(path.join(fresh, "docs"), "not a directory\n");
	const out = run(["init"], { cwd: fresh });
	assert.equal(out.status, 0, "the labels are in place, so init still succeeds");
	assert.deepEqual(lines(out.stdout), ["kind local", "labels ensured 0"]);
	assert.equal(lines(out.stderr).length, 1, out.stderr);
	assert.match(out.stderr, /^tracker: could not write docs\/agents\/tracker\.md: /);
	assert.equal(readFileSync(path.join(fresh, "docs"), "utf8"), "not a directory\n");
});

test("init warns once on stderr and exits 0 in a read-only repository", {
	skip: process.getuid?.() === 0 && "root writes through a read-only directory",
}, () => {
	const fresh = gitRepo();
	chmodSync(fresh, 0o500);
	try {
		const out = run(["init"], { cwd: fresh });
		assert.equal(out.status, 0);
		assert.deepEqual(lines(out.stdout), ["kind local", "labels ensured 0"]);
		assert.equal(lines(out.stderr).length, 1, out.stderr);
		assert.match(out.stderr, /^tracker: could not write docs\/agents\/tracker\.md: EACCES/);
		assert.ok(!existsSync(path.join(fresh, "docs")));
	} finally {
		chmodSync(fresh, 0o700);
	}
});

test("init refuses to write the pointer through a symlinked docs/agents, and nothing lands through the link", () => {
	const fresh = gitRepo();
	const outside = path.join(tmpDir("torus-tracker-cli-link-"), "agents");
	mkdirSync(outside);
	mkdirSync(path.join(fresh, "docs"));
	symlinkSync(outside, path.join(fresh, "docs", "agents"));
	const out = run(["init"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), ["kind local", "labels ensured 0"]);
	assert.equal(lines(out.stderr).length, 1, out.stderr);
	assert.match(out.stderr, /^tracker: could not write docs\/agents\/tracker\.md: /);
	assert.match(out.stderr, /symbolic link/);
	assert.equal(readdirSync(outside).length, 0, "nothing written through the link");
});

test("local: the retired publish-tickets verb and --plan flag run identically to publish-tasks --spec", () => {
	const fresh = gitRepo();
	const legacy = run(["publish-tickets", "--plan", FIXTURE], { cwd: fresh });
	assert.equal(legacy.status, 0, legacy.stderr);
	assert.deepEqual(lines(legacy.stdout), [
		"publish-spec tracker-plan -> #0",
		...[1, 2, 3, 4, 5].map((id) => `publish-task ${id} -> #${id}`),
	]);
	assert.match(
		readFileSync(path.join(fresh, "docs", "issues", STEM, "issue.md"), "utf8"),
		/^Spec: tracker-plan$/m,
	);
});

test("local: publish-spec then publish-tasks write the spec and one file per wave task", () => {
	const spec = run(["publish-spec", "--spec", FIXTURE], { cwd: repo });
	assert.equal(spec.status, 0, spec.stderr);
	assert.equal(spec.stdout, "publish-spec tracker-plan -> #0\n");
	assert.match(readFileSync(path.join(store, "issue.md"), "utf8"), /^Spec: tracker-plan$/m);

	const tickets = run(["publish-tasks", "--spec", FIXTURE], { cwd: repo });
	assert.equal(tickets.status, 0, tickets.stderr);
	assert.deepEqual(
		lines(tickets.stdout),
		[1, 2, 3, 4, 5].map((id) => `publish-task ${id} -> #${id}`),
	);
	const names = readdirSync(store).sort();
	assert.equal(names.length, 6, `spec plus five tickets, got ${names.join(", ")}`);
	assert.equal(names.at(-1), "issue.md");
	assert.deepEqual(
		names.slice(0, 5).map((name) => name.slice(0, 3)),
		["01-", "02-", "03-", "04-", "05-"],
	);
	const last = readFileSync(ticketFile(store, 5), "utf8");
	assert.match(last, /^Spec: tracker-plan$/m);
	assert.match(last, /^Task: 5$/m);
	assert.match(last, /^Wave: 2$/m);
	assert.match(last, /^Delivers: Surface gap reasons$/m);
	assert.match(last, /^Blocked by: #1, #2, #3$/m);
	assert.ok(!last.includes("F1."), "final verification tasks are never published");
});

test("local: frontier lists the open, unclaimed, unblocked tickets under their plan", () => {
	const named = run(["frontier", "--stem", STEM], { cwd: repo });
	assert.equal(named.status, 0, named.stderr);
	const expected =
		"tracker-plan:\n#1\t1\tWrite the shared fixture\n#2\t2\tParse the plan once\n#3\t3\tRender the tracker\n";
	assert.equal(named.stdout, expected);
	const bare = run(["frontier"], { cwd: repo });
	assert.equal(bare.status, 0, bare.stderr);
	assert.equal(bare.stdout, expected, "with no plan named, every plan is listed");
});

test("local: claim runs from an unrelated directory through --cwd and takes the ticket off the frontier", () => {
	const elsewhere = tmpDir("torus-tracker-cli-elsewhere-");
	const claimed = run(["claim", "--stem", STEM, "--task", "1", "--cwd", repo], { cwd: elsewhere });
	assert.equal(claimed.status, 0, claimed.stderr);
	assert.equal(claimed.stdout, "claim 1 -> #1\n");
	assert.match(readFileSync(ticketFile(store, 1), "utf8"), /^Assignee: \S+$/m);
	const frontier = run(["frontier", "--cwd", repo], { cwd: elsewhere });
	assert.equal(frontier.status, 0, frontier.stderr);
	assert.equal(
		frontier.stdout,
		"tracker-plan:\n#2\t2\tParse the plan once\n#3\t3\tRender the tracker\n",
	);
});

test("local: sync closes the done task, marks the gap, and changes nothing on a second run", () => {
	const first = run(["sync", "--spec", FIXTURE], { cwd: repo });
	assert.equal(first.status, 0, first.stderr);
	assert.equal(first.stdout, "close 4 -> #4\nblock 5 -> #5\n");
	const closed = readFileSync(ticketFile(store, 4), "utf8");
	assert.match(closed, /^Status: closed$/m);
	assert.ok(closed.includes(`- ${today()} Done: task 4 closed ${today()}`), closed);
	const gap = readFileSync(ticketFile(store, 5), "utf8");
	assert.match(gap, /^Status: gap$/m);
	assert.ok(gap.includes("Gap: fixture gap"), gap);
	assert.ok(
		!run(["frontier", "--stem", STEM], { cwd: repo }).stdout.includes("\t5\t"),
		"a gap ticket is never on the frontier",
	);

	const before = snapshot(store);
	const second = run(["sync", "--spec", FIXTURE], { cwd: repo });
	assert.equal(second.status, 0, second.stderr);
	assert.equal(second.stdout, "sync: no changes\n");
	assert.deepEqual(snapshot(store), before, "a sync with nothing to change rewrites no file");
});

test("local: a second publish-tasks finds every ticket and writes nothing", () => {
	const before = snapshot(store);
	const out = run(["publish-tasks", "--spec", FIXTURE], { cwd: repo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stdout, "");
	assert.deepEqual(snapshot(store), before);
});

test("local: frontier on an empty store says so", () => {
	const fresh = gitRepo();
	const out = run(["frontier"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stdout, "frontier: none\n");
});

test("local: edge makes one ticket wait on another and closing the blocker frees it", () => {
	const edge = run(["edge", "--stem", STEM, "--task", "3", "--blocked-by", "2"], { cwd: repo });
	assert.equal(edge.status, 0, edge.stderr);
	assert.equal(edge.stdout, "edge 3 -> #3\n");
	assert.match(readFileSync(ticketFile(store, 3), "utf8"), /^Blocked by: #2$/m);

	const evidence = path.join(tmpDir("torus-tracker-cli-evidence-"), "done.txt");
	writeFileSync(evidence, "npm test: 1709 pass\n");
	const closed = run(["close", "--stem", STEM, "--task", "2", "--evidence-file", evidence], {
		cwd: repo,
	});
	assert.equal(closed.status, 0, closed.stderr);
	assert.equal(closed.stdout, "close 2 -> #2\n");
	const ticket = readFileSync(ticketFile(store, 2), "utf8");
	assert.match(ticket, /^Status: closed$/m);
	assert.ok(ticket.includes(`- ${today()} Done: task 2 closed ${today()}`), ticket);
	assert.ok(ticket.includes("\n  ```text\n  npm test: 1709 pass\n  ```\n"), ticket);

	const frontier = run(["frontier", "--stem", STEM], { cwd: repo });
	assert.equal(frontier.stdout, "tracker-plan:\n#3\t3\tRender the tracker\n");
});

test("local: close with a missing evidence file fails naming it and closes nothing", () => {
	const missing = path.join(repo, "missing-evidence.txt");
	const out = run(["close", "--stem", STEM, "--task", "3", "--evidence-file", missing], {
		cwd: repo,
	});
	assert.equal(out.status, 1);
	assert.equal(
		out.stderr,
		`tracker: evidence file ${missing} could not be read: ENOENT: no such file or directory, open '${missing}'\n`,
	);
	assert.match(readFileSync(ticketFile(store, 3), "utf8"), /^Status: open$/m);
});

test("local: block marks a ticket a gap with its reason", () => {
	const out = run(["block", "--stem", STEM, "--task", "1", "--reason", "manual"], { cwd: repo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stdout, "block 1 -> #1\n");
	const ticket = readFileSync(ticketFile(store, 1), "utf8");
	assert.match(ticket, /^Status: gap$/m);
	assert.ok(ticket.includes("Gap: manual"), ticket);
});

test("local: a task the tracker never published exits 1 naming it, for --blocked-by too", () => {
	const out = run(["edge", "--stem", STEM, "--task", "3", "--blocked-by", "9"], { cwd: repo });
	assert.equal(out.status, 1);
	assert.equal(out.stderr, "tracker: task 9 is not published; run publish-tasks\n");
});

test("local: a ticket file is the header lines plus the body without its own header block, Change loses its line numbers while References keeps them, and Files, References, and Executor ride along", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	const published = run(["publish-tasks", "--spec", FIXTURE], { cwd: fresh });
	assert.equal(published.status, 0, published.stderr);
	const header = `Spec: ${STEM}\nTask: 2\nWave: 1\nStatus: open\nAssignee:\nState: ready-for-agent`;
	assert.equal(
		readFileSync(ticketFile(dir, 2), "utf8"),
		`${header}\n\n${localBody("2")}\n## Comments\n\n`,
	);
	const body = taskIssueBody(fixtureTask("2"), STEM);
	for (const key of ["Files", "References", "Executor"]) {
		assert.ok(body.includes(`## ${key}\n`), `task 2's body misses ${key}`);
	}
	const changeSection = body.split("## Change\n\n")[1].split("\n\n")[0];
	assert.ok(!changeSection.includes(":28"), "task 2's Change loses its :28 suffix");
	assert.match(body, /## References\n\n[^\n]*:103-149/, "References keeps its line pointers");
	const bulleted = readFileSync(ticketFile(dir, 3), "utf8");
	assert.match(bulleted, /^## QA\n\nHappy path/m);
	for (const key of ["Files", "References", "Executor"]) {
		assert.ok(bulleted.includes(`## ${key}\n`), `task 3's file misses ${key}`);
	}
});

test("local: publish-tasks on a plan that gained a wave publishes only the new tickets, blocked by the wave before", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	const first = run(["publish-tasks", "--spec", waveOnePlan()], { cwd: fresh });
	assert.equal(first.status, 0, first.stderr);
	assert.deepEqual(lines(first.stdout), [
		`publish-spec ${STEM} -> #0`,
		...[1, 2, 3].map((id) => `publish-task ${id} -> #${id}`),
	]);
	const second = run(["publish-tasks", "--spec", FIXTURE], { cwd: fresh });
	assert.equal(second.status, 0, second.stderr);
	assert.deepEqual(lines(second.stdout), ["publish-task 4 -> #4", "publish-task 5 -> #5"]);
	assert.match(readFileSync(ticketFile(dir, 4), "utf8"), /^Blocked by: #1, #2, #3$/m);
	assert.equal(
		run(["frontier", "--stem", STEM], { cwd: fresh }).stdout,
		"tracker-plan:\n#1\t1\tWrite the shared fixture\n#2\t2\tParse the plan once\n#3\t3\tRender the tracker\n",
	);
});

test("local: a task whose row names another task of its own wave publishes blocked by that ticket", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	const out = run(["publish-tasks", "--spec", rowBlockersPlan([[null, "1"]])], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), [
		`publish-spec ${STEM} -> #0`,
		"publish-task 1 -> #1",
		"publish-task 2 -> #2",
	]);
	const second = readFileSync(ticketFile(dir, 2), "utf8");
	assert.match(second, /^Blocked by: #1$/m);
	assert.ok(!second.includes("## Blocked by"), "the row's line is an edge, never a body section");
	assert.equal(
		run(["frontier", "--stem", STEM], { cwd: fresh }).stdout,
		"tracker-plan:\n#1\t1\tTask 1\n",
	);
});

test("local: a task naming a task of an earlier wave publishes blocked by it once, beside the rest of the wave before", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	const plan = rowBlockersPlan([[null, null], ["2", null], ["1"]]);
	const out = run(["publish-tasks", "--spec", plan], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.match(readFileSync(ticketFile(dir, 3), "utf8"), /^Blocked by: #1, #2$/m);
	assert.match(readFileSync(ticketFile(dir, 4), "utf8"), /^Blocked by: #1, #2$/m);
	assert.match(readFileSync(ticketFile(dir, 5), "utf8"), /^Blocked by: #1, #3, #4$/m);
});

test("local: a named task of the wave before counts once toward the 50 blockers a ticket may carry", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	const plan = rowBlockersPlan([[null], Array(50).fill(null), ["2"]]);
	const out = run(["publish-tasks", "--spec", plan], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	const named = Array.from({ length: 50 }, (_, index) => `#${index + 2}`).join(", ");
	assert.ok(readFileSync(ticketFile(dir, 52), "utf8").includes(`\nBlocked by: ${named}\n`));
});

test("local: a re-publish reuses the tickets, restates a named edge the tracker lost, and removes no edge", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	const plan = rowBlockersPlan([[null, "1", null]]);
	const first = run(["publish-tasks", "--spec", plan], { cwd: fresh });
	assert.equal(first.status, 0, first.stderr);
	// The store loses the named edge, and gains one the plan never wrote.
	const file = ticketFile(dir, 2);
	writeFileSync(file, readFileSync(file, "utf8").replace("\n\nBlocked by: #1\n", "\n"));
	const extra = run(["edge", "--stem", STEM, "--task", "3", "--blocked-by", "1"], { cwd: fresh });
	assert.equal(extra.status, 0, extra.stderr);
	const rerun = run(["publish-tasks", "--spec", plan], { cwd: fresh });
	assert.equal(rerun.status, 0, rerun.stderr);
	assert.deepEqual(lines(rerun.stdout), ["edge 2 -> #2"]);
	assert.match(readFileSync(file, "utf8"), /^Blocked by: #1$/m);
	assert.match(readFileSync(ticketFile(dir, 3), "utf8"), /^Blocked by: #1$/m);
});

test("local: after sync a gap ticket stays off the frontier even with every blocker closed", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	const published = run(["publish-tasks", "--spec", FIXTURE], { cwd: fresh });
	assert.equal(published.status, 0, published.stderr);
	for (const id of [1, 2, 3]) {
		const closed = run(["close", "--stem", STEM, "--task", id], { cwd: fresh });
		assert.equal(closed.status, 0, closed.stderr);
	}
	const before = run(["frontier", "--stem", STEM], { cwd: fresh });
	assert.equal(
		before.stdout,
		"tracker-plan:\n#4\t4\tSync checkbox state\n#5\t5\tSurface gap reasons\n",
	);
	const synced = run(["sync", "--spec", FIXTURE], { cwd: fresh });
	assert.equal(synced.status, 0, synced.stderr);
	assert.equal(synced.stdout, "close 4 -> #4\nblock 5 -> #5\n");
	assert.match(readFileSync(ticketFile(dir, 5), "utf8"), /^Status: gap$/m);
	assert.equal(run(["frontier", "--stem", STEM], { cwd: fresh }).stdout, "frontier: none\n");
});

test("local: sync records a gap reason written as a nested bullet", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	const plan = planFile(
		FIXTURE_TEXT.replace("  blocked by: fixture gap", "  - blocked by: fixture gap, bulleted"),
	);
	const published = run(["publish-tasks", "--spec", plan], { cwd: fresh });
	assert.equal(published.status, 0, published.stderr);
	const synced = run(["sync", "--spec", plan], { cwd: fresh });
	assert.equal(synced.status, 0, synced.stderr);
	assert.equal(synced.stdout, "close 4 -> #4\nblock 5 -> #5\n");
	assert.ok(readFileSync(ticketFile(dir, 5), "utf8").includes("Gap: fixture gap, bulleted"));
});

test("local: sync resolves every row before the first write, so a missing ticket leaves the rest untouched", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	const published = run(["publish-tasks", "--spec", FIXTURE], { cwd: fresh });
	assert.equal(published.status, 0, published.stderr);
	rmSync(ticketFile(dir, 5));
	const out = run(["sync", "--spec", FIXTURE], { cwd: fresh });
	assert.equal(out.status, 1);
	assert.equal(out.stderr, "tracker: task 5 is not published; run publish-tasks\n");
	assert.equal(out.stdout, "");
	assert.match(readFileSync(ticketFile(dir, 4), "utf8"), /^Status: open$/m);
});

test("local: claim names the repository's git user.name, else $USER, else unknown", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	git(fresh, "config", "user.name", "Ada Lovelace");
	const published = run(["publish-tasks", "--spec", FIXTURE], { cwd: fresh });
	assert.equal(published.status, 0, published.stderr);
	const assignee = (task, env = {}) => {
		const out = run(["claim", "--stem", STEM, "--task", task], { cwd: fresh, env });
		assert.equal(out.status, 0, out.stderr);
		return /^Assignee: (.*)$/m.exec(readFileSync(ticketFile(dir, Number(task)), "utf8"))?.[1];
	};
	assert.equal(assignee("1"), "Ada Lovelace");
	git(fresh, "config", "--unset", "user.name");
	const empty = path.join(tmpDir("torus-tracker-cli-gitconfig-"), "empty");
	writeFileSync(empty, "");
	const noOtherConfig = { GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: "1" };
	assert.equal(assignee("2", { ...noOtherConfig, USER: "whoever" }), "whoever");
	assert.equal(assignee("3", { ...noOtherConfig, USER: undefined }), "unknown");
});

// ---- triage: state and brief (local) ----

test("local: state sets the State and Category header lines and prints one line per applied label", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	assert.equal(run(["publish-tasks", "--spec", FIXTURE], { cwd: fresh }).status, 0);
	// publish-tasks opens ticket 1 ready-for-agent, so the move needs --force.
	const out = run(
		[
			"state",
			"--stem",
			STEM,
			"--task",
			"1",
			"--state",
			"needs-triage",
			"--category",
			"bug",
			"--force",
		],
		{ cwd: fresh },
	);
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.equal(out.stdout, "state 1 -> needs-triage\nstate 1 -> bug\n");
	const file = readFileSync(ticketFile(dir, 1), "utf8");
	assert.match(file, /^State: needs-triage$/m);
	assert.match(file, /^Category: bug$/m);

	// A second run replaces the State line in place and leaves the Category one;
	// without --force the run would be refused, the ticket carrying needs-triage.
	const again = run(
		["state", "--stem", STEM, "--task", "1", "--state", "ready-for-agent", "--force"],
		{
			cwd: fresh,
		},
	);
	assert.equal(again.status, 0, again.stderr);
	assert.equal(again.stdout, "state 1 -> ready-for-agent\n");
	const after = readFileSync(ticketFile(dir, 1), "utf8");
	assert.equal(after.split("\n").filter((line) => line.startsWith("State:")).length, 1);
	assert.ok(after.includes("\nState: ready-for-agent\n"), after);
	assert.ok(after.includes("\nCategory: bug\n"), after);
});

test("local: state without --force refuses a ticket that already carries another state label, naming it, and --force replaces it", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	assert.equal(run(["publish-tasks", "--spec", FIXTURE], { cwd: fresh }).status, 0);

	// publish-tasks opens ticket 1 ready-for-agent: the move to needs-info is
	// refused, the label in the way is named, and the file keeps it.
	const refused = run(["state", "--stem", STEM, "--task", "1", "--state", "needs-info"], {
		cwd: fresh,
	});
	assert.equal(refused.status, 2);
	assert.equal(refused.stdout, "");
	assert.equal(
		refused.stderr,
		"tracker: issue #1 already carries ready-for-agent — pass --force to replace it\n",
	);
	assert.match(readFileSync(ticketFile(dir, 1), "utf8"), /^State: ready-for-agent$/m);

	// --force is the escape hatch: the same move applies.
	const forced = run(["state", "--stem", STEM, "--task", "1", "--state", "needs-info", "--force"], {
		cwd: fresh,
	});
	assert.equal(forced.status, 0, forced.stderr);
	assert.equal(forced.stdout, "state 1 -> needs-info\n");
	assert.match(readFileSync(ticketFile(dir, 1), "utf8"), /^State: needs-info$/m);

	// A group the change leaves alone never refuses: the Category line is new.
	const category = run(
		["state", "--stem", STEM, "--task", "1", "--state", "needs-info", "--category", "bug"],
		{
			cwd: fresh,
		},
	);
	assert.equal(category.status, 0, category.stderr);
	assert.equal(category.stdout, "state 1 -> needs-info\nstate 1 -> bug\n");
});

test("local: attention splits the triage buckets oldest first, flags the two-state conflict, and --age keeps only the old", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	mkdirSync(dir, { recursive: true });
	const daysAgo = (n) => new Date(Date.now() - n * 86400000);
	const write = (name, header, delivers) =>
		writeFileSync(path.join(dir, name), `${header}\n\nDelivers: ${delivers}\n`);
	write(
		"01-old-report.md",
		"Spec: tracker-plan\nTask: 1\nWave: 1\nStatus: open",
		"Old unlabeled report",
	);
	write(
		"02-crash.md",
		"Spec: tracker-plan\nTask: 2\nWave: 1\nState: needs-triage\nStatus: open",
		"Crash on save",
	);
	write(
		"03-offline.md",
		"Spec: tracker-plan\nTask: 3\nWave: 1\nState: needs-info\nStatus: open",
		"Fails offline",
	);
	write(
		"04-published.md",
		"Spec: tracker-plan\nTask: 4\nWave: 1\nLabels: torus:ticket\nState: ready-for-agent\nStatus: open",
		"Published work",
	);
	write(
		"05-two-states.md",
		"Spec: tracker-plan\nTask: 5\nWave: 1\nState: needs-triage\nLabels: needs-info\nStatus: open",
		"Two states",
	);
	write(
		"06-closed.md",
		"Spec: tracker-plan\nTask: 6\nWave: 1\nState: needs-triage\nStatus: closed",
		"Already closed",
	);
	const ages = {
		"01-old-report.md": 40,
		"02-crash.md": 1,
		"03-offline.md": 2,
		"04-published.md": 1,
		"05-two-states.md": 25,
		"06-closed.md": 1,
	};
	for (const [name, days] of Object.entries(ages)) {
		const when = daysAgo(days);
		utimesSync(path.join(dir, name), when, when);
	}

	// The local backend cannot derive reporter activity, so the needs-info
	// issue lands in no bucket; the closed file stays out; the published
	// ticket's ready-for-agent state and kind label keep it out too.
	const out = run(["attention"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), [
		"unlabeled (1):",
		"#1\t[issue]\t40d\tOld unlabeled report",
		"needs-triage (1):",
		"#2\t[issue]\t1d\tCrash on save\tneeds-triage",
		"conflicts (1):",
		"#5\t[issue]\t25d\tTwo states\tneeds-triage + needs-info",
	]);

	// --age 30 keeps the 40-day-old unlabeled issue and drops the 1-day-old
	// needs-triage one and the 25-day-old conflict.
	const aged = run(["attention", "--age", "30"], { cwd: fresh });
	assert.equal(aged.status, 0, aged.stderr);
	assert.deepEqual(lines(aged.stdout), [
		"unlabeled (1):",
		"#1\t[issue]\t40d\tOld unlabeled report",
	]);

	const bad = run(["attention", "--age", "nope"], { cwd: fresh });
	assert.equal(bad.status, 2);
	assert.equal(
		bad.stderr,
		"usage: publish attention [--age <days>] [--cwd <dir>] (--age <days> must be a whole number of days)\n",
	);
});

test("local: attention on an empty store says so", () => {
	const fresh = gitRepo();
	const out = run(["attention"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stdout, "attention: none\n");
});

test("local: brief posts the disclaimer, a blank line, and the file verbatim as one comment", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	assert.equal(run(["publish-tasks", "--spec", FIXTURE], { cwd: fresh }).status, 0);
	const evidence = path.join(tmpDir("torus-tracker-cli-brief-"), "triage.md");
	writeFileSync(evidence, "Stale build; asked for a fresh log.\n");
	const out = run(["brief", "--stem", STEM, "--task", "2", "--evidence-file", evidence], {
		cwd: fresh,
	});
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.equal(out.stdout, "brief 2\n", "the local comment holds no id of its own");
	assert.ok(
		readFileSync(ticketFile(dir, 2), "utf8").endsWith(
			`\n\n## Comments\n\n- ${today()} > *This was generated by AI during triage.*\n\n  Stale build; asked for a fresh log.\n`,
		),
	);
});

// ---- an initiative projection (local) ----

test("local: publish-decisions publishes the spec under the decision label and one labelled ticket per planned or in-flight item, wired by Depends", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", ROADMAP_STEM);
	const out = run(["publish-decisions", "--roadmap", ROADMAP], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.deepEqual(lines(out.stdout), FIRST_PUBLISH);
	const names = readdirSync(dir).sort();
	assert.equal(names.length, 5, `the spec and four tickets, got ${names.join(", ")}`);
	assert.equal(names.at(-1), "issue.md");
	assert.deepEqual(
		names.slice(0, 4).map((name) => name.slice(0, 3)),
		["01-", "02-", "03-", "04-"],
		"the four open items in file order; R5 to R8 are deferred, done, or dropped and never published",
	);
	assert.equal(readFileSync(path.join(dir, "issue.md"), "utf8"), ROADMAP_SPEC_FILE);
	const file = (ref) => readFileSync(ticketFile(dir, ref), "utf8");
	assert.equal(
		file(1),
		`${decisionHeader("R1", "torus:decision, torus:decision/research")}\n\n${decisionBody(R1_TICKET_LINES())}`,
	);
	assert.equal(
		file(2),
		`${decisionHeader("R2", "torus:decision, torus:decision/grilling")}\n\n${decisionBody([
			"Delivers: Grill the maintainers on update-prompt behavior",
			"",
			"Roadmap status: planned",
			"",
			"Blocked by: #1",
		])}`,
	);
	assert.equal(
		file(3),
		`${decisionHeader("R3", "torus:decision, torus:decision/task")}\n\n${decisionBody([
			"Delivers: Ship the auto-update channel behind a flag",
			"",
			"Roadmap status: planned",
			"",
			"Blocked by: #2, #4",
		])}`,
	);
	// R4 depends on R6 and R7, both done and never published: finished work blocks nothing.
	assert.equal(
		file(4),
		`${decisionHeader("R4", "torus:decision, torus:decision/prototype")}\n\n${decisionBody([
			"Delivers: Generate the release feed from the manifest",
			"",
			"Roadmap status: in-flight",
		])}`,
	);

	assert.equal(
		run(["frontier", "--stem", ROADMAP_STEM], { cwd: fresh }).stdout,
		"initiative-sample:\n#1\tR1\tPick the crash-report transport\n#4\tR4\tGenerate the release feed from the manifest\n",
	);
	const before = snapshot(dir);
	const second = run(["publish-decisions", "--roadmap", ROADMAP], { cwd: fresh });
	assert.equal(second.status, 0, second.stderr);
	assert.equal(
		second.stdout,
		"",
		"a second run reuses every ticket, restates no edge, and prints nothing",
	);
	assert.equal(second.stderr, "");
	assert.deepEqual(snapshot(dir), before, "and rewrites no file");

	// The stem is a claim surface like a plan's: every ticket carries its Plan line.
	assert.equal(
		run(["claim", "--stem", ROADMAP_STEM, "--task", "R1"], { cwd: fresh }).stdout,
		"claim R1 -> #1\n",
	);
	assert.match(file(1), /^Assignee: \S+$/m);
	assert.equal(
		run(["frontier", "--stem", ROADMAP_STEM], { cwd: fresh }).stdout,
		"initiative-sample:\n#4\tR4\tGenerate the release feed from the manifest\n",
	);
	assert.equal(
		run(["close", "--stem", ROADMAP_STEM, "--task", "R1"], { cwd: fresh }).stdout,
		"close R1 -> #1\n",
	);
	assert.equal(
		run(["frontier", "--stem", ROADMAP_STEM], { cwd: fresh }).stdout,
		"initiative-sample:\n#2\tR2\tGrill the maintainers on update-prompt behavior\n#4\tR4\tGenerate the release feed from the manifest\n",
		"closing the blocker frees R2; R3 still waits on R2 and R4",
	);
});

test("local: a rerun closes the ticket of an item that left the open statuses, refreshes the spec's map, and the next run prints nothing", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", ROADMAP_STEM);
	assert.equal(run(["publish-decisions", "--roadmap", ROADMAP], { cwd: fresh }).status, 0);
	const specBefore = readFileSync(path.join(dir, "issue.md"), "utf8");
	const second = run(["publish-decisions", "--roadmap", roadmapFile(R2_DONE)], { cwd: fresh });
	assert.equal(second.status, 0, second.stderr);
	assert.deepEqual(lines(second.stdout), [`map ${ROADMAP_STEM} -> #0`, "close R2 -> #2"]);
	const r2 = readFileSync(ticketFile(dir, 2), "utf8");
	assert.match(r2, /^Status: closed$/m);
	assert.ok(
		r2.endsWith(`\n\n## Comments\n\n- ${today()} Done: decision R2 closed (done) ${today()}\n`),
		r2,
	);
	assert.equal(
		readFileSync(path.join(dir, "issue.md"), "utf8"),
		roadmapSpecFile(R2_DONE_SPEC_BODY),
		"the spec is reused and its map refreshed: R2 left the Next lane",
	);
	assert.ok(
		specBefore !== roadmapSpecFile(R2_DONE_SPEC_BODY),
		"the refresh was a real rewrite of a stale map",
	);
	assert.match(readFileSync(ticketFile(dir, 3), "utf8"), /^Status: open$/m, "R3 is untouched");

	const before = snapshot(dir);
	const third = run(["publish-decisions", "--roadmap", roadmapFile(R2_DONE)], { cwd: fresh });
	assert.equal(third.status, 0, third.stderr);
	assert.equal(third.stdout, "", "the closed ticket stays closed and the map is current");
	assert.deepEqual(snapshot(dir), before);
});

test("local: a rerun after the lanes moved refreshes the spec's map with exactly one map line", () => {
	const fresh = gitRepo();
	assert.equal(run(["publish-decisions", "--roadmap", ROADMAP], { cwd: fresh }).status, 0);
	const out = run(["publish-decisions", "--roadmap", roadmapFile(NEXT_SWAPPED)], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), [`map ${ROADMAP_STEM} -> #0`], "one map line, nothing else");
	assert.equal(
		readFileSync(path.join(fresh, "docs", "issues", ROADMAP_STEM, "issue.md"), "utf8"),
		roadmapSpecFile(NEXT_SWAPPED_SPEC_BODY),
	);
});

test("local: an unchanged rerun prints no spec or map line and rewrites nothing", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", ROADMAP_STEM);
	const first = run(["publish-decisions", "--roadmap", ROADMAP], { cwd: fresh });
	assert.equal(first.status, 0, first.stderr);
	const before = snapshot(dir);
	const again = run(["publish-decisions", "--roadmap", ROADMAP], { cwd: fresh });
	assert.equal(again.status, 0, again.stderr);
	assert.equal(again.stdout, "", "the map is already current: no publish-spec line, no map line");
	assert.equal(again.stderr, "");
	assert.deepEqual(snapshot(dir), before);
});

test("local: publish-decisions resolves --roadmap against the invoking directory, never against --cwd", () => {
	const fresh = gitRepo();
	const elsewhere = tmpDir("torus-tracker-cli-elsewhere-");
	const relative = path.join("docs", `${ROADMAP_STEM}.md`);
	mkdirSync(path.join(elsewhere, "docs"));
	writeFileSync(path.join(elsewhere, relative), SAMPLE_TEXT);
	const out = run(["publish-decisions", "--roadmap", relative, "--cwd", fresh], { cwd: elsewhere });
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(
		lines(out.stdout),
		FIRST_PUBLISH,
		"a full first publish into the repository --cwd names",
	);
	assert.equal(
		readFileSync(path.join(fresh, "docs", "issues", ROADMAP_STEM, "issue.md"), "utf8"),
		ROADMAP_SPEC_FILE,
	);
	assert.ok(!existsSync(path.join(elsewhere, ".torus")), "the invoking directory gains no store");
});

// ---- failures ----

test("failure: sync before publish-tasks exits 1 on the first finished task with no ticket", () => {
	const fresh = gitRepo();
	const out = run(["sync", "--spec", FIXTURE], { cwd: fresh });
	assert.equal(out.status, 1);
	assert.equal(out.stderr, "tracker: task 4 is not published; run publish-tasks\n");
	assert.equal(out.stdout, "");
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");
});

test("failure: close with neither --spec nor --stem exits 2 with a usage hint naming them", () => {
	const out = run(["close", "--task", "1"], { cwd: repo });
	assert.equal(out.status, 2);
	assert.equal(out.stdout, "");
	assert.match(
		out.stderr,
		/^usage: publish close .*\(--spec <file> or --stem <name> is missing\)\n$/,
	);
});

test("failure: an unknown subcommand exits 2", () => {
	const out = run(["bogus"], { cwd: repo });
	assert.equal(out.status, 2);
	assert.match(out.stderr, /^tracker: unknown command "bogus"\n/);
});

test("failure: a flag parseArgs refuses exits 2 with its message", () => {
	const out = run(["init", "--nope"], { cwd: repo });
	assert.equal(out.status, 2);
	assert.match(out.stderr, /^tracker: Unknown option '--nope'\./);
});

test("failure: TORUS_TRACKER_SPACING_MS that is not a whole number of milliseconds exits 2 before any gh call", () => {
	const dir = gitRepo(`https://github.com/${GH_REPO}.git`);
	const log = path.join(tmpDir("torus-tracker-cli-gh-refused-"), "gh-calls.log");
	const out = run(["init"], {
		cwd: dir,
		env: ghEnv({ GH_SHIM_LOG: log, TORUS_TRACKER_SPACING_MS: "1.5" }),
	});
	assert.equal(out.status, 2);
	assert.equal(out.stdout, "");
	assert.match(
		out.stderr,
		/^tracker: TORUS_TRACKER_SPACING_MS must be a whole number of milliseconds, 0 or more; got "1\.5"\n$/,
	);
	assert.deepEqual(ghCalls(log), []);
});

test("failure: a plan without its Stopping condition fails the lint and nothing is written", () => {
	const fresh = gitRepo();
	const plan = path.join(tmpDir("torus-tracker-cli-plan-"), "tracker-plan.md");
	writeFileSync(plan, readFileSync(FIXTURE, "utf8").replace("## Stopping condition\n", ""));
	const out = run(["publish-spec", "--spec", plan], { cwd: fresh });
	assert.equal(out.status, 2);
	assert.equal(out.stderr, `${plan}:0: no Stopping condition section\n`);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");
});

test("failure: a published key that points into the plan fails publish-spec and publish-tasks with exit 2 at the task's row, before any write", () => {
	const fresh = gitRepo();
	const plan = path.join(tmpDir("torus-tracker-cli-plan-"), "tracker-plan.md");
	const pointing = readFileSync(FIXTURE, "utf8").replace(
		"  Change: Make the import at extensions/work/index.ts:28 pull the one parser and keep the task wrapper thin.",
		"  Change: Make the import as the Target block under `## Edit text`, task 2.",
	);
	writeFileSync(plan, pointing);
	for (const command of ["publish-spec", "publish-tasks"]) {
		const out = run([command, "--spec", plan], { cwd: fresh });
		assert.equal(out.status, 2, command);
		assert.equal(out.stdout, "", command);
		assert.equal(
			out.stderr,
			`${plan}:${lineOf("- [ ] 2. Parse the plan once", pointing)}: Change names a plan section (\`## Edit text\`); the tracker publishes no plan file, so carry the text in the key or move the pointer to References\n`,
			command,
		);
		assert.ok(!existsSync(path.join(fresh, ".torus")), `${command} writes nothing`);
	}
});

test("failure: a prose wall in a published key fails both publish commands with exit 2, before any write", () => {
	const fresh = gitRepo();
	const plan = path.join(tmpDir("torus-tracker-cli-plan-"), "tracker-plan.md");
	const wall = Array.from({ length: 61 }, (_, i) => `word${i}`).join(" ");
	const walled = readFileSync(FIXTURE, "utf8").replace(
		"  Change: Add the spec every tracker test reads, shaped by the parser at extensions/specgrammar.ts:103-149.",
		`  Change: ${wall}.`,
	);
	writeFileSync(plan, walled);
	for (const command of ["publish-spec", "publish-tasks"]) {
		const out = run([command, "--spec", plan], { cwd: fresh });
		assert.equal(out.status, 2, command);
		assert.equal(out.stdout, "", command);
		assert.equal(
			out.stderr,
			`${plan}:${lineOf("- [ ] 1. Write the shared fixture", walled)}: Change reads as a prose wall (61 words in one paragraph); write the value as bullets, one claim per bullet\n`,
			command,
		);
		assert.ok(!existsSync(path.join(fresh, ".torus")), `${command} writes nothing`);
	}
});

test("failure: a private filesystem path in a published key fails both publish commands with exit 2, before any write", () => {
	const fresh = gitRepo();
	const plan = path.join(tmpDir("torus-tracker-cli-plan-"), "tracker-plan.md");
	const tilde = readFileSync(FIXTURE, "utf8").replace(
		"  Change: Add the spec every tracker test reads, shaped by the parser at extensions/specgrammar.ts:103-149.",
		"  Change: Read the fixture; the report lands at ~/.torus/work/tracker-plan.ledger.jsonl.",
	);
	writeFileSync(plan, tilde);
	for (const command of ["publish-spec", "publish-tasks"]) {
		const out = run([command, "--spec", plan], { cwd: fresh });
		assert.equal(out.status, 2, command);
		assert.equal(out.stdout, "", command);
		assert.equal(
			out.stderr,
			`${plan}:${lineOf("- [ ] 1. Write the shared fixture", tilde)}: Change carries a state directory under the home (\`~/.torus\`); the tracker is public, so write the reference repository-relative\n`,
			command,
		);
		assert.ok(!existsSync(path.join(fresh, ".torus")), `${command} writes nothing`);
	}
});

test("failure: a private filesystem path in a spec section fails publish-spec at the section's plan line, before any write", () => {
	const fresh = gitRepo();
	const plan = path.join(tmpDir("torus-tracker-cli-plan-"), "tracker-plan.md");
	const home = homedir();
	const leaking = readFileSync(FIXTURE, "utf8").replace(
		"- Plain markdown outside the ideal-state table: no code fences, no links.",
		`- Plain markdown outside the ideal-state table: no code fences, no links. The fixture lives at ${home}/tracker-fixture.`,
	);
	writeFileSync(plan, leaking);
	const out = run(["publish-spec", "--spec", plan], { cwd: fresh });
	assert.equal(out.status, 2);
	assert.equal(out.stdout, "");
	assert.equal(
		out.stderr,
		`${plan}:${lineOf("- Plain markdown outside the ideal-state table", leaking)}: Constraints carries a path under the authoring home (\`${home}\`); the tracker is public, so write the reference repository-relative\n`,
	);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");
});

test("failure: a plan with a repeated task id is refused before any write", () => {
	const fresh = gitRepo();
	const plan = path.join(tmpDir("torus-tracker-cli-plan-"), "tracker-plan.md");
	const duplicate = "- [ ] 2. Duplicate row\n  Acceptance: never reached\n";
	const source = readFileSync(FIXTURE, "utf8").replace(
		"- [ ] 3. Render the tracker",
		`${duplicate}- [ ] 3. Render the tracker`,
	);
	writeFileSync(plan, source);
	const out = run(["publish-tasks", "--spec", plan], { cwd: fresh });
	assert.equal(out.status, 2);
	assert.equal(
		out.stderr,
		`${plan}:${lineOf("- [ ] 2. Duplicate row", source)}: task id appears more than once: 2\n`,
	);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");
});

test("failure: a missing plan file exits 1 naming it", () => {
	const plan = path.join(repo, "no-such-plan.md");
	const out = run(["publish-tasks", "--spec", plan], { cwd: repo });
	assert.equal(out.status, 1);
	assert.match(out.stderr, /^tracker: spec file .*no-such-plan\.md could not be read: ENOENT/);
});

test("failure: publish-decisions without --roadmap exits 2 with the usage hint, and a missing roadmap file exits 1 naming it", () => {
	const usage = run(["publish-decisions"], { cwd: repo });
	assert.equal(usage.status, 2);
	assert.equal(
		usage.stderr,
		"usage: publish publish-decisions --roadmap <file> [--cwd <dir>] (--roadmap <file> is missing)\n",
	);
	const missing = run(["publish-decisions", "--roadmap", "no-such-roadmap.md"], { cwd: repo });
	assert.equal(missing.status, 1);
	assert.match(
		missing.stderr,
		/^tracker: roadmap file no-such-roadmap\.md could not be read: ENOENT/,
	);
	assert.equal(missing.stdout, "");
});

test("failure: an initiative with violations exits 2 as one error of one <file>:<line>: <message> line per violation, the file resolved against the invoking directory", () => {
	const fresh = gitRepo();
	const one = roadmapVariant(["- Next: R2, R3", "- Next: R9, R3"]);
	const file = roadmapFile(one);
	// Invoked next to a relative path, with the repository elsewhere: R9 is
	// unknown, and R2, whose lane place it took, is now absent.
	const first = run(["publish-decisions", "--roadmap", `${ROADMAP_STEM}.md`, "--cwd", fresh], {
		cwd: path.dirname(file),
	});
	assert.equal(first.status, 2);
	assert.equal(first.stdout, "");
	assert.equal(
		first.stderr,
		`tracker: ${file}:${lineOf("- R2.", one)}: item R2 planned but absent from Now/Next/Later\n${file}:${lineOf("- Next: R9", one)}: Next list references unknown item R9\n`,
	);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");

	const two = roadmapVariant(["- Now: R1, R4", "- Now: R1"], ["- Next: R2, R3", "- Next: R2"]);
	const secondFile = roadmapFile(two);
	const second = run(["publish-decisions", "--roadmap", secondFile], { cwd: fresh });
	assert.equal(second.status, 2);
	assert.equal(
		second.stderr,
		`tracker: ${secondFile}:${lineOf("- R3.", two)}: item R3 planned but absent from Now/Next/Later\n${secondFile}:${lineOf("- R4.", two)}: item R4 in-flight but absent from Now/Next/Later\n`,
		"one tracker: line, then one line per violation",
	);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");
});

test("failure: publish-decisions refuses a stem that names a published plan, exit 2, and writes nothing", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", ROADMAP_STEM);
	const plan = path.join(tmpDir("torus-tracker-cli-plan-"), `${ROADMAP_STEM}.md`);
	writeFileSync(plan, FIXTURE_TEXT);
	assert.equal(run(["publish-tasks", "--spec", plan], { cwd: fresh }).status, 0);
	const before = snapshot(dir);
	const out = run(["publish-decisions", "--roadmap", ROADMAP], { cwd: fresh });
	assert.equal(out.status, 2);
	assert.equal(out.stdout, "");
	assert.equal(
		out.stderr,
		`tracker: ${path.join(dir, "issue.md")} carries Labels: torus:spec, not torus:decision: the stem names a spec published under another label, so nothing is projected over it\n`,
		"a refusal carries no resume hint",
	);
	assert.deepEqual(snapshot(dir), before, "no decision ticket lands under the plan");
});

test("failure: publish-decisions refuses a stem whose tickets deliver another initiative's items, exit 2 before any write; an identical rerun stays silent, and the other initiative under its own name publishes beside", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", CONVENTIONAL_STEM);
	const first = conventionalRoadmap(SAMPLE_TEXT);
	const publish = run(["publish-decisions", "--roadmap", first], { cwd: fresh });
	assert.equal(publish.status, 0, publish.stderr);
	assert.deepEqual(
		lines(publish.stdout),
		FIRST_PUBLISH.map((line) => line.replaceAll(ROADMAP_STEM, CONVENTIONAL_STEM)),
	);

	// A second initiative's file under the same name: the same stem, other items, and R2
	// done, so a projection over the first initiative's tickets would close its
	// open R2 as retired. The first ticket that gives it away is named.
	const before = snapshot(dir);
	const second = run(["publish-decisions", "--roadmap", conventionalRoadmap(OTHER_ROADMAP)], {
		cwd: fresh,
	});
	assert.equal(second.status, 2);
	assert.equal(second.stdout, "");
	assert.equal(
		second.stderr,
		`tracker: ROADMAP task issue R2 delivers "Grill the maintainers on update-prompt behavior" but this initiative's R2 is "Grill the maintainers on telemetry retention"${FOREIGN_STEM_ADVICE}\n`,
		"a refusal carries no resume hint",
	);
	assert.deepEqual(snapshot(dir), before, "no ticket closed, no edge wired, no file touched");
	assert.match(readFileSync(ticketFile(dir, 2), "utf8"), /^Status: open$/m);

	// The first initiative still republishes as before: nothing printed, nothing rewritten.
	const again = run(["publish-decisions", "--roadmap", first], { cwd: fresh });
	assert.equal(again.status, 0, again.stderr);
	assert.equal(again.stdout, "");
	assert.equal(again.stderr, "");
	assert.deepEqual(snapshot(dir), before);

	// Under a file name of its own, the other initiative publishes beside the first.
	const named = run(["publish-decisions", "--roadmap", roadmapFile(OTHER_ROADMAP)], { cwd: fresh });
	assert.equal(named.status, 0, named.stderr);
	assert.deepEqual(lines(named.stdout), [
		`publish-spec ${ROADMAP_STEM} -> #0`,
		"publish-task R1 -> #1",
		"publish-task R3 -> #2",
		"publish-task R4 -> #3",
		"edge R3 -> #2",
	]);
	assert.deepEqual(
		readdirSync(path.join(fresh, "docs", "issues")).sort(),
		[CONVENTIONAL_STEM, ROADMAP_STEM].sort(),
	);
	assert.deepEqual(snapshot(dir), before, "the first initiative's store is still untouched");
});

test("publish-decisions: an item title with surrounding whitespace republishes silently, because the title check compares the trimmed title both backends read back", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", CONVENTIONAL_STEM);
	// One stray space before the em dash: the grammar's title capture keeps it,
	// and every backend trims the `Delivers:` line when reading it back.
	const padded = conventionalRoadmap(
		roadmapVariant([
			"- R2. Grill the maintainers on update-prompt behavior — planned",
			"- R2. Grill the maintainers on update-prompt behavior  — planned",
		]),
	);
	const first = run(["publish-decisions", "--roadmap", padded], { cwd: fresh });
	assert.equal(first.status, 0, first.stderr);
	const before = snapshot(dir);
	// The writer keeps the padded title verbatim; every backend trims the line on read.
	assert.match(
		readFileSync(ticketFile(dir, 2), "utf8"),
		/^Delivers: Grill the maintainers on update-prompt behavior $/m,
	);

	const again = run(["publish-decisions", "--roadmap", padded], { cwd: fresh });
	assert.equal(again.status, 0, again.stderr);
	assert.equal(again.stdout, "", "a byte-identical rerun prints nothing");
	assert.equal(again.stderr, "", "a title the backends trim on read never refuses its own rerun");
	assert.deepEqual(snapshot(dir), before, "nothing rewritten");
});

test("failure: TORUS_TRACKER=off reports off, exits 0, and writes nothing", () => {
	const fresh = gitRepo();
	const out = run(["publish-tasks", "--spec", FIXTURE], {
		cwd: fresh,
		env: { TORUS_TRACKER: "off" },
	});
	assert.equal(out.status, 0);
	assert.equal(out.stdout, "tracker: off\n");
	assert.equal(out.stderr, "");
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");
});

test("failure: TORUS_TRACKER=bogus exits 2", () => {
	const out = run(["init"], { cwd: repo, env: { TORUS_TRACKER: "bogus" } });
	assert.equal(out.status, 2);
	assert.match(out.stderr, /^tracker: unknown tracker kind "bogus"/);
});

test("failure: --stem ../x exits 2 as an invalid plan stem", () => {
	const local = run(["frontier", "--stem", "../x"], { cwd: repo });
	assert.equal(local.status, 2);
	assert.match(local.stderr, /^tracker: invalid plan stem "\.\.\/x"/);
});

test("failure: state --state banana exits 2 naming the five resolved states, before anything is written", () => {
	const fresh = gitRepo();
	const out = run(["state", "--stem", STEM, "--task", "1", "--state", "banana"], { cwd: fresh });
	assert.equal(out.status, 2);
	assert.equal(out.stdout, "");
	assert.match(out.stderr, /^tracker: unknown state "banana": the resolved states are /);
	assert.match(out.stderr, /needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix\n/);
	assert.match(out.stderr, /\nusage: publish state /);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");
});

test("failure: state --category banana exits 2 naming the resolved categories", () => {
	const out = run(
		["state", "--stem", STEM, "--task", "1", "--state", "needs-triage", "--category", "banana"],
		{ cwd: repo },
	);
	assert.equal(out.status, 2);
	assert.equal(out.stdout, "");
	assert.match(
		out.stderr,
		/^tracker: unknown category "banana": the resolved categories are bug, enhancement\n/,
	);
});

test("failure: state --issue on the local store exits 2 naming the task issue form", () => {
	const fresh = gitRepo();
	const out = run(["state", "--issue", "3", "--state", "needs-triage"], { cwd: fresh });
	assert.equal(out.status, 2);
	assert.equal(out.stdout, "");
	assert.equal(
		out.stderr,
		"tracker: local store holds no raw issues; address a published task issue with --stem/--task\n",
	);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "the refusal writes nothing");
});

test("failure: brief --issue on the local store exits 2 naming the task issue form before the evidence file is read", () => {
	const fresh = gitRepo();
	// A missing file, had it been read, would have exited 1 naming it.
	const missing = path.join(fresh, "missing-evidence.txt");
	const out = run(["brief", "--issue", "3", "--evidence-file", missing], { cwd: fresh });
	assert.equal(out.status, 2);
	assert.equal(out.stdout, "");
	assert.equal(
		out.stderr,
		"tracker: local store holds no raw issues; address a published task issue with --stem/--task\n",
	);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "the refusal writes nothing");
});

test("failure: an evidence file that is a directory exits 1 naming it, and brief and close post nothing", () => {
	const fresh = gitRepo();
	const dir = path.join(fresh, "docs", "issues", STEM);
	assert.equal(run(["publish-tasks", "--spec", FIXTURE], { cwd: fresh }).status, 0);
	const evidence = path.join(fresh, "evidence");
	mkdirSync(evidence);
	for (const args of [
		["brief", "--stem", STEM, "--task", "1", "--evidence-file", evidence],
		["close", "--stem", STEM, "--task", "1", "--evidence-file", evidence],
	]) {
		const out = run(args, { cwd: fresh });
		assert.equal(out.status, 1);
		assert.equal(out.stdout, "");
		assert.equal(out.stderr, `tracker: evidence file ${evidence} is not a regular file\n`);
		assert.match(readFileSync(ticketFile(dir, 1), "utf8"), /^Status: open$/m);
		assert.ok(
			!readFileSync(ticketFile(dir, 1), "utf8").includes("## Comments\n\n- "),
			"no comment",
		);
	}
});

test("failure: TORUS_TRACKER=github on a repository without a GitHub origin exits 3 before any gh call", () => {
	const before = ghCalls().length;
	const out = run(["init"], { cwd: repo, env: ghEnv({ TORUS_TRACKER: "github" }) });
	assert.equal(out.status, 3);
	assert.match(out.stderr, /^tracker: kind is github but origin is not a GitHub remote/);
	assert.equal(ghCalls().length, before, "the shim on PATH was never asked anything");
});

// ---- github backend ----

// A stand-in for `gh` that can never reach GitHub: every answer comes from
// the JSON state file GH_SHIM_STATE names (created when missing, issues
// numbered from `next`), and every argv is appended to GH_SHIM_LOG as one
// JSON line. An argv it does not recognize is recorded as UNKNOWN and exits
// 1. The tests put its directory first on PATH, so the spawned CLI's `gh`
// is this file and nothing falls through to a real binary. Two failures
// are injected on request: GH_SHIM_FAIL=wiring makes an issue create that
// carries --parent land without its parent and blockers and exit 1, the way
// gh does when the issue is created and the GraphQL call that wires it
// fails; GH_SHIM_HUGE=1 pads every listed body so an issue list answers
// with more than 1 MiB of stdout (the byte count lands in the state file).
// `--label` may repeat, as on a real gh: an issue create wears each name, an
// issue list filters by the one it is given; hugeBytes keeps the largest list
// answered, since one run lists by more than one label. GH_SHIM_SEEDS names
// labels the host of a new repository is seeding in the background, as GitHub
// does: the state does not hold them when `label list` runs, and the
// `label create` of one lands it, then answers gh's ALREADY_EXISTS and exits 1.
// GH_SHIM_UNSEEDED=1 is the moment before that: the repository holds no label
// yet, and `label list` prints nothing at all over zero labels, as gh does
// (an `issue list` over no issue prints []); by default the shim prints []
// there.
/** gh's stderr when `label create` names a label the repository already carries; `%s` is the name. */
const ALREADY_EXISTS =
	'label with name "%s" already exists; use `--force` to update its color and description';
const GH_SHIM = String.raw`#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const REPO = "acme/widgets";
const argv = process.argv.slice(2);
const logFile = process.env.GH_SHIM_LOG;
const stateFile = process.env.GH_SHIM_STATE;
const FAIL = process.env.GH_SHIM_FAIL || "";
const HUGE = process.env.GH_SHIM_HUGE === "1";
const SEEDS = (process.env.GH_SHIM_SEEDS || "").split(",").filter((name) => name !== "");
const UNSEEDED = process.env.GH_SHIM_UNSEEDED === "1";

function record(entry) {
	if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
}
function unknown() {
	record(["UNKNOWN"].concat(argv));
	process.stderr.write("gh shim: unknown argv " + JSON.stringify(argv) + "\n");
	process.exit(1);
}
function stop(message) {
	process.stderr.write("gh shim: " + message + "\n");
	process.exit(1);
}
if (!logFile || !stateFile || argv.length === 0) unknown();
if (FAIL !== "" && FAIL !== "wiring") stop("unknown GH_SHIM_FAIL " + JSON.stringify(FAIL));

if (argv[0] === "--version") {
	if (argv.length !== 1) unknown();
	process.stdout.write("gh version 2.104.0 (2026-11-16)\n");
	record(argv);
	process.exit(0);
}

const VALUE_OPTIONS = new Set([
	"--repo", "--title", "--body-file", "--parent", "--blocked-by",
	"--json", "--limit", "--state", "--color", "--description", "--comment",
	"--add-assignee", "--add-label", "--remove-label", "--add-blocked-by",
]);
const options = {};
const words = [];
for (let i = 0; i < argv.length; i += 1) {
	const arg = argv[i];
	if (arg === "--label") {
		const value = argv[i + 1];
		if (value === undefined) unknown();
		(options["--label"] ??= []).push(value);
		i += 1;
	} else if (VALUE_OPTIONS.has(arg)) {
		const value = argv[i + 1];
		if (value === undefined || Object.hasOwn(options, arg)) unknown();
		options[arg] = value;
		i += 1;
	} else if (arg.startsWith("-")) {
		unknown();
	} else {
		words.push(arg);
	}
}

let state = { next: 7, labels: [], issues: [], hugeBytes: 0 };
if (fs.existsSync(stateFile)) state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
function option(name) {
	const value = options[name];
	if (value === undefined) unknown();
	return value;
}
function bodyFile() {
	return fs.readFileSync(option("--body-file"), "utf8");
}
function shape(entry) {
	return {
		number: entry.number,
		title: entry.title,
		state: entry.state,
		body: HUGE ? entry.body + "\n\n" + "padded ".repeat(50000) : entry.body,
		createdAt: entry.createdAt,
		authorAssociation: entry.authorAssociation ?? null,
		assignees: entry.assignees.map((login) => ({ login })),
		labels: entry.labels.map((name) => ({ name })),
		parent: entry.parent === null ? null : { number: entry.parent },
		// gh prints blockedBy whole, a connection, as it prints subIssues; it
		// unwraps labels and assignees to their nodes.
		blockedBy: {
			nodes: entry.blockedBy.map((number) => ({ number })),
			totalCount: entry.blockedBy.length,
		},
	};
}
function project(entry, fields) {
	const full = shape(entry);
	const out = {};
	for (const field of fields) {
		if (!Object.hasOwn(full, field)) unknown();
		out[field] = full[field];
	}
	return out;
}
function issue(number) {
	const found = state.issues.find((candidate) => String(candidate.number) === number);
	if (found === undefined) unknown();
	return found;
}
function exists(number) {
	return state.issues.some((candidate) => String(candidate.number) === number);
}
function fields() {
	return option("--json").split(",");
}
function save() {
	fs.writeFileSync(stateFile, JSON.stringify(state));
}
function done() {
	save();
	record(argv);
	process.exit(0);
}

if (options["--repo"] !== undefined && options["--repo"] !== REPO) unknown();
const [noun, verb, target] = words;

if (noun === "auth" && verb === "status" && words.length === 2) {
	record(argv);
	process.exit(0);
}

if (noun === "label" && verb === "list" && words.length === 2) {
	if (!fields().every((field) => field === "name")) unknown();
	if (!UNSEEDED || state.labels.length > 0) {
		process.stdout.write(JSON.stringify(state.labels.map((name) => ({ name }))) + "\n");
	}
	record(argv);
	process.exit(0);
}

if (noun === "label" && verb === "create" && words.length === 3) {
	option("--color");
	if (state.labels.includes(target)) unknown();
	if (SEEDS.includes(target)) {
		state.labels.push(target);
		save();
		process.stderr.write(${JSON.stringify(ALREADY_EXISTS)}.replace("%s", target) + "\n");
		record(argv);
		process.exit(1);
	}
	state.labels.push(target);
	done();
}

if (noun === "issue" && verb === "create" && words.length === 2) {
	const title = option("--title");
	const labels = option("--label");
	const text = bodyFile();
	const parent = options["--parent"];
	const blocked = options["--blocked-by"];
	if (parent !== undefined && !exists(parent)) unknown();
	if (blocked !== undefined && !/^\d+(,\d+)*$/.test(blocked)) unknown();
	const number = state.next;
	state.next += 1;
	const entry = {
		number,
		title,
		state: "OPEN",
		body: text,
		labels,
		assignees: [],
		blockedBy: [],
		parent: null,
		comments: [],
		createdAt: new Date().toISOString(),
	};
	state.issues.push(entry);
	if (FAIL === "wiring" && parent !== undefined) {
		save();
		process.stderr.write("GraphQL: addBlockedBy failed\n");
		record(argv);
		process.exit(1);
	}
	if (parent !== undefined) entry.parent = Number(parent);
	if (blocked !== undefined) entry.blockedBy = blocked.split(",").map(Number);
	save();
	process.stdout.write("https://github.com/" + REPO + "/issues/" + number + "\n");
	record(argv);
	process.exit(0);
}

if (noun === "issue" && verb === "list" && words.length === 2) {
	option("--state");
	// --label is optional: the attention verb lists the unlabeled issues too,
	// so its issue list carries none. A PR is never an issue list answer.
	const label = options["--label"]?.[0];
	const out = state.issues
		.filter((candidate) => candidate.isPr !== true)
		.filter((candidate) => label === undefined || candidate.labels.includes(label))
		.map((candidate) => project(candidate, fields()));
	const text = JSON.stringify(out) + "\n";
	if (HUGE) {
		state.hugeBytes = Math.max(state.hugeBytes, Buffer.byteLength(text));
		save();
	}
	// Over a pipe the write is async, so the exit waits for the flush; the
	// return keeps the script from falling through to unknown().
	process.stdout.write(text, () => process.exit(0));
	record(argv);
	return;
}

if (noun === "pr" && verb === "list" && words.length === 2) {
	option("--state");
	option("--limit");
	const label = options["--label"]?.[0];
	const out = state.issues
		.filter((candidate) => candidate.isPr === true)
		.filter((candidate) => label === undefined || candidate.labels.includes(label))
		.map((candidate) => project(candidate, fields()));
	process.stdout.write(JSON.stringify(out) + "\n", () => process.exit(0));
	record(argv);
	return;
}

if (noun === "api" && words.length === 2) {
	const events = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/events$/.exec(words[1]);
	if (events === null) unknown();
	const found = issue(events[1]);
	process.stdout.write(JSON.stringify(found.events ?? []) + "\n");
	done();
}

if (noun === "issue" && verb === "view" && words.length === 3) {
	const json = option("--json");
	if (json === "labels") {
		process.stdout.write(
			JSON.stringify({ labels: issue(target).labels.map((name) => ({ name })) }) + "\n",
		);
		done();
	}
	if (json === "body") {
		process.stdout.write(JSON.stringify({ body: issue(target).body }) + "\n");
		done();
	}
	if (json === "author,comments") {
		const found = issue(target);
		process.stdout.write(
			JSON.stringify({
				author: { login: found.author ?? "octocat" },
				// A comment created by "issue comment" is a body string; the
				// seeded ones carry their author and timestamp whole.
				comments: found.comments.map((comment) =>
					typeof comment === "string" ? { body: comment } : comment,
				),
			}) + "\n",
		);
		done();
	}
	unknown();
}
if (noun === "issue" && verb === "edit" && words.length === 3) {
	const found = issue(target);
	const label = options["--add-label"];
	const removeLabel = options["--remove-label"];
	const assignee = options["--add-assignee"];
	const blocker = options["--add-blocked-by"];
	const parent = options["--parent"];
	const body = options["--body-file"];
	if (
		label === undefined && removeLabel === undefined &&
		assignee === undefined && blocker === undefined && parent === undefined &&
		body === undefined
	) unknown();
	if (body !== undefined) found.body = fs.readFileSync(body, "utf8");
	if (label !== undefined) {
		for (const name of label.split(",")) {
			if (!found.labels.includes(name)) found.labels.push(name);
		}
	}
	if (removeLabel !== undefined) {
		for (const name of removeLabel.split(",")) {
			const at = found.labels.indexOf(name);
			if (at === -1) unknown();
			found.labels.splice(at, 1);
		}
	}
	if (assignee !== undefined) found.assignees.push(assignee);
	if (blocker !== undefined) {
		if (!/^\d+$/.test(blocker)) unknown();
		if (!found.blockedBy.includes(Number(blocker))) found.blockedBy.push(Number(blocker));
	}
	if (parent !== undefined) {
		if (!exists(parent)) unknown();
		found.parent = Number(parent);
	}
	done();
}
if (noun === "issue" && verb === "comment" && words.length === 3) {
	issue(target).comments.push(bodyFile());
	done();
}
if (noun === "issue" && verb === "close" && words.length === 3) {
	const found = issue(target);
	found.state = "CLOSED";
	if (options["--comment"] !== undefined) found.comments.push(options["--comment"]);
	done();
}
unknown();
`;

/**
 * The `gh` on PATH: one connection to the shim daemon per call, carrying the
 * argv and the GH_SHIM_* settings, answered with the exit code and the two
 * streams. The daemon announces its port in a file beside this script. A
 * node start per call cost about 20ms and the CLI makes about six hundred
 * calls across this suite, so the client is bash and the node side is one
 * daemon.
 */
const GH_SHIM_CLIENT = `#!/usr/bin/env bash
set -u
shopt -s execfail
LC_ALL=C
port_file="\${0%/*}/gh-shim.port"
deadline=$((SECONDS + 10))
port=
while :; do
	{ read -r port < "$port_file"; } 2>/dev/null
	case "$port" in
	"") ;;
	dead*) echo "gh shim: the daemon exited before listening ($port)" >&2; exit 127 ;;
	*[!0-9]*) ;;
	*) break ;;
	esac
	if [ "$SECONDS" -ge "$deadline" ]; then
		echo "gh shim: the daemon announced no port within 10s ($port_file)" >&2
		exit 127
	fi
	sleep 0.02
done
if ! { exec 3<>"/dev/tcp/127.0.0.1/$port"; } 2>/dev/null; then
	echo "gh shim: no daemon on 127.0.0.1/$port" >&2
	exit 127
fi
envs=()
for name in \${!GH_SHIM_@}; do envs+=("$name=\${!name}"); done
{ printf '%s %s\\n' "\${#envs[@]}" "$#"; for entry in \${envs[@]+"\${envs[@]}"} "$@"; do printf '%s:%s' "\${#entry}" "$entry"; done; } >&3
read -r -t 20 -u 3 code || { echo "gh shim: the daemon did not answer" >&2; exit 70; }
read -r -t 20 -u 3 outLen || exit 70
read -r -t 20 -u 3 errLen || exit 70
[ "$outLen" -gt 0 ] && IFS= read -r -N "$outLen" -u 3 out
[ "$errLen" -gt 0 ] && IFS= read -r -N "$errLen" -u 3 err
printf '%s' "\${out-}"
printf '%s' "\${err-}" >&2
exit "$code"
`;

/**
 * The daemon behind the client: each connection is one call. The request is
 * "<env count> <argc>" and then that many "<byte length>:<bytes>" entries,
 * the GH_SHIM_* settings first and the argv after; the answer is the exit
 * code, the stdout and stderr byte counts, and the bytes. Every call runs the
 * shim script from its first line, as the process-per-call shim did, so
 * nothing carries over between calls. The port goes to the file named as the
 * third argument once the listener is up; the daemon ends with the test
 * process, whose stdin it reads for that purpose alone.
 */
const GH_SHIM_DAEMON = String.raw`#!/usr/bin/env node
"use strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import vm from "node:vm";

const shimPath = process.argv[2];
const portFile = process.argv[3];
const source = readFileSync(shimPath, "utf8").replace(/^#!.*\n/, "");
const script = new vm.Script(
	"(function (require, module, exports) {" + source + "\n})\n",
	{ filename: shimPath },
);
const EXIT = Symbol("exit");
const context = vm.createContext({ Buffer, console });

function run(argv, env) {
	const out = [];
	const err = [];
	const flushes = [];
	let exitCode;
	const stream = (chunks) => ({
		write(chunk, callback) {
			chunks.push(String(chunk));
			if (callback) flushes.push(callback);
			return true;
		},
	});
	context.process = {
		argv: ["node", shimPath, ...argv],
		env,
		stdout: stream(out),
		stderr: stream(err),
		exit(code) {
			exitCode = code ?? 0;
			throw EXIT;
		},
	};
	let failure;
	try {
		script.runInContext(context)(createRequire(shimPath), { exports: {} }, {});
	} catch (error) {
		if (error !== EXIT) failure = error;
	}
	// A write that asked for a callback gets it once the script has returned,
	// the way a real stream flushes; the shim exits from inside that callback.
	for (let callback = flushes.shift(); callback !== undefined; callback = flushes.shift()) {
		try {
			callback();
		} catch (error) {
			if (error !== EXIT) failure = error;
		}
	}
	if (failure !== undefined)
		err.push(
			"gh shim: " +
				(failure !== null && typeof failure === "object" && typeof failure.stack === "string"
					? failure.stack
					: String(failure)) +
				"\n",
		);
	return {
		code: failure !== undefined ? 1 : (exitCode ?? 0),
		stdout: out.join(""),
		stderr: err.join(""),
	};
}

/** The whole request once its last byte is in, else null. Offsets are bytes: the entries are UTF-8. */
function parse(buffer) {
	const newline = buffer.indexOf(10);
	if (newline === -1) return null;
	const [envCount, argc] = buffer
		.toString("latin1", 0, newline)
		.split(" ")
		.map(Number);
	const entries = [];
	let at = newline + 1;
	for (let index = 0; index < envCount + argc; index += 1) {
		const colon = buffer.indexOf(58, at);
		if (colon === -1) return null;
		const length = Number(buffer.toString("latin1", at, colon));
		const start = colon + 1;
		if (buffer.length < start + length) return null;
		entries.push(buffer.toString("utf8", start, start + length));
		at = start + length;
	}
	return { env: entries.slice(0, envCount), argv: entries.slice(envCount) };
}

const server = net.createServer((socket) => {
	let buffer = Buffer.alloc(0);
	socket.on("data", (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		const request = parse(buffer);
		if (request === null) return;
		const env = {};
		for (const entry of request.env) {
			const at = entry.indexOf("=");
			env[entry.slice(0, at)] = entry.slice(at + 1);
		}
		const result = run(request.argv, env);
		socket.end(
			result.code +
				"\n" +
				Buffer.byteLength(result.stdout) +
				"\n" +
				Buffer.byteLength(result.stderr) +
				"\n" +
				result.stdout +
				result.stderr,
		);
	});
});
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
server.listen(0, "127.0.0.1", () => {
	writeFileSync(portFile, String(server.address().port));
});
`;

const GH_REPO = "acme/widgets";
const shimDir = tmpDir("torus-tracker-cli-gh-");
writeFileSync(path.join(shimDir, "gh-shim.cjs"), GH_SHIM);
writeFileSync(path.join(shimDir, "gh-shim-daemon.mjs"), GH_SHIM_DAEMON);
writeFileSync(path.join(shimDir, "gh"), GH_SHIM_CLIENT);
chmodSync(path.join(shimDir, "gh"), 0o755);
const GH_LOG = path.join(shimDir, "gh-calls.log");
const GH_STATE = path.join(shimDir, "gh-state.json");
const GH_SHIM_PORT_FILE = path.join(shimDir, "gh-shim.port");
const shimDaemon = spawn(
	process.execPath,
	[path.join(shimDir, "gh-shim-daemon.mjs"), path.join(shimDir, "gh-shim.cjs"), GH_SHIM_PORT_FILE],
	{ stdio: ["pipe", "ignore", "inherit"] },
);
// A daemon that dies before listening leaves the reason in the port file, so
// a client fails at once instead of waiting out its deadline on every call.
shimDaemon.once("exit", (code, signal) => {
	if (!existsSync(GH_SHIM_PORT_FILE) && existsSync(shimDir)) {
		writeFileSync(GH_SHIM_PORT_FILE, `dead: exit ${code ?? signal}`);
	}
});
after(() => shimDaemon.kill());

/** The shim first on PATH, so the spawned CLI's `gh` is never the real one. */
function ghEnv(extra) {
	return {
		PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
		GH_SHIM_LOG: GH_LOG,
		GH_SHIM_STATE: GH_STATE,
		...extra,
	};
}

function ghRun(args, { cwd, env = {} } = {}) {
	return run(args, { cwd, env: ghEnv(env) });
}

/** Every argv the shim answered so far, in order. */
function ghCalls(log = GH_LOG) {
	if (!existsSync(log)) return [];
	return readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line));
}

function ghState(file = GH_STATE) {
	return JSON.parse(readFileSync(file, "utf8"));
}

/** The shim's record of one issue, by its number. */
function ghIssue(number, file = GH_STATE) {
	const found = ghState(file).issues.find((entry) => entry.number === number);
	assert.ok(found !== undefined, `the shim holds no issue #${number}`);
	return found;
}

function same(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}

/** The argv of every `issue <verb>` call in `calls`. */
function ghCallsOf(calls, verb) {
	return calls.filter((argv) => argv[0] === "issue" && argv[1] === verb);
}

/**
 * A GitHub tracker of a test's own: the shim's repo as origin, a private
 * shim log and state, so the tracker starts empty and the spec is #7.
 */
function githubSandbox() {
	const dir = tmpDir("torus-tracker-cli-ghstate-");
	const log = path.join(dir, "gh-calls.log");
	const state = path.join(dir, "gh-state.json");
	const cwd = gitRepo(`git@github.com:${GH_REPO}.git`);
	return {
		run: (args, env = {}) =>
			run(args, { cwd, env: ghEnv({ GH_SHIM_LOG: log, GH_SHIM_STATE: state, ...env }) }),
		calls: () => ghCalls(log),
		state: () => ghState(state),
		issue: (number) => ghIssue(number, state),
		/** Replaces the tracker's state wholesale: the issues a test seeds before its first run. */
		seed: (issues) =>
			writeFileSync(state, JSON.stringify({ next: 7, labels: [], issues, hugeBytes: 0 })),
	};
}

const ghRepo = gitRepo(`git@github.com:${GH_REPO}.git`);

/** The fifteen label names `init` ensures, in vocabulary order: the kind and execution pairs, then the three triage groups. */
const INIT_LABELS = [
	"torus:spec",
	"torus:task",
	"torus:gap",
	"needs-triage",
	"needs-info",
	"ready-for-agent",
	"ready-for-human",
	"wontfix",
	"bug",
	"enhancement",
	"torus:decision",
	"torus:decision/research",
	"torus:decision/prototype",
	"torus:decision/grilling",
	"torus:decision/task",
];
/** The three of the fifteen that GitHub also seeds every new repository with, in the background. */
const SEEDED = ["wontfix", "bug", "enhancement"];

test("github: init prints the kind, the repo, and the fifteen labels it created", () => {
	const treeBefore = tree(ghRepo);
	const out = ghRun(["init"], { cwd: ghRepo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.deepEqual(lines(out.stdout), ["kind github", "repo acme/widgets", "labels ensured 15"]);
	const after = tree(ghRepo);
	const pointer = after[POINTER];
	delete after[POINTER];
	assert.ok(pointer !== undefined, "init writes the pointer");
	assert.deepEqual(after, treeBefore, "and nothing else into the repository");
	const created = ghCalls().filter((argv) => argv[0] === "label" && argv[1] === "create");
	assert.deepEqual(
		created.map((argv) => argv[2]),
		INIT_LABELS,
	);
	assert.deepEqual(created[0].slice(3), [
		"--repo",
		GH_REPO,
		"--color",
		"5319E7",
		"--description",
		"A torus spec published as the parent issue",
	]);
	assert.deepEqual(ghState().labels, INIT_LABELS);
	assert.deepEqual(ghCalls().slice(0, 3), [
		["--version"],
		["auth", "status"],
		["label", "list", "--repo", GH_REPO, "--json", "name", "--limit", "200"],
	]);
});

test("github: the pointer names the github backend, the repository, and where its labels are", () => {
	const text = readFileSync(path.join(ghRepo, POINTER), "utf8");
	assert.match(text, /^Kind `github`: `acme\/widgets` on GitHub, through `gh`\.$/m);
	assert.match(
		text,
		/^The initiative files live at `docs\/initiatives\/<slug>\.md` \(`initiatives\.path` in the torus config\), committed with the work they direct\.$/m,
	);
	assert.ok(!text.includes("The store lives at"), "a github tracker names no local store");
	assert.match(
		text,
		/^`init` from the same CLI creates every label the repository lacks, so the repository's own labels are the vocabulary in use\.$/m,
	);
	assertPointerShape(text);
});

test("github: init on a repository GitHub is still seeding leaves the seeded labels alone and exits 0", () => {
	// The list shows none of the fifteen; the create of each seed then answers
	// gh's already exists, and the seed keeps its own color and description.
	const sb = githubSandbox();
	const out = sb.run(["init"], { GH_SHIM_SEEDS: SEEDED.join(",") });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.deepEqual(lines(out.stdout), ["kind github", "repo acme/widgets", "labels ensured 15"]);
	const created = sb.calls().filter((argv) => argv[0] === "label" && argv[1] === "create");
	assert.deepEqual(
		created.map((argv) => argv[2]),
		INIT_LABELS,
	);
	assert.ok(
		created.every((argv) => !argv.includes("--force")),
		"no create forces a seed",
	);
	assert.deepEqual(sb.state().labels, INIT_LABELS);
});

test("github: init on a repository that holds no label yet, whose label list prints nothing, ensures the fifteen and exits 0", () => {
	const sb = githubSandbox();
	const out = sb.run(["init"], { GH_SHIM_UNSEEDED: "1" });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.deepEqual(lines(out.stdout), ["kind github", "repo acme/widgets", "labels ensured 15"]);
	assert.deepEqual(sb.calls().slice(0, 3), [
		["--version"],
		["auth", "status"],
		["label", "list", "--repo", GH_REPO, "--json", "name", "--limit", "200"],
	]);
	const created = sb.calls().filter((argv) => argv[0] === "label" && argv[1] === "create");
	assert.deepEqual(
		created.map((argv) => argv[2]),
		INIT_LABELS,
	);
	assert.deepEqual(sb.state().labels, INIT_LABELS);
});

test("github: publish-tasks creates the spec, then tickets under it that the wave before blocks", () => {
	const before = ghCalls().length;
	const out = ghRun(["publish-tasks", "--spec", FIXTURE], { cwd: ghRepo });
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), [
		"publish-spec tracker-plan -> #7",
		...[1, 2, 3, 4, 5].map((id) => `publish-task ${id} -> #${id + 7}`),
	]);
	const created = ghCalls()
		.slice(before)
		.filter((argv) => argv[0] === "issue" && argv[1] === "create");
	assert.equal(created.length, 6, JSON.stringify(created));
	const after = (argv, flag) => argv[argv.indexOf(flag) + 1];
	assert.ok(created.every((argv) => same(argv.slice(2, 4), ["--repo", GH_REPO])));
	assert.equal(after(created[0], "--label"), "torus:spec");
	assert.ok(!created[0].includes("--parent"));
	assert.equal(after(created[0], "--title"), "Tracker fixture");
	assert.deepEqual(
		created.slice(1).map((argv) => after(argv, "--parent")),
		["7", "7", "7", "7", "7"],
	);
	assert.deepEqual(
		created
			.slice(1)
			.map((argv) => (argv.includes("--blocked-by") ? after(argv, "--blocked-by") : null)),
		[null, null, null, "8,9,10", "8,9,10"],
	);
	const { issues } = ghState();
	assert.deepEqual(
		issues.map((entry) => [entry.number, entry.title]),
		[
			[7, "Tracker fixture"],
			[8, "1. Write the shared fixture"],
			[9, "2. Parse the plan once"],
			[10, "3. Render the tracker"],
			[11, "4. Sync checkbox state"],
			[12, "5. Surface gap reasons"],
		],
	);
	assert.match(ghIssue(7).body, /^Spec: tracker-plan\n\n## Destination$/m);
	assert.ok(ghIssue(7).body.includes("- [ ] 1. Write the shared fixture"));
	assert.match(ghIssue(12).body, /^Spec: tracker-plan$/m);
	assert.match(ghIssue(12).body, /^Task: 5$/m);
	assert.match(ghIssue(12).body, /^Wave: 2$/m);
	assert.deepEqual(
		issues.slice(1).map((entry) => entry.blockedBy),
		[[], [], [], [8, 9, 10], [8, 9, 10]],
	);
});

test("github: publish-tasks labels every new ticket torus:task and ready-for-agent, and publish-decisions leaves the state off decision tickets", () => {
	const sb = githubSandbox();
	const published = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(published.status, 0, published.stderr);
	assert.deepEqual(lines(published.stdout), [
		`publish-spec ${STEM} -> #7`,
		...[1, 2, 3, 4, 5].map((id) => `publish-task ${id} -> #${id + 7}`),
	]);
	// The state rides on the create, as one more label after the kind's; the
	// spec wears its kind label alone.
	assert.deepEqual(sb.issue(7).labels, ["torus:spec"]);
	const labelsOf = (argv) =>
		argv.flatMap((arg, index) => (argv[index - 1] === "--label" ? arg : []));
	const created = ghCallsOf(sb.calls(), "create");
	assert.deepEqual(labelsOf(created[0]), ["torus:spec"]);
	assert.deepEqual(
		created.slice(1).map(labelsOf),
		[8, 9, 10, 11, 12].map(() => ["torus:task", "ready-for-agent"]),
	);
	for (const number of [8, 9, 10, 11, 12]) {
		assert.deepEqual(sb.issue(number).labels, ["torus:task", "ready-for-agent"]);
	}
	assert.deepEqual(ghCallsOf(sb.calls(), "edit"), [], "the state is no edit after the create");

	// A decision ticket opens with its decision and type labels alone: no
	// state says it is ready for an agent, and the plan's tickets keep theirs.
	const decided = sb.run(["publish-decisions", "--roadmap", ROADMAP]);
	assert.equal(decided.status, 0, decided.stderr);
	assert.deepEqual(lines(decided.stdout), [
		`publish-spec ${ROADMAP_STEM} -> #13`,
		"publish-task R1 -> #14",
		"publish-task R2 -> #15",
		"publish-task R3 -> #16",
		"publish-task R4 -> #17",
		"edge R2 -> #15",
		"edge R3 -> #16",
		"edge R3 -> #16",
	]);
	assert.deepEqual(sb.issue(13).labels, ["torus:decision"]);
	assert.deepEqual(
		[14, 15, 16, 17].map((number) => sb.issue(number).labels),
		[
			["torus:decision", "torus:decision/research"],
			["torus:decision", "torus:decision/grilling"],
			["torus:decision", "torus:decision/task"],
			["torus:decision", "torus:decision/prototype"],
		],
		"no decision ticket carries a state",
	);
	for (const number of [8, 9, 10, 11, 12]) {
		assert.deepEqual(
			sb.issue(number).labels,
			["torus:task", "ready-for-agent"],
			`the projection left plan ticket #${number} as it was`,
		);
	}
});

test("github: frontier reads the tickets and their edges back through gh", () => {
	const out = ghRun(["frontier"], { cwd: ghRepo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(
		out.stdout,
		"tracker-plan:\n#8\t1\tWrite the shared fixture\n#9\t2\tParse the plan once\n#10\t3\tRender the tracker\n",
	);
});

test("github: claim assigns @me through gh issue edit and takes the ticket off the frontier", () => {
	const before = ghCalls().length;
	const out = ghRun(["claim", "--stem", STEM, "--task", "1"], { cwd: ghRepo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(
		out.stdout,
		'claim 1 -> #8\ncloses on merge: put "Closes #8" in the PR body or a commit message\n',
	);
	const calls = ghCalls().slice(before);
	assert.ok(
		calls.some((argv) =>
			same(argv, ["issue", "edit", "8", "--repo", GH_REPO, "--add-assignee", "@me"]),
		),
		JSON.stringify(calls),
	);
	assert.deepEqual(ghIssue(8).assignees, ["@me"]);
	const frontier = ghRun(["frontier"], { cwd: ghRepo });
	assert.equal(
		frontier.stdout,
		"tracker-plan:\n#9\t2\tParse the plan once\n#10\t3\tRender the tracker\n",
	);
});

test("github: sync closes the done task with a dated comment and labels the gap", () => {
	const before = ghCalls().length;
	const out = ghRun(["sync", "--spec", FIXTURE], { cwd: ghRepo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stdout, "close 4 -> #11\nblock 5 -> #12\n");
	const calls = ghCalls().slice(before);
	assert.ok(
		calls.some((argv) =>
			same(argv, [
				"issue",
				"close",
				"11",
				"--repo",
				GH_REPO,
				"--comment",
				`Done: task 4 closed ${today()}`,
			]),
		),
		JSON.stringify(calls),
	);
	assert.ok(
		calls.some((argv) =>
			same(argv, ["issue", "edit", "12", "--repo", GH_REPO, "--add-label", "torus:gap"]),
		),
		JSON.stringify(calls),
	);
	assert.equal(ghIssue(11).state, "CLOSED");
	assert.deepEqual(ghIssue(11).comments, [`Done: task 4 closed ${today()}`]);
	assert.deepEqual(ghIssue(12).labels, ["torus:task", "ready-for-agent", "torus:gap"]);
	assert.deepEqual(ghIssue(12).comments, ["Gap: fixture gap"]);
	const frontier = ghRun(["frontier", "--stem", STEM], { cwd: ghRepo });
	assert.deepEqual(
		lines(frontier.stdout),
		["tracker-plan:", "#9\t2\tParse the plan once", "#10\t3\tRender the tracker"],
		"after sync the closed ticket, the gap, and the claimed one are off the frontier",
	);
	const second = ghRun(["sync", "--spec", FIXTURE], { cwd: ghRepo });
	assert.equal(second.status, 0, second.stderr);
	assert.equal(second.stdout, "sync: no changes\n");
});

test("github: a second publish-tasks reads the tracker, creates nothing, and prints nothing", () => {
	const before = ghCalls().length;
	const out = ghRun(["publish-tasks", "--spec", FIXTURE], { cwd: ghRepo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stdout, "");
	const calls = ghCalls().slice(before);
	assert.ok(calls.length > 0, "the tracker was still read");
	assert.ok(!calls.some((argv) => argv[1] === "create"), JSON.stringify(calls));
});

test("github: edge, close with an evidence file, and block go through gh", () => {
	const before = ghCalls().length;
	const edge = ghRun(["edge", "--stem", STEM, "--task", "3", "--blocked-by", "2"], { cwd: ghRepo });
	assert.equal(edge.status, 0, edge.stderr);
	assert.equal(edge.stdout, "edge 3 -> #10\n");
	const evidence = path.join(tmpDir("torus-tracker-cli-evidence-"), "done.md");
	writeFileSync(evidence, "npm run typecheck: exit 0\n");
	const closed = ghRun(["close", "--stem", STEM, "--task", "2", "--evidence-file", evidence], {
		cwd: ghRepo,
	});
	assert.equal(closed.status, 0, closed.stderr);
	assert.equal(closed.stdout, "close 2 -> #9\n");
	const blocked = ghRun(["block", "--stem", STEM, "--task", "3", "--reason", "waiting on review"], {
		cwd: ghRepo,
	});
	assert.equal(blocked.status, 0, blocked.stderr);
	assert.equal(blocked.stdout, "block 3 -> #10\n");

	const calls = ghCalls().slice(before);
	assert.ok(
		calls.some((argv) =>
			same(argv, ["issue", "edit", "10", "--repo", GH_REPO, "--add-blocked-by", "9"]),
		),
		JSON.stringify(calls),
	);
	assert.ok(
		calls.some((argv) =>
			same(argv, [
				"issue",
				"close",
				"9",
				"--repo",
				GH_REPO,
				"--comment",
				`Done: task 2 closed ${today()}`,
			]),
		),
		JSON.stringify(calls),
	);
	const evidenceComment = calls.find((argv) =>
		same(argv.slice(0, 4), ["issue", "comment", "9", "--repo"]),
	);
	assert.ok(evidenceComment?.includes("--body-file"), JSON.stringify(calls));
	assert.ok(
		calls.some((argv) =>
			same(argv, ["issue", "edit", "10", "--repo", GH_REPO, "--add-label", "torus:gap"]),
		),
		JSON.stringify(calls),
	);
	assert.deepEqual(ghIssue(10).blockedBy, [9]);
	assert.deepEqual(ghIssue(9).comments, [
		"npm run typecheck: exit 0\n",
		`Done: task 2 closed ${today()}`,
	]);
	assert.deepEqual(ghIssue(10).comments, ["Gap: waiting on review"]);
	assert.deepEqual(ghIssue(10).labels, ["torus:task", "ready-for-agent", "torus:gap"]);
});

test("github: state addresses a raw issue by number and a ticket by its task id, reading the labels then editing once", () => {
	const sb = githubSandbox();
	assert.equal(sb.run(["publish-tasks", "--spec", FIXTURE]).status, 0);
	const before = sb.calls().length;

	// A raw issue the tracker never published as a ticket: the spec, #7.
	const raw = sb.run(["state", "--issue", "7", "--state", "needs-triage", "--category", "bug"]);
	assert.equal(raw.status, 0, raw.stderr);
	assert.equal(raw.stdout, "state #7 -> needs-triage\nstate #7 -> bug\n");
	assert.deepEqual(sb.issue(7).labels, ["torus:spec", "needs-triage", "bug"]);

	// A published ticket through its task id. It opened ready-for-agent, so
	// the change refuses without --force and takes that label off and puts
	// needs-info on, in one edit, with it.
	const refused = sb.run(["state", "--stem", STEM, "--task", "1", "--state", "needs-info"]);
	assert.equal(refused.status, 2);
	assert.equal(refused.stdout, "");
	assert.equal(
		refused.stderr,
		"tracker: issue #8 already carries ready-for-agent — pass --force to replace it\n",
	);
	assert.deepEqual(sb.issue(8).labels, ["torus:task", "ready-for-agent"], "nothing changed");

	const ticket = sb.run([
		"state",
		"--stem",
		STEM,
		"--task",
		"1",
		"--state",
		"needs-info",
		"--force",
	]);
	assert.equal(ticket.status, 0, ticket.stderr);
	assert.equal(ticket.stdout, "state 1 -> needs-info\n");
	assert.deepEqual(sb.issue(8).labels, ["torus:task", "needs-info"]);

	// A rerun never relabels a ticket the tracker already holds: the state is
	// applied at create only, so a ticket a maintainer moved stays moved.
	const mark = sb.calls().length;
	const rerun = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(rerun.status, 0, rerun.stderr);
	assert.equal(rerun.stdout, "", "a complete rerun prints nothing");
	assert.deepEqual(sb.issue(8).labels, ["torus:task", "needs-info"], "no relabel on rerun");
	assert.deepEqual(ghCallsOf(sb.calls().slice(mark), "edit"), [], "no issue edit reaches gh");

	const calls = sb.calls().slice(before);
	assert.ok(
		calls.some((argv) => same(argv, ["issue", "view", "7", "--repo", GH_REPO, "--json", "labels"])),
		JSON.stringify(calls),
	);
	assert.ok(
		calls.some((argv) =>
			same(argv, ["issue", "edit", "7", "--repo", GH_REPO, "--add-label", "needs-triage,bug"]),
		),
		JSON.stringify(calls),
	);
	assert.ok(
		calls.some((argv) => same(argv, ["issue", "view", "8", "--repo", GH_REPO, "--json", "labels"])),
		JSON.stringify(calls),
	);
	assert.ok(
		calls.some((argv) =>
			same(argv, [
				"issue",
				"edit",
				"8",
				"--repo",
				GH_REPO,
				"--remove-label",
				"ready-for-agent",
				"--add-label",
				"needs-info",
			]),
		),
		JSON.stringify(calls),
	);
});

test("github: state without --force refuses an issue wearing a state label, naming it, and applies where none is carried", () => {
	const sb = githubSandbox();
	assert.equal(sb.run(["publish-tasks", "--spec", FIXTURE]).status, 0);

	// The spec issue #7 carries no state label: the change applies without --force.
	const first = sb.run(["state", "--issue", "7", "--state", "needs-info"]);
	assert.equal(first.status, 0, first.stderr);
	assert.equal(first.stdout, "state #7 -> needs-info\n");
	assert.deepEqual(sb.issue(7).labels, ["torus:spec", "needs-info"]);

	// Now #7 wears needs-info: a move to ready-for-agent is refused, naming the
	// label in the way, and no edit reaches gh.
	const refused = sb.run(["state", "--issue", "7", "--state", "ready-for-agent"]);
	assert.equal(refused.status, 2);
	assert.equal(refused.stdout, "");
	assert.equal(
		refused.stderr,
		"tracker: issue #7 already carries needs-info — pass --force to replace it\n",
	);
	assert.deepEqual(sb.issue(7).labels, ["torus:spec", "needs-info"], "nothing changed");

	// --force is the escape hatch: the same move applies.
	const forced = sb.run(["state", "--issue", "7", "--state", "ready-for-agent", "--force"]);
	assert.equal(forced.status, 0, forced.stderr);
	assert.equal(forced.stdout, "state #7 -> ready-for-agent\n");
	assert.deepEqual(sb.issue(7).labels, ["torus:spec", "ready-for-agent"]);
});

test("github: brief posts the disclaimer, a blank line, and the file verbatim as one comment", () => {
	const sb = githubSandbox();
	assert.equal(sb.run(["publish-tasks", "--spec", FIXTURE]).status, 0);
	const evidence = path.join(tmpDir("torus-tracker-cli-brief-"), "triage.md");
	writeFileSync(evidence, "Stale build; asked for a fresh log.\n");
	const out = sb.run(["brief", "--stem", STEM, "--task", "1", "--evidence-file", evidence]);
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stdout, "brief 1 -> #8\n");
	assert.deepEqual(sb.issue(8).comments, [
		"> *This was generated by AI during triage.*\n\nStale build; asked for a fresh log.\n",
	]);

	// A raw issue by number takes a brief too: the local store's refusal of
	// the form does not reach GitHub.
	const raw = sb.run(["brief", "--issue", "7", "--evidence-file", evidence]);
	assert.equal(raw.status, 0, raw.stderr);
	assert.equal(raw.stdout, "brief #7 -> #7\n");
	assert.deepEqual(sb.issue(7).comments, [
		"> *This was generated by AI during triage.*\n\nStale build; asked for a fresh log.\n",
	]);
});

// ---- an initiative projection (github) ----

/** The argv of a `gh issue create` with its body file replaced by a placeholder. */
const shaped = (argv) =>
	argv.map((arg, index) => (argv[index - 1] === "--body-file" ? "<body-file>" : arg));
const issueListBy = (label) => ["issue", "list", "--repo", GH_REPO, "--label", label];

test("github: publish-decisions creates the decision spec and the labelled tickets under it, wires the Depends edges, and the stem claims like a plan's", () => {
	const sb = githubSandbox();
	const out = sb.run(["publish-decisions", "--roadmap", ROADMAP]);
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), [
		`publish-spec ${ROADMAP_STEM} -> #7`,
		"publish-task R1 -> #8",
		"publish-task R2 -> #9",
		"publish-task R3 -> #10",
		"publish-task R4 -> #11",
		"edge R2 -> #9",
		"edge R3 -> #10",
		"edge R3 -> #10",
	]);
	// The task issues are listed first, by the kind task label, its legacy
	// default, and then the decision label, so a stem that belongs to another
	// initiative is refused before any write; then the spec is looked up by its
	// own label.
	assert.deepEqual(
		sb
			.calls()
			.filter((argv) => argv[1] === "list")
			.map((argv) => argv.slice(0, 6)),
		[
			issueListBy("torus:task"),
			issueListBy("torus:ticket"),
			issueListBy("torus:decision"),
			issueListBy("torus:decision"),
		],
	);
	const create = ["issue", "create", "--repo", GH_REPO];
	const ticket = (id, title, type) => [
		...create,
		"--title",
		`${id}. ${title}`,
		"--label",
		"torus:decision",
		"--label",
		`torus:decision/${type}`,
		"--body-file",
		"<body-file>",
		"--parent",
		"7",
	];
	assert.deepEqual(ghCallsOf(sb.calls(), "create").map(shaped), [
		[
			...create,
			"--title",
			"Harbor release pipeline",
			"--label",
			"torus:decision",
			"--body-file",
			"<body-file>",
		],
		ticket("R1", "Pick the crash-report transport", "research"),
		ticket("R2", "Grill the maintainers on update-prompt behavior", "grilling"),
		ticket("R3", "Ship the auto-update channel behind a flag", "task"),
		ticket("R4", "Generate the release feed from the manifest", "prototype"),
	]);
	assert.deepEqual(ghCallsOf(sb.calls(), "edit"), [
		["issue", "edit", "9", "--repo", GH_REPO, "--add-blocked-by", "8"],
		["issue", "edit", "10", "--repo", GH_REPO, "--add-blocked-by", "9"],
		["issue", "edit", "10", "--repo", GH_REPO, "--add-blocked-by", "11"],
	]);
	assert.equal(sb.issue(7).body, ROADMAP_SPEC_BODY);
	assert.deepEqual(sb.issue(8).labels, ["torus:decision", "torus:decision/research"]);
	assert.deepEqual(sb.issue(8).body.split("\n"), [
		`Spec: ${ROADMAP_STEM}`,
		"Task: R1",
		"",
		...R1_TICKET_LINES(7),
		"",
	]);
	assert.deepEqual(
		[7, 8, 9, 10, 11].map((number) => sb.issue(number).parent),
		[null, 7, 7, 7, 7],
	);
	assert.deepEqual(
		[8, 9, 10, 11].map((number) => sb.issue(number).blockedBy),
		[[], [8], [9, 11], []],
	);

	assert.equal(
		sb.run(["frontier", "--stem", ROADMAP_STEM]).stdout,
		"initiative-sample:\n#8\tR1\tPick the crash-report transport\n#11\tR4\tGenerate the release feed from the manifest\n",
	);
	assert.equal(
		sb.run(["claim", "--stem", ROADMAP_STEM, "--task", "R1"]).stdout,
		'claim R1 -> #8\ncloses on merge: put "Closes #8" in the PR body or a commit message\n',
	);
	assert.deepEqual(sb.issue(8).assignees, ["@me"]);

	const before = sb.calls().length;
	const second = sb.run(["publish-decisions", "--roadmap", ROADMAP]);
	assert.equal(second.status, 0, second.stderr);
	assert.equal(
		second.stdout,
		"",
		"a second run reuses the spec and every ticket, restates no edge, and prints nothing",
	);
	assert.deepEqual(
		sb
			.calls()
			.slice(before)
			.map((argv) => argv.slice(0, 2)),
		[
			["--version"],
			["auth", "status"],
			["issue", "list"],
			["issue", "list"],
			["issue", "list"],
			["issue", "list"],
			["issue", "view"],
		],
		"five reads and no write: the map read back and left alone",
	);
});

test("github: a rerun after an item left the open statuses refreshes the spec's map and closes its ticket with a dated comment, and the next run prints nothing", () => {
	const sb = githubSandbox();
	assert.equal(sb.run(["publish-decisions", "--roadmap", ROADMAP]).status, 0);
	const second = sb.run(["publish-decisions", "--roadmap", roadmapFile(R2_DONE)]);
	assert.equal(second.status, 0, second.stderr);
	assert.deepEqual(lines(second.stdout), [`map ${ROADMAP_STEM} -> #7`, "close R2 -> #9"]);
	assert.deepEqual(ghCallsOf(sb.calls(), "close"), [
		[
			"issue",
			"close",
			"9",
			"--repo",
			GH_REPO,
			"--comment",
			`Done: decision R2 closed (done) ${today()}`,
		],
	]);
	assert.equal(sb.issue(9).state, "CLOSED");
	assert.equal(sb.issue(10).state, "OPEN");
	const third = sb.run(["publish-decisions", "--roadmap", roadmapFile(R2_DONE)]);
	assert.equal(third.status, 0, third.stderr);
	assert.equal(third.stdout, "");
});

test("github: publish-decisions refuses a stem that belongs to another initiative before any write, by its tickets' titles, then by its spec's title when every ticket matches", () => {
	const sb = githubSandbox();
	const first = conventionalRoadmap(SAMPLE_TEXT);
	const publish = sb.run(["publish-decisions", "--roadmap", first]);
	assert.equal(publish.status, 0, publish.stderr);
	assert.deepEqual(lines(publish.stdout), [
		"publish-spec ROADMAP -> #7",
		"publish-task R1 -> #8",
		"publish-task R2 -> #9",
		"publish-task R3 -> #10",
		"publish-task R4 -> #11",
		"edge R2 -> #9",
		"edge R3 -> #10",
		"edge R3 -> #10",
	]);
	const edits = ghCallsOf(sb.calls(), "edit").length;
	const before = sb.calls().length;

	// Other items under the same file name: the first held ticket that
	// delivers another item refuses, before the spec is even looked up.
	const other = sb.run(["publish-decisions", "--roadmap", conventionalRoadmap(OTHER_ROADMAP)]);
	assert.equal(other.status, 2);
	assert.equal(other.stdout, "");
	assert.equal(
		other.stderr,
		`tracker: ROADMAP task issue R2 delivers "Grill the maintainers on update-prompt behavior" but this initiative's R2 is "Grill the maintainers on telemetry retention"${FOREIGN_STEM_ADVICE}\n`,
		"a refusal carries no resume hint",
	);
	assert.deepEqual(
		sb
			.calls()
			.slice(before)
			.map((argv) => argv.slice(0, 2)),
		[["--version"], ["auth", "status"], ["issue", "list"], ["issue", "list"], ["issue", "list"]],
		"the three task-issue lists, no spec lookup, no write",
	);

	// The same items under another H1: every ticket matches, so the spec the
	// projection would reuse gives the other initiative away by its title.
	const titled = sb.run(["publish-decisions", "--roadmap", conventionalRoadmap(OTHER_TITLE_ONLY)]);
	assert.equal(titled.status, 2);
	assert.equal(titled.stdout, "");
	assert.equal(
		titled.stderr,
		`tracker: ROADMAP spec is titled "Harbor release pipeline" but this initiative is "Harbor telemetry pipeline"${FOREIGN_STEM_ADVICE}\n`,
	);
	assert.deepEqual(
		sb
			.calls()
			.slice(before)
			.map((argv) => argv.slice(0, 2)),
		[
			["--version"],
			["auth", "status"],
			["issue", "list"],
			["issue", "list"],
			["issue", "list"],
			["--version"],
			["auth", "status"],
			["issue", "list"],
			["issue", "list"],
			["issue", "list"],
			["issue", "list"],
		],
		"reads only, across both refusals",
	);
	assert.equal(ghCallsOf(sb.calls().slice(before), "create").length, 0);
	assert.equal(ghCallsOf(sb.calls(), "edit").length, edits);
	assert.deepEqual(ghCallsOf(sb.calls(), "close"), []);
	assert.deepEqual(
		sb.state().issues.map((issue) => issue.state),
		[7, 8, 9, 10, 11].map(() => "OPEN"),
		"no ticket was closed or rewired",
	);

	// The first initiative still republishes as before.
	const again = sb.run(["publish-decisions", "--roadmap", first]);
	assert.equal(again.status, 0, again.stderr);
	assert.equal(again.stdout, "");
	assert.equal(ghCallsOf(sb.calls().slice(before), "create").length, 0);
	assert.equal(ghCallsOf(sb.calls(), "edit").length, edits);
});

test("github: --stem ../x exits 2 before any gh call", () => {
	const before = ghCalls().length;
	const out = ghRun(["frontier", "--stem", "../x"], { cwd: ghRepo });
	assert.equal(out.status, 2);
	assert.match(out.stderr, /^tracker: invalid plan stem "\.\.\/x"/);
	assert.equal(ghCalls().length, before);
});

test("github: a second plan under another stem publishes beside the first, and --stem keeps every command on its own plan", () => {
	// Its own shim sandbox: the tracker starts empty, the spec is #7, and no
	// other test's state can put a task id where this one looks for it.
	const sb = githubSandbox();
	const other = "other-plan";
	const first = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(first.status, 0, first.stderr);
	assert.deepEqual(lines(first.stdout), [
		`publish-spec ${STEM} -> #7`,
		...[1, 2, 3, 4, 5].map((id) => `publish-task ${id} -> #${id + 7}`),
	]);

	// The second plan's task ids (6 to 10) are disjoint from the first's, so
	// an id under the wrong stem is a task the tracker genuinely holds — in
	// another plan.
	const second = sb.run(["publish-tasks", "--spec", disjointPlan(other)]);
	assert.equal(second.status, 0, second.stderr);
	assert.deepEqual(lines(second.stdout), [
		`publish-spec ${other} -> #13`,
		...[6, 7, 8, 9, 10].map((id) => `publish-task ${id} -> #${id + 8}`),
	]);
	const created = ghCallsOf(sb.calls(), "create").slice(7);
	assert.equal(created.length, 5, JSON.stringify(created));
	assert.ok(created.every((argv) => argv[argv.indexOf("--parent") + 1] === "13"));
	for (const number of [14, 15, 16, 17, 18]) {
		assert.match(sb.issue(number).body, new RegExp(`^Spec: ${other}$`, "m"));
	}

	const close = sb.run(["close", "--stem", STEM, "--task", "6"]);
	assert.equal(close.status, 1);
	assert.equal(close.stderr, "tracker: task 6 is not published; run publish-tasks\n");
	const edits = ghCallsOf(sb.calls(), "edit").length;
	const edge = sb.run(["edge", "--stem", STEM, "--task", "7", "--blocked-by", "8"]);
	assert.equal(edge.status, 1);
	assert.equal(edge.stderr, "tracker: task 7 is not published; run publish-tasks\n");
	assert.equal(ghCallsOf(sb.calls(), "edit").length, edits, "no issue edit was recorded");

	const ownIds = sb.run(["edge", "--stem", other, "--task", "7", "--blocked-by", "6"]);
	assert.equal(ownIds.status, 0, ownIds.stderr);
	assert.equal(ownIds.stdout, "edge 7 -> #15\n");
	assert.deepEqual(ghCallsOf(sb.calls(), "edit"), [
		["issue", "edit", "15", "--repo", GH_REPO, "--add-blocked-by", "14"],
	]);
	assert.equal(
		sb.run(["frontier", "--stem", STEM]).stdout,
		"tracker-plan:\n#8\t1\tWrite the shared fixture\n#9\t2\tParse the plan once\n#10\t3\tRender the tracker\n",
		"tracker-plan's own frontier: nothing of other-plan leaks in under its task ids",
	);
	assert.equal(
		sb.run(["frontier", "--stem", other]).stdout,
		`${other}:\n#14\t6\tTask 6 of the disjoint plan\n#16\t8\tTask 8 of the disjoint plan\n#17\t9\tTask 9 of the disjoint plan\n#18\t10\tTask 10 of the disjoint plan\n`,
	);
});

test("limits: a plan of more than 100 wave tasks is refused before any write, on GitHub and locally", () => {
	const plan = generatedPlan(3, 34);
	const before = ghCalls().length;
	const gh = ghRun(["publish-tasks", "--spec", plan], { cwd: ghRepo });
	assert.equal(gh.status, 1);
	assert.equal(gh.stderr, "tracker: refusing to publish: 102 wave tasks, the limit is 100\n");
	assert.equal(gh.stdout, "");
	assert.deepEqual(ghCallsOf(ghCalls().slice(before), "create"), []);

	const fresh = gitRepo();
	const local = run(["publish-tasks", "--spec", plan], { cwd: fresh });
	assert.equal(local.status, 1);
	assert.equal(local.stderr, "tracker: refusing to publish: 102 wave tasks, the limit is 100\n");
	assert.ok(!existsSync(path.join(fresh, ".torus")), "the local store is never created");
	const spec = run(["publish-spec", "--spec", plan], { cwd: fresh });
	assert.equal(spec.status, 1);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nor by publish-spec");
});

test("limits: an initiative of more than 100 planned items is refused before any write, on GitHub and locally, with no resume hint", () => {
	const roadmap = roadmapFile(generatedRoadmap(101));
	const sb = githubSandbox();
	const gh = sb.run(["publish-decisions", "--roadmap", roadmap]);
	assert.equal(gh.status, 1);
	assert.equal(gh.stderr, "tracker: refusing to publish: 101 initiative items, the limit is 100\n");
	assert.equal(gh.stdout, "");
	assert.deepEqual(ghCallsOf(sb.calls(), "create"), []);
	const fresh = gitRepo();
	const local = run(["publish-decisions", "--roadmap", roadmap], { cwd: fresh });
	assert.equal(local.status, 1);
	assert.equal(
		local.stderr,
		"tracker: refusing to publish: 101 initiative items, the limit is 100\n",
	);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "the local store is never created");
});

test("limits: a ticket that would have more than 50 blockers is refused before any write, on GitHub and locally", () => {
	// Wave 2 holds fifty tasks, so task 52 waits on all of them and on task 1.
	const plan = rowBlockersPlan([[null], Array(50).fill(null), ["1"]]);
	const sb = githubSandbox();
	const gh = sb.run(["publish-tasks", "--spec", plan]);
	assert.equal(gh.status, 1);
	assert.equal(
		gh.stderr,
		"tracker: refusing to publish: task 52 would have 51 blockers, the limit is 50\n",
	);
	assert.equal(gh.stdout, "");
	assert.deepEqual(ghCallsOf(sb.calls(), "create"), []);

	const fresh = gitRepo();
	const local = run(["publish-tasks", "--spec", plan], { cwd: fresh });
	assert.equal(local.status, 1);
	assert.equal(
		local.stderr,
		"tracker: refusing to publish: task 52 would have 51 blockers, the limit is 50\n",
	);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "the local store is never created");
	const spec = run(["publish-spec", "--spec", plan], { cwd: fresh });
	assert.equal(spec.status, 1);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nor by publish-spec");
});

test("github: a task the tracker never published exits 1 naming it", () => {
	const out = ghRun(["close", "--stem", STEM, "--task", "F1"], { cwd: ghRepo });
	assert.equal(out.status, 1);
	assert.equal(out.stderr, "tracker: task F1 is not published; run publish-tasks\n");
});

test("github: publish-spec then publish-tasks store specBody and taskIssueBody verbatim, the second printing no spec line", () => {
	const sb = githubSandbox();
	const spec = sb.run(["publish-spec", "--spec", FIXTURE]);
	assert.equal(spec.status, 0, spec.stderr);
	assert.equal(spec.stdout, `publish-spec ${STEM} -> #7\n`);
	const tickets = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(tickets.status, 0, tickets.stderr);
	assert.deepEqual(
		lines(tickets.stdout),
		[1, 2, 3, 4, 5].map((id) => `publish-task ${id} -> #${id + 7}`),
	);
	assert.equal(sb.issue(7).body, specBody(parseSpec(FIXTURE_TEXT), STEM));
	assert.equal(sb.issue(9).body, taskIssueBody(fixtureTask("2"), STEM, 7));
	assert.ok(sb.issue(9).body.includes("\n\nPart of #7\n\n---\n\n"), "the ticket names its spec");
	assert.ok(
		!sb.issue(9).body.split("## Change\n\n")[1].split("\n\n")[0].includes(":28"),
		"a cited path in Change loses its line number",
	);
	assert.match(
		sb.issue(9).body,
		/## References\n\n[^\n]*:103-149/,
		"References keeps its line pointers",
	);
	assert.ok(sb.issue(8).body.includes("extensions/specgrammar.ts"), "the range token's path stays");
	assert.ok(
		!sb.issue(8).body.split("## Change\n\n")[1].split("\n\n")[0].includes(":103-149"),
		"a cited range in Change loses its line numbers",
	);
	const bulleted = sb.issue(10).body;
	assert.equal(bulleted, taskIssueBody(fixtureTask("3"), STEM, 7));
	assert.match(bulleted, /^## QA\n\nHappy path/m);
	for (const key of ["Files", "References", "Executor"]) {
		assert.ok(bulleted.includes(`## ${key}\n`), `task 3's issue misses ${key}`);
	}
});

test("github: publish-tasks on a plan that gained a wave creates only the new tickets, blocked by the wave before", () => {
	const sb = githubSandbox();
	const first = sb.run(["publish-tasks", "--spec", waveOnePlan()]);
	assert.equal(first.status, 0, first.stderr);
	assert.deepEqual(lines(first.stdout), [
		`publish-spec ${STEM} -> #7`,
		...[1, 2, 3].map((id) => `publish-task ${id} -> #${id + 7}`),
	]);
	const before = sb.calls().length;
	const second = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(second.status, 0, second.stderr);
	assert.deepEqual(lines(second.stdout), ["publish-task 4 -> #11", "publish-task 5 -> #12"]);
	const created = ghCallsOf(sb.calls().slice(before), "create");
	assert.deepEqual(
		created.map((argv) => argv[argv.indexOf("--blocked-by") + 1]),
		["8,9,10", "8,9,10"],
	);
	assert.equal(
		sb.run(["frontier", "--stem", STEM]).stdout,
		"tracker-plan:\n#8\t1\tWrite the shared fixture\n#9\t2\tParse the plan once\n#10\t3\tRender the tracker\n",
	);
});

/** The `--blocked-by` value of one `issue create` argv, or null when the create carries none. */
const blockedByOf = (argv) =>
	argv.includes("--blocked-by") ? argv[argv.indexOf("--blocked-by") + 1] : null;

test("github: a task whose row names another task of its own wave is created blocked by that ticket", () => {
	const sb = githubSandbox();
	const out = sb.run(["publish-tasks", "--spec", rowBlockersPlan([[null, "1"]])]);
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), [
		`publish-spec ${STEM} -> #7`,
		"publish-task 1 -> #8",
		"publish-task 2 -> #9",
	]);
	assert.deepEqual(ghCallsOf(sb.calls(), "create").map(blockedByOf), [null, null, "8"]);
	assert.deepEqual(
		[8, 9].map((number) => sb.issue(number).blockedBy),
		[[], [8]],
	);
	assert.equal(sb.run(["frontier", "--stem", STEM]).stdout, "tracker-plan:\n#8\t1\tTask 1\n");
});

test("github: a task naming a task of an earlier wave is created blocked by it once, beside the rest of the wave before", () => {
	const sb = githubSandbox();
	const out = sb.run([
		"publish-tasks",
		"--spec",
		rowBlockersPlan([[null, null], ["2", null], ["1"]]),
	]);
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(ghCallsOf(sb.calls(), "create").map(blockedByOf), [
		null,
		null,
		null,
		"8,9",
		"8,9",
		"8,10,11",
	]);
	assert.deepEqual(sb.issue(12).blockedBy, [8, 10, 11]);
});

test("github: a rerun restates a named edge a reused ticket lacks, and removes no edge", () => {
	const sb = githubSandbox();
	const plan = rowBlockersPlan([[null, "1", null]]);
	const first = sb.run(["publish-tasks", "--spec", rowBlockersPlan([[null]])]);
	assert.equal(first.status, 0, first.stderr);
	const died = sb.run(["publish-tasks", "--spec", plan], { GH_SHIM_FAIL: "wiring" });
	assert.equal(died.status, 1);
	assert.deepEqual(
		[sb.issue(9).parent, sb.issue(9).blockedBy],
		[null, []],
		"the issue landed without its wiring",
	);
	const before = sb.calls().length;
	const rerun = sb.run(["publish-tasks", "--spec", plan]);
	assert.equal(rerun.status, 0, rerun.stderr);
	assert.deepEqual(lines(rerun.stdout), [
		"edge 2 -> #9",
		"parent 2 -> #9",
		"publish-task 3 -> #10",
	]);
	assert.deepEqual(ghCallsOf(sb.calls().slice(before), "edit"), [
		["issue", "edit", "9", "--repo", GH_REPO, "--add-blocked-by", "8"],
		["issue", "edit", "9", "--repo", GH_REPO, "--parent", "7"],
	]);
	// An edge the plan never wrote stays through a rerun.
	const manual = sb.run(["edge", "--stem", STEM, "--task", "3", "--blocked-by", "1"]);
	assert.equal(manual.status, 0, manual.stderr);
	const added = sb.calls().length;
	const silent = sb.run(["publish-tasks", "--spec", plan]);
	assert.equal(silent.status, 0, silent.stderr);
	assert.equal(silent.stdout, "");
	assert.deepEqual(
		sb
			.calls()
			.slice(added)
			.filter((argv) => argv.includes("edit")),
		[],
	);
	assert.deepEqual(
		[8, 9, 10].map((number) => sb.issue(number).blockedBy),
		[[], [8], [8]],
	);
});

test("github: a publish that died between a ticket's create and its wiring is resumed by a rerun that restates the wiring", () => {
	const sb = githubSandbox();
	const first = sb.run(["publish-tasks", "--spec", waveOnePlan()]);
	assert.equal(first.status, 0, first.stderr);

	const died = sb.run(["publish-tasks", "--spec", FIXTURE], { GH_SHIM_FAIL: "wiring" });
	assert.equal(died.status, 1);
	assert.equal(died.stdout, "", "nothing after the spec was published, and nothing is announced");
	assert.match(
		died.stderr,
		/^tracker: gh issue create --repo acme\/widgets --title 4\. Sync checkbox state .* --parent 7 --blocked-by 8,9,10 exited with status 1: GraphQL: addBlockedBy failed\n/,
	);
	assert.match(died.stderr, /\nrerun publish-tasks to resume[^\n]*\n$/);
	const half = sb.issue(11);
	assert.equal(half.title, "4. Sync checkbox state");
	assert.deepEqual(
		[half.parent, half.blockedBy],
		[null, []],
		"the issue landed without its wiring",
	);

	// One edge is restated by hand before the rerun: the rerun then prints
	// only the two blockers the ticket still lacks, never the one it holds,
	// and the parent restatement is unaffected.
	const manual = sb.run(["edge", "--stem", STEM, "--task", "4", "--blocked-by", "1"]);
	assert.equal(manual.status, 0, manual.stderr);
	assert.equal(manual.stdout, "edge 4 -> #11\n");
	assert.deepEqual(sb.issue(11).blockedBy, [8]);

	const before = sb.calls().length;
	const rerun = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(rerun.status, 0, rerun.stderr);
	assert.deepEqual(lines(rerun.stdout), [
		"edge 4 -> #11",
		"edge 4 -> #11",
		"parent 4 -> #11",
		"publish-task 5 -> #12",
	]);
	assert.deepEqual(ghCallsOf(sb.calls().slice(before), "edit"), [
		["issue", "edit", "11", "--repo", GH_REPO, "--add-blocked-by", "9"],
		["issue", "edit", "11", "--repo", GH_REPO, "--add-blocked-by", "10"],
		["issue", "edit", "11", "--repo", GH_REPO, "--parent", "7"],
	]);
	const created = ghCallsOf(sb.calls().slice(before), "create");
	assert.deepEqual(
		created.map((argv) => argv[argv.indexOf("--title") + 1]),
		["5. Surface gap reasons"],
		"ticket 4 is reused, never created twice; only ticket 5, which the dead run never reached, is created",
	);
	assert.deepEqual([sb.issue(11).parent, sb.issue(11).blockedBy], [7, [8, 9, 10]]);
	assert.deepEqual(sb.issue(12).blockedBy, [8, 9, 10]);
	assert.equal(
		sb.run(["frontier", "--stem", STEM]).stdout,
		"tracker-plan:\n#8\t1\tWrite the shared fixture\n#9\t2\tParse the plan once\n#10\t3\tRender the tracker\n",
	);
});

test("github: frontier leaves a ticket blocked by open tickets off the list, and lists it once they have closed", () => {
	const sb = githubSandbox();
	const published = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(published.status, 0, published.stderr);
	assert.deepEqual(
		[11, 12].map((number) => sb.issue(number).blockedBy),
		[
			[8, 9, 10],
			[8, 9, 10],
		],
		"the wave 2 tickets are created blocked by every ticket of wave 1",
	);
	const blocked = sb.run(["frontier"]);
	assert.equal(blocked.status, 0, blocked.stderr);
	assert.equal(
		blocked.stdout,
		"tracker-plan:\n#8\t1\tWrite the shared fixture\n#9\t2\tParse the plan once\n#10\t3\tRender the tracker\n",
		"wave 1 alone: tickets 4 and 5 wait on it",
	);
	for (const id of [1, 2, 3]) {
		const closed = sb.run(["close", "--stem", STEM, "--task", String(id)]);
		assert.equal(closed.status, 0, closed.stderr);
	}
	const unblocked = sb.run(["frontier"]);
	assert.equal(unblocked.status, 0, unblocked.stderr);
	assert.equal(
		unblocked.stdout,
		"tracker-plan:\n#11\t4\tSync checkbox state\n#12\t5\tSurface gap reasons\n",
		"with wave 1 closed, wave 2 is on the frontier",
	);
});

test("github: a second publish-tasks restates no edge: no --add-blocked-by reaches gh, and nothing is printed", () => {
	// A rerun reads each ticket it reuses, to restate only the wiring the
	// tracker lacks. gh refuses a blocked-by it already holds, so a read that
	// saw every ticket unblocked turned the silent rerun into a failure.
	const sb = githubSandbox();
	const first = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(first.status, 0, first.stderr);
	const addBlockedBy = (calls) => calls.filter((argv) => argv.includes("--add-blocked-by"));
	assert.deepEqual(
		addBlockedBy(sb.calls()),
		[],
		"the first publish states its edges on the creates",
	);
	const before = sb.calls().length;
	const second = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(second.status, 0, second.stderr);
	assert.deepEqual(addBlockedBy(sb.calls().slice(before)), [], "the rerun restates no edge");
	assert.deepEqual(ghCallsOf(sb.calls().slice(before), "create"), []);
	assert.equal(second.stdout, "");
});

test("github: an issue list over 1 MiB of stdout still reaches the frontier", () => {
	const sb = githubSandbox();
	const published = sb.run(["publish-tasks", "--spec", FIXTURE]);
	assert.equal(published.status, 0, published.stderr);
	const out = sb.run(["frontier"], { GH_SHIM_HUGE: "1" });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(
		out.stdout,
		"tracker-plan:\n#8\t1\tWrite the shared fixture\n#9\t2\tParse the plan once\n#10\t3\tRender the tracker\n",
	);
	assert.ok(sb.state().hugeBytes > 1024 * 1024, `the shim answered ${sb.state().hugeBytes} bytes`);
});

test("github: publish-tasks removes its body directory, a run that dies after writing one included", () => {
	const sb = githubSandbox();
	// The CLI's own temp directory, so a sibling suite's torus-tracker-*
	// directories cannot move the count.
	const scratch = tmpDir("torus-tracker-cli-tmp-");
	const bodyDirs = () =>
		readdirSync(scratch).filter((name) => name.startsWith("torus-tracker-")).length;
	const before = bodyDirs();
	const first = sb.run(["publish-tasks", "--spec", waveOnePlan()], { TMPDIR: scratch });
	assert.equal(first.status, 0, first.stderr);
	assert.equal(bodyDirs(), before);
	const died = sb.run(["publish-tasks", "--spec", FIXTURE], {
		TMPDIR: scratch,
		GH_SHIM_FAIL: "wiring",
	});
	assert.equal(died.status, 1);
	assert.equal(bodyDirs(), before);
});

/** Where this process's PATH finds git, so a PATH holding only a symlink to it still lets the CLI detect the origin. */
function gitBinary() {
	const found = (process.env.PATH ?? "")
		.split(path.delimiter)
		.map((dir) => path.join(dir, "git"))
		.find((file) => existsSync(file));
	assert.ok(found !== undefined, "git is not on PATH");
	return found;
}

test("github: a missing gh exits 3 naming the version floor", () => {
	// PATH holds only a symlink to git, so the CLI can detect the origin and
	// then find no gh anywhere: the real binary is unreachable, not merely unused.
	const onlyGit = tmpDir("torus-tracker-cli-nogh-");
	symlinkSync(gitBinary(), path.join(onlyGit, "git"));
	const out = run(["init"], { cwd: ghRepo, env: { PATH: onlyGit } });
	assert.equal(out.status, 3);
	assert.equal(out.stderr, "tracker: gh not found: install gh 2.104.0 or newer\ngh --version\n");
});

test("github: attention buckets raw issues and external PRs, and the OWNER-authored PR stays off", () => {
	const sb = githubSandbox();
	const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
	const base = {
		state: "OPEN",
		body: "",
		assignees: [],
		blockedBy: [],
		parent: null,
		comments: [],
	};
	sb.seed([
		{ ...base, number: 101, title: "Old unlabeled", labels: [], createdAt: daysAgo(40) },
		{
			...base,
			number: 102,
			title: "Crash on save",
			labels: ["needs-triage"],
			createdAt: daysAgo(3),
		},
		{
			...base,
			number: 103,
			title: "Fails offline",
			labels: ["needs-info"],
			author: "dana",
			createdAt: daysAgo(30),
			events: [{ event: "labeled", label: { name: "needs-info" }, created_at: daysAgo(10) }],
			comments: [
				{ author: { login: "maintainer" }, createdAt: daysAgo(8) },
				{ author: { login: "dana" }, createdAt: daysAgo(5) },
			],
		},
		{
			...base,
			number: 104,
			title: "Quiet reporter",
			labels: ["needs-info"],
			author: "erin",
			createdAt: daysAgo(30),
			events: [{ event: "labeled", label: { name: "needs-info" }, created_at: daysAgo(10) }],
			comments: [{ author: { login: "erin" }, createdAt: daysAgo(20) }],
		},
		{
			...base,
			isPr: true,
			number: 105,
			title: "External patch",
			labels: [],
			authorAssociation: "CONTRIBUTOR",
			createdAt: daysAgo(20),
		},
		{
			...base,
			isPr: true,
			number: 106,
			title: "Maintainer branch",
			labels: [],
			authorAssociation: "OWNER",
			createdAt: daysAgo(15),
		},
		{
			...base,
			isPr: true,
			number: 107,
			title: "External idea",
			labels: ["needs-triage"],
			authorAssociation: "FIRST_TIME_CONTRIBUTOR",
			createdAt: daysAgo(10),
		},
		{
			...base,
			number: 108,
			title: "Two states",
			labels: ["needs-triage", "needs-info"],
			createdAt: daysAgo(8),
		},
		{
			...base,
			number: 109,
			title: "Plan ticket",
			labels: ["torus:task", "ready-for-agent"],
			createdAt: daysAgo(1),
		},
	]);

	// Oldest first per bucket: #104's reporter spoke before the label went
	// on, so it lands in no bucket; #106 is an insider PR and #109 a plan
	// ticket, so both stay off; #108's two state labels make it a conflict.
	const out = sb.run(["attention"]);
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), [
		"unlabeled (2):",
		"#101\t[issue]\t40d\tOld unlabeled",
		"#105\t[PR]\t20d\tExternal patch",
		"needs-triage (2):",
		"#107\t[PR]\t10d\tExternal idea\tneeds-triage",
		"#102\t[issue]\t3d\tCrash on save\tneeds-triage",
		"needs-info with reporter activity (1):",
		"#103\t[issue]\t30d\tFails offline\tneeds-info",
		"conflicts (1):",
		"#108\t[issue]\t8d\tTwo states\tneeds-triage + needs-info",
	]);

	// Bucket three read the events of every issue carrying needs-info,
	// including the conflict (#108), and nothing else reached the endpoint.
	assert.deepEqual(
		sb
			.calls()
			.filter((argv) => argv[0] === "api")
			.map((argv) => argv[1]),
		[
			"repos/acme/widgets/issues/103/events",
			"repos/acme/widgets/issues/104/events",
			"repos/acme/widgets/issues/108/events",
		],
	);
});

test("github: the shim recognized every gh call the CLI made", () => {
	const unknownCalls = ghCalls().filter((argv) => argv[0] === "UNKNOWN");
	assert.deepEqual(unknownCalls, []);
});

// ---- launcher ----

test("the launcher re-execs itself under --experimental-strip-types on a node without default stripping", {
	skip: !process.features.typescript && "this node has no default type stripping to turn off",
}, () => {
	const fresh = gitRepo();
	const out = run(["init"], { cwd: fresh, node: ["--no-experimental-strip-types"] });
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), ["kind local", "labels ensured 0"]);
});

test("the launcher and every tracker module reference nothing under runtime/", () => {
	const trackerDir = path.join(root, "extensions", "tracker");
	const modules = readdirSync(trackerDir)
		.filter((name) => name.endsWith(".ts"))
		.map((name) => path.join(trackerDir, name));
	assert.ok(modules.includes(path.join(trackerDir, "cli.ts")));
	for (const file of [CLI, ...modules]) {
		assert.ok(
			!readFileSync(file, "utf8").includes("runtime/"),
			`${path.relative(root, file)} mentions runtime/`,
		);
	}
});

// Every static specifier a module names: `import ... from "x"`, `import type ... from
// "x"`, `export ... from "x"`, a bare `import "x"`, and a dynamic `import("x")`.
const SPECIFIER_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g;

/** `entry` and every module its relative imports reach, each with the specifiers it names. */
function importClosure(entry) {
	const closure = new Map();
	const pending = [entry];
	while (pending.length > 0) {
		const file = pending.pop();
		if (closure.has(file)) continue;
		const specifiers = [...readFileSync(file, "utf8").matchAll(SPECIFIER_RE)].map(
			(match) => match[1],
		);
		closure.set(file, specifiers);
		for (const specifier of specifiers) {
			if (specifier.startsWith(".")) pending.push(path.resolve(path.dirname(file), specifier));
		}
	}
	return closure;
}

test("the CLI's import closure stays under extensions/ and node:, and the launcher targets extensions/tracker/cli.ts", () => {
	const extensions = path.join(root, "extensions");
	const entry = path.join(extensions, "tracker", "cli.ts");
	const closure = importClosure(entry);
	assert.ok(closure.size >= 10, `the closure holds ${closure.size} files`);
	for (const [file, specifiers] of closure) {
		const rel = path.relative(root, file);
		assert.ok(rel.startsWith(`extensions${path.sep}`), `${rel} sits outside extensions/`);
		for (const specifier of specifiers) {
			if (specifier.startsWith(".")) {
				const target = path.relative(extensions, path.resolve(path.dirname(file), specifier));
				assert.ok(
					target.startsWith("..") === false &&
						target.endsWith(".ts") &&
						existsSync(path.resolve(extensions, target)),
					`${rel} imports ${specifier}, which is not a .ts file under extensions/`,
				);
			} else {
				assert.ok(specifier.startsWith("node:"), `${rel} imports the bare specifier ${specifier}`);
			}
		}
	}

	const launcher = readFileSync(CLI, "utf8");
	const target = /import\(\s*pathToFileURL\(\s*path\.join\(([^)]*)\)/.exec(launcher);
	assert.ok(target !== null, "the launcher no longer imports pathToFileURL(path.join(...))");
	const segments = [...target[1].matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
	assert.deepEqual(segments, ["..", "..", "..", "extensions", "tracker", "cli.ts"]);
	assert.equal(path.resolve(path.dirname(CLI), ...segments), entry);
});

test("labels prints the resolved vocabulary, one group role label line per role, in vocabulary order", () => {
	const fresh = gitRepo();
	const out = run(["labels"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.deepEqual(
		lines(out.stdout),
		[
			"kind spec torus:spec",
			"kind task torus:task",
			"execution gap torus:gap",
			"state needs-triage needs-triage",
			"state needs-info needs-info",
			"state ready-for-agent ready-for-agent",
			"state ready-for-human ready-for-human",
			"state wontfix wontfix",
			"category bug bug",
			"category enhancement enhancement",
			"decision decision torus:decision",
			"decision research torus:decision/research",
			"decision prototype torus:decision/prototype",
			"decision grilling torus:decision/grilling",
			"decision task torus:decision/task",
		],
		"fifteen roles under the defaults, each role wearing its own name",
	);
});

test("labels prints the names a project override resolved, and leaves the rest at their defaults", () => {
	const fresh = gitRepo();
	mkdirSync(path.join(fresh, ".torus"), { recursive: true });
	writeFileSync(
		path.join(fresh, ".torus", "config.json"),
		JSON.stringify({
			tracker: {
				kind: "local",
				labels: {
					state: { "needs-triage": "triage:new" },
					decision: { research: "torus:decision/spike" },
				},
			},
		}),
	);
	const out = run(["labels"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	const printed = lines(out.stdout);
	assert.equal(printed.filter((line) => line.startsWith("state needs-triage ")).length, 1);
	assert.ok(
		printed.includes("state needs-triage triage:new"),
		"the renamed role prints its resolved name",
	);
	assert.ok(printed.includes("decision research torus:decision/spike"));
	assert.ok(
		printed.includes("state needs-info needs-info"),
		"a role the override leaves out keeps its default",
	);
	assert.ok(
		printed.includes("kind spec torus:spec"),
		"a group the override never names keeps its defaults",
	);
});

test("labels reads only: no .torus directory, no pointer, and no new file in the repository root", () => {
	const fresh = gitRepo();
	const before = readdirSync(fresh).sort();
	const out = run(["labels"], { cwd: fresh });
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(readdirSync(fresh).sort(), before, "the repository root gains no file");
	assert.equal(existsSync(path.join(fresh, ".torus")), false, "no store and no config");
	assert.equal(existsSync(path.join(fresh, "docs")), false, "no pointer: only init writes it");
});
