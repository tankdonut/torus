import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Sandbox first, before any import that could reach extensions/fsutil.ts
// (the tests/tracker.test.mjs convention): TORUS_HOME derives every state
// path, and ambient TORUS_* exports from the running session must not leak
// in. Every case spawns the real launcher, skills/torus-tracker/bin/
// tracker.mjs, as its own process under plain node with a scrubbed
// environment, so the CLI's whole import graph is exercised the way a skill
// invokes it.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-tracker-cli-test-"));
delete process.env.TORUS_STATE_DIR;
delete process.env.TORUS_SCRATCH_DIR;
delete process.env.TORUS_TRACKER;
process.env.TORUS_HOME = HOME;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(root, "skills", "torus-tracker", "bin", "tracker.mjs");
const FIXTURE = path.join(root, "tests", "fixtures", "tracker-plan.md");
const STEM = "tracker-plan";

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

/** What a spawned CLI sees: no engine-child marker, TORUS_HOME in the sandbox, and nothing of this session's tracker state. */
function cliEnv(extra) {
	const env = { ...process.env };
	for (const name of [
		"TORUS_ENGINE_CHILD",
		"TORUS_STATE_DIR",
		"TORUS_SCRATCH_DIR",
		"TORUS_TRACKER",
		"TORUS_TRACKER_BOOTSTRAPPED",
	]) {
		delete env[name];
	}
	env.TORUS_HOME = HOME;
	return { ...env, ...extra };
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
const store = path.join(repo, ".torus", "issues", STEM);

/** The ticket file of `ref` in the store, found by its `NN-` prefix whatever the slug. */
function ticketFile(dir, ref) {
	const prefix = `${String(ref).padStart(2, "0")}-`;
	const name = readdirSync(dir).find((entry) => entry.startsWith(prefix));
	assert.ok(name !== undefined, `no ticket file for #${ref} under ${dir}`);
	return path.join(dir, name);
}

/** The store's files with their bytes, to prove a write-free run. */
function snapshot(dir) {
	return Object.fromEntries(
		readdirSync(dir)
			.sort()
			.map((name) => [name, readFileSync(path.join(dir, name), "utf8")]),
	);
}

test("local: init prints the kind and ensures no labels, writing nothing", () => {
	const out = run(["init"], { cwd: repo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.deepEqual(lines(out.stdout), ["kind local", "labels ensured 0"]);
	assert.ok(!existsSync(path.join(repo, ".torus")), "init leaves the repository untouched");
});

test("local: publish-spec then publish-tickets write the spec and one file per wave task", () => {
	const spec = run(["publish-spec", "--plan", FIXTURE], { cwd: repo });
	assert.equal(spec.status, 0, spec.stderr);
	assert.equal(spec.stdout, "publish-spec tracker-plan -> #0\n");
	assert.match(readFileSync(path.join(store, "spec.md"), "utf8"), /^Plan: tracker-plan$/m);

	const tickets = run(["publish-tickets", "--plan", FIXTURE], { cwd: repo });
	assert.equal(tickets.status, 0, tickets.stderr);
	assert.deepEqual(
		lines(tickets.stdout),
		[1, 2, 3, 4, 5].map((id) => `publish-ticket ${id} -> #${id}`),
	);
	const names = readdirSync(store).sort();
	assert.equal(names.length, 6, `spec plus five tickets, got ${names.join(", ")}`);
	assert.equal(names.at(-1), "spec.md");
	assert.deepEqual(
		names.slice(0, 5).map((name) => name.slice(0, 3)),
		["01-", "02-", "03-", "04-", "05-"],
	);
	const last = readFileSync(ticketFile(store, 5), "utf8");
	assert.match(last, /^Plan: tracker-plan$/m);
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
	const first = run(["sync", "--plan", FIXTURE], { cwd: repo });
	assert.equal(first.status, 0, first.stderr);
	assert.equal(first.stdout, "close 4 -> #4\nblock 5 -> #5\n");
	const closed = readFileSync(ticketFile(store, 4), "utf8");
	assert.match(closed, /^Status: closed$/m);
	assert.ok(closed.includes(`- ${today()} Done: task 4 closed ${today()}`), closed);
	const gap = readFileSync(ticketFile(store, 5), "utf8");
	assert.match(gap, /^Status: gap$/m);
	assert.ok(gap.includes("Gap: fixture gap"), gap);

	const second = run(["sync", "--plan", FIXTURE], { cwd: repo });
	assert.equal(second.status, 0, second.stderr);
	assert.equal(second.stdout, "sync: no changes\n");
});

test("local: a second publish-tickets finds every ticket and writes nothing", () => {
	const before = snapshot(store);
	const out = run(["publish-tickets", "--plan", FIXTURE], { cwd: repo });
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
	assert.equal(out.stderr, "tracker: task 9 is not published; run publish-tickets\n");
});

// ---- failures ----

test("failure: sync before publish-tickets exits 1 on the first finished task with no ticket", () => {
	const fresh = gitRepo();
	const out = run(["sync", "--plan", FIXTURE], { cwd: fresh });
	assert.equal(out.status, 1);
	assert.equal(out.stderr, "tracker: task 4 is not published; run publish-tickets\n");
	assert.equal(out.stdout, "");
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");
});

test("failure: close with neither --plan nor --stem exits 2 with a usage hint naming them", () => {
	const out = run(["close", "--task", "1"], { cwd: repo });
	assert.equal(out.status, 2);
	assert.equal(out.stdout, "");
	assert.match(
		out.stderr,
		/^usage: tracker close .*\(--plan <file> or --stem <name> is missing\)\n$/,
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

test("failure: a plan without its Stopping condition fails the lint and nothing is written", () => {
	const fresh = gitRepo();
	const plan = path.join(tmpDir("torus-tracker-cli-plan-"), "tracker-plan.md");
	writeFileSync(plan, readFileSync(FIXTURE, "utf8").replace("## Stopping condition\n", ""));
	const out = run(["publish-spec", "--plan", plan], { cwd: fresh });
	assert.equal(out.status, 2);
	assert.equal(out.stderr, `${plan}:0: no Stopping condition section\n`);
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
	const out = run(["publish-tickets", "--plan", plan], { cwd: fresh });
	assert.equal(out.status, 1);
	assert.equal(
		out.stderr,
		"tracker: task 2 appears more than once in the plan; publish-tickets refuses\n",
	);
	assert.ok(!existsSync(path.join(fresh, ".torus")), "nothing is written");
});

test("failure: a missing plan file exits 1 naming it", () => {
	const plan = path.join(repo, "no-such-plan.md");
	const out = run(["publish-tickets", "--plan", plan], { cwd: repo });
	assert.equal(out.status, 1);
	assert.match(out.stderr, /^tracker: plan file .*no-such-plan\.md could not be read: ENOENT/);
});

test("failure: TORUS_TRACKER=off reports off, exits 0, and writes nothing", () => {
	const fresh = gitRepo();
	const out = run(["publish-tickets", "--plan", FIXTURE], {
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

test("failure: TORUS_TRACKER=github on a repository without a GitHub origin exits 3 before any gh call", () => {
	const out = run(["init"], { cwd: repo, env: { TORUS_TRACKER: "github" } });
	assert.equal(out.status, 3);
	assert.match(out.stderr, /^tracker: kind is github but origin is not a GitHub remote/);
});

// ---- github backend ----

// A stand-in for `gh` that can never reach GitHub: every answer comes from
// the JSON state file GH_SHIM_STATE names (created when missing, issues
// numbered from `next`), and every argv is appended to GH_SHIM_LOG as one
// JSON line. An argv it does not recognize is recorded as UNKNOWN and exits
// 1. The tests put its directory first on PATH, so the spawned CLI's `gh`
// is this file and nothing falls through to a real binary.
const GH_SHIM = String.raw`#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const REPO = "acme/widgets";
const argv = process.argv.slice(2);
const logFile = process.env.GH_SHIM_LOG;
const stateFile = process.env.GH_SHIM_STATE;

function record(entry) {
	if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
}
function unknown() {
	record(["UNKNOWN"].concat(argv));
	process.stderr.write("gh shim: unknown argv " + JSON.stringify(argv) + "\n");
	process.exit(1);
}
if (!logFile || !stateFile || argv.length === 0) unknown();

if (argv[0] === "--version") {
	if (argv.length !== 1) unknown();
	process.stdout.write("gh version 2.104.0 (2026-11-16)\n");
	record(argv);
	process.exit(0);
}

const VALUE_OPTIONS = new Set([
	"--repo", "--title", "--label", "--body-file", "--parent", "--blocked-by",
	"--json", "--limit", "--state", "--color", "--description", "--comment",
	"--add-assignee", "--add-label", "--add-blocked-by",
]);
const options = {};
const words = [];
for (let i = 0; i < argv.length; i += 1) {
	const arg = argv[i];
	if (VALUE_OPTIONS.has(arg)) {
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

let state = { next: 7, labels: [], issues: [] };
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
		body: entry.body,
		assignees: entry.assignees.map((login) => ({ login })),
		labels: entry.labels.map((name) => ({ name })),
		blockedBy: entry.blockedBy.map((number) => ({ number })),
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
function fields() {
	return option("--json").split(",");
}
function done() {
	fs.writeFileSync(stateFile, JSON.stringify(state));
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
	process.stdout.write(JSON.stringify(state.labels.map((name) => ({ name }))) + "\n");
	record(argv);
	process.exit(0);
}
if (noun === "label" && verb === "create" && words.length === 3) {
	option("--color");
	if (state.labels.includes(target)) unknown();
	state.labels.push(target);
	done();
}
if (noun === "issue" && verb === "create" && words.length === 2) {
	const title = option("--title");
	const label = option("--label");
	const text = bodyFile();
	const parent = options["--parent"];
	const blocked = options["--blocked-by"];
	if (parent !== undefined && !state.issues.some((candidate) => String(candidate.number) === parent)) {
		unknown();
	}
	if (blocked !== undefined && !/^\d+(,\d+)*$/.test(blocked)) unknown();
	const number = state.next;
	state.next += 1;
	state.issues.push({
		number,
		title,
		state: "OPEN",
		body: text,
		labels: [label],
		assignees: [],
		blockedBy: blocked === undefined ? [] : blocked.split(",").map(Number),
		comments: [],
	});
	fs.writeFileSync(stateFile, JSON.stringify(state));
	process.stdout.write("https://github.com/" + REPO + "/issues/" + number + "\n");
	record(argv);
	process.exit(0);
}
if (noun === "issue" && verb === "list" && words.length === 2) {
	option("--state");
	const label = option("--label");
	const out = state.issues
		.filter((candidate) => candidate.labels.includes(label))
		.map((candidate) => project(candidate, fields()));
	process.stdout.write(JSON.stringify(out) + "\n");
	record(argv);
	process.exit(0);
}
if (noun === "issue" && verb === "edit" && words.length === 3) {
	const found = issue(target);
	const label = options["--add-label"];
	const assignee = options["--add-assignee"];
	const blocker = options["--add-blocked-by"];
	if (label === undefined && assignee === undefined && blocker === undefined) unknown();
	if (label !== undefined && !found.labels.includes(label)) found.labels.push(label);
	if (assignee !== undefined) found.assignees.push(assignee);
	if (blocker !== undefined) {
		if (!/^\d+$/.test(blocker)) unknown();
		if (!found.blockedBy.includes(Number(blocker))) found.blockedBy.push(Number(blocker));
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

const GH_REPO = "acme/widgets";
const shimDir = tmpDir("torus-tracker-cli-gh-");
writeFileSync(path.join(shimDir, "gh"), GH_SHIM);
chmodSync(path.join(shimDir, "gh"), 0o755);
// The shim has no extension, so node reads it as CommonJS unless a nearer package.json says otherwise.
writeFileSync(path.join(shimDir, "package.json"), '{ "type": "commonjs" }\n');
const GH_LOG = path.join(shimDir, "gh-calls.log");
const GH_STATE = path.join(shimDir, "gh-state.json");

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
function ghCalls() {
	if (!existsSync(GH_LOG)) return [];
	return readFileSync(GH_LOG, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line));
}

function ghState() {
	return JSON.parse(readFileSync(GH_STATE, "utf8"));
}

/** The shim's record of one issue, by its number. */
function ghIssue(number) {
	const found = ghState().issues.find((entry) => entry.number === number);
	assert.ok(found !== undefined, `the shim holds no issue #${number}`);
	return found;
}

function same(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}

const ghRepo = gitRepo(`git@github.com:${GH_REPO}.git`);

test("github: init prints the kind, the repo, and the three labels it created", () => {
	const out = ghRun(["init"], { cwd: ghRepo });
	assert.equal(out.status, 0, out.stderr);
	assert.equal(out.stderr, "");
	assert.deepEqual(lines(out.stdout), ["kind github", "repo acme/widgets", "labels ensured 3"]);
	const created = ghCalls().filter((argv) => argv[0] === "label" && argv[1] === "create");
	assert.deepEqual(
		created.map((argv) => argv[2]),
		["torus:spec", "torus:ticket", "torus:gap"],
	);
	assert.deepEqual(created[0].slice(3), [
		"--repo",
		GH_REPO,
		"--color",
		"5319E7",
		"--description",
		"A torus plan published as the parent issue",
	]);
	assert.deepEqual(ghState().labels, ["torus:spec", "torus:ticket", "torus:gap"]);
	assert.deepEqual(ghCalls().slice(0, 3), [
		["--version"],
		["auth", "status"],
		["label", "list", "--repo", GH_REPO, "--json", "name", "--limit", "200"],
	]);
});

test("github: publish-tickets creates the spec, then tickets under it that the wave before blocks", () => {
	const before = ghCalls().length;
	const out = ghRun(["publish-tickets", "--plan", FIXTURE], { cwd: ghRepo });
	assert.equal(out.status, 0, out.stderr);
	assert.deepEqual(lines(out.stdout), [
		"publish-spec tracker-plan -> #7",
		...[1, 2, 3, 4, 5].map((id) => `publish-ticket ${id} -> #${id + 7}`),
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
	assert.match(ghIssue(7).body, /^Plan: tracker-plan\n\n## Destination$/m);
	assert.ok(ghIssue(7).body.includes("- [ ] 1. Write the shared fixture"));
	assert.match(ghIssue(12).body, /^Plan: tracker-plan$/m);
	assert.match(ghIssue(12).body, /^Task: 5$/m);
	assert.match(ghIssue(12).body, /^Wave: 2$/m);
	assert.deepEqual(
		issues.slice(1).map((entry) => entry.blockedBy),
		[[], [], [], [8, 9, 10], [8, 9, 10]],
	);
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
	assert.equal(out.stdout, "claim 1 -> #8\n");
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
	const out = ghRun(["sync", "--plan", FIXTURE], { cwd: ghRepo });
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
	assert.deepEqual(ghIssue(12).labels, ["torus:ticket", "torus:gap"]);
	assert.deepEqual(ghIssue(12).comments, ["Gap: fixture gap"]);
	const second = ghRun(["sync", "--plan", FIXTURE], { cwd: ghRepo });
	assert.equal(second.status, 0, second.stderr);
	assert.equal(second.stdout, "sync: no changes\n");
});

test("github: a second publish-tickets reads the tracker, creates nothing, and prints nothing", () => {
	const before = ghCalls().length;
	const out = ghRun(["publish-tickets", "--plan", FIXTURE], { cwd: ghRepo });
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
	assert.deepEqual(ghIssue(10).labels, ["torus:ticket", "torus:gap"]);
});

test("github: --stem ../x exits 2 before any gh call", () => {
	const before = ghCalls().length;
	const out = ghRun(["frontier", "--stem", "../x"], { cwd: ghRepo });
	assert.equal(out.status, 2);
	assert.match(out.stderr, /^tracker: invalid plan stem "\.\.\/x"/);
	assert.equal(ghCalls().length, before);
});

test("github: a task the tracker never published exits 1 naming it", () => {
	const out = ghRun(["close", "--stem", STEM, "--task", "F1"], { cwd: ghRepo });
	assert.equal(out.status, 1);
	assert.equal(out.stderr, "tracker: task F1 is not published; run publish-tickets\n");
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
