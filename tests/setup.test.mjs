import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Sandbox first, before any import that could reach extensions/fsutil.ts
// (the tests/tracker.test.mjs convention): TORUS_HOME derives every state
// path, and ambient TORUS_* exports from the running session must not leak
// in. Each test then swaps process.env for its own fixture (TORUS_HOME, PATH,
// TORUS_TRACKER) and restores it afterwards, as tests/doctor-state.test.mjs
// does. The module under test has no injection interface: it reaches git, gh,
// and the config files through the real modules against the fixture.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-setup-test-"));
delete process.env.TORUS_STATE_DIR;
delete process.env.TORUS_SCRATCH_DIR;
delete process.env.TORUS_TRACKER;
process.env.TORUS_HOME = HOME;

const { formatCheckReport } = await import("../extensions/checks.ts");
const setup = await import("../extensions/setup/index.ts");
const registry = await import("../extensions/registry.ts");
const { PR_TEMPLATE_BODY, addTrackerReference, collectSetupChecks, scopeDraft, workTreeRoot } =
	setup;

// ---- fixture ----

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

/** Where this process's PATH finds git, so a PATH holding only a symlink to it still lets the module run git. */
function gitBinary() {
	const found = (process.env.PATH ?? "")
		.split(path.delimiter)
		.map((dir) => path.join(dir, "git"))
		.find((file) => existsSync(file));
	assert.ok(found !== undefined, "git is not on PATH");
	return found;
}

const tmpDirs = [];
function tmpDir(prefix) {
	const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
	tmpDirs.push(dir);
	return dir;
}

after(() => {
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
	rmSync(HOME, { recursive: true, force: true });
});

const ORIGIN = "https://github.com/acme/widgets.git";
const REFERENCE = "@docs/agents/tracker.md";

/**
 * The gh stub, the only gh on PATH: `--version` prints the given version,
 * `auth status` exits as `authenticated` says, `label list` prints `[]`, and
 * every other call exits 0. With SETUP_GH_LOG set, each call first appends
 * its arguments as one line to that file.
 */
function writeGhStub(file, { version = "2.104.0", authenticated = true, createExit = 0 } = {}) {
	writeFileSync(
		file,
		[
			"#!/bin/sh",
			'if [ -n "$SETUP_GH_LOG" ]; then echo "$@" >> "$SETUP_GH_LOG"; fi',
			'case "$1" in',
			`\t--version) echo "gh version ${version} (stub)";;`,
			`\tauth) [ "$2" = status ] && exit ${authenticated ? 0 : 1};;`,
			'\tlabel) [ "$2" = list ] && echo "[]";;',
			"esac",
			`[ "$1" = label ] && [ "$2" = create ] && exit ${createExit}`,
			"exit 0",
			"",
		].join("\n"),
	);
	chmodSync(file, 0o755);
}

/**
 * A fresh `git init -q` repository named `widgets` (no commit needed) with
 * the GitHub origin and an AGENTS.md without the reference, and nothing
 * else. `base` also holds `home`, the sandbox TORUS_HOME (no config.json
 * until a test writes one), and `bin`, the whole PATH the module runs under:
 * a symlink to the real git and, unless `gh` is null, the gh stub built from
 * it. `origin` null leaves the repository without a remote.
 */
function fixture({ origin = ORIGIN, gh = {} } = {}) {
	const base = tmpDir("torus-setup-");
	const repo = path.join(base, "widgets");
	mkdirSync(repo);
	git(repo, "init", "-q");
	if (origin !== null) git(repo, "remote", "add", "origin", origin);
	writeFileSync(path.join(repo, "AGENTS.md"), "# widgets\n\nRun the tests before every commit.\n");
	const home = path.join(base, "home");
	mkdirSync(home);
	const bin = path.join(base, "bin");
	mkdirSync(bin);
	symlinkSync(gitBinary(), path.join(bin, "git"));
	if (gh !== null) writeGhStub(path.join(bin, "gh"), gh);
	return { base, repo, home, bin };
}

/** Write a file under the repository, creating its directory; a markdown file defaults to a title line. */
function write(fx, relative, content = `# ${path.basename(relative)}\n`) {
	const file = path.join(fx.repo, relative);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, content);
	return file;
}

function projectConfig(fx, config) {
	return write(fx, ".torus/config.json", `${JSON.stringify(config)}\n`);
}

function userConfig(fx, config) {
	return writeFileSync(path.join(fx.home, "config.json"), `${JSON.stringify(config)}\n`);
}

/** The bare fixture with every onboarding artifact in place and two automode rules in the user config. */
function readyFixture() {
	const fx = fixture();
	write(fx, "docs/agents/tracker.md");
	write(fx, "AGENTS.md", `# widgets\n\nRun the tests before every commit.\n\n${REFERENCE}\n`);
	write(fx, "docs/SCOPE.md");
	write(fx, "GLOSSARY.md");
	write(fx, "docs/adr/0001-name-the-ts-file.md");
	write(fx, "docs/adr/0002-share-the-checks.md");
	write(fx, ".github/PULL_REQUEST_TEMPLATE.md");
	projectConfig(fx, {});
	write(fx, ".pi/lsp-client.json", "{}\n");
	userConfig(fx, { automode: { allow: ["npm test", "npm run lint"] } });
	return fx;
}

/** What the module sees of the environment for one test: the fixture's sandbox home and PATH, no inherited tracker kind, and no wait between two GitHub writes (as tests/tracker-cli.test.mjs pins the CLI). */
function setupEnv(fx, extra = {}) {
	return {
		TORUS_HOME: fx.home,
		PATH: fx.bin,
		TORUS_TRACKER: undefined,
		TORUS_TRACKER_SPACING_MS: "0",
		...extra,
	};
}

async function withEnv(overrides, run) {
	const saved = new Map();
	const unset = new Set();
	for (const [name, value] of Object.entries(overrides)) {
		if (Object.hasOwn(process.env, name)) saved.set(name, process.env[name]);
		else unset.add(name);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	try {
		return await run();
	} finally {
		for (const [name, value] of saved) process.env[name] = value;
		for (const name of unset) delete process.env[name];
	}
}

// ---- the checks ----

/** `collectSetupChecks` on `cwd` under the fixture's environment; `extra` adds variables, or removes one as undefined. */
const collect = (fx, cwd, extra) => withEnv(setupEnv(fx, extra), () => collectSetupChecks(cwd));

/** The `pr template` line once the default template sits at `.github/PULL_REQUEST_TEMPLATE.md`. */
const prTemplateOk = {
	name: "pr template",
	status: "ok",
	detail: ".github/PULL_REQUEST_TEMPLATE.md present",
};

/** The ten lines of the bare fixture as the contract writes them; only the root path comes from the fixture. */
function bareChecks(repo) {
	return [
		{ name: "repository", status: "ok", detail: `work tree widgets at ${repo}` },
		{ name: "tracker", status: "ok", detail: "github (acme/widgets)" },
		{
			name: "tracker pointer",
			status: "fail",
			detail: "missing: agents find no backend or vocabulary",
			next: "run tracker init",
			owner: "command",
		},
		{ name: "gh", status: "ok", detail: "gh 2.104.0, authenticated" },
		{
			name: "pr template",
			status: "warn",
			detail: "missing: pull request bodies fall back to the agent's shape",
			next: "create the default PR template",
			owner: "command",
		},
		{
			name: "AGENTS.md",
			status: "warn",
			detail: "present, without the @docs/agents/tracker.md reference",
			next: "append @docs/agents/tracker.md to AGENTS.md",
			owner: "command",
		},
		{
			name: "scope bar",
			status: "warn",
			detail: "missing: issue triage falls back to the README's scope",
			next: "draft docs/SCOPE.md",
			owner: "command",
		},
		{
			name: "project files",
			status: "ok",
			detail: "GLOSSARY.md absent, 0 ADRs, .torus/config.json absent",
		},
		{
			name: "lsp config",
			status: "warn",
			detail: "absent",
			next: "run torus-lsp-setup",
			owner: "session",
		},
		{
			name: "automode rules",
			status: "warn",
			detail: "no automode rules",
			next: "run /automode setup",
			owner: "session",
		},
	];
}

test("a bare repository reports ten checks in order, each line that is not ok with its next step and owner", async () => {
	const fx = fixture();
	assert.deepEqual(await collect(fx, fx.repo), bareChecks(fx.repo));
});

test("a pointer without the reference keeps the AGENTS.md warn, and Apply covers both writes", async () => {
	// This repository's own state before the reference landed: the pointer is
	// there, so only the reference is missing, and one Apply still runs init.
	const fx = fixture();
	write(fx, "docs/agents/tracker.md");
	const checks = await collect(fx, fx.repo);
	const expected = bareChecks(fx.repo);
	expected[2] = { name: "tracker pointer", status: "ok", detail: "docs/agents/tracker.md present" };
	assert.deepEqual(checks, expected);
	const { dialogs } = await runFlow(fx, fx.repo, { select: [DONE] });
	assert.equal(dialogs[0].shown[0], APPLY_BOTH);
});

test("a tracker config warning is joined into the tracker line after the backend", async () => {
	const fx = fixture();
	const file = write(fx, ".torus/config.json", "not json\n");
	const checks = await collect(fx, fx.repo);
	assert.equal(checks[1].status, "ok");
	assert.ok(
		checks[1].detail.startsWith("github (acme/widgets); "),
		`the backend leads the detail: ${checks[1].detail}`,
	);
	assert.ok(
		checks[1].detail.includes(file) && checks[1].detail.includes("not valid JSON"),
		`the loader's refusal names the file and the reason: ${checks[1].detail}`,
	);
});

test("a repository with every artifact in place reports ten ok lines", async () => {
	const fx = readyFixture();
	assert.deepEqual(await collect(fx, fx.repo), [
		{ name: "repository", status: "ok", detail: `work tree widgets at ${fx.repo}` },
		{ name: "tracker", status: "ok", detail: "github (acme/widgets)" },
		{ name: "tracker pointer", status: "ok", detail: "docs/agents/tracker.md present" },
		{ name: "gh", status: "ok", detail: "gh 2.104.0, authenticated" },
		prTemplateOk,
		{ name: "AGENTS.md", status: "ok", detail: "references @docs/agents/tracker.md" },
		{ name: "scope bar", status: "ok", detail: "docs/SCOPE.md present" },
		{
			name: "project files",
			status: "ok",
			detail: "GLOSSARY.md present, 2 ADRs, .torus/config.json present",
		},
		{ name: "lsp config", status: "ok", detail: ".pi/lsp-client.json present" },
		{ name: "automode rules", status: "ok", detail: "2 rules in the user config" },
	]);
	// An ADR counts when it sits directly under docs/adr; a nested file does not.
	write(fx, "docs/adr/drafts/0003.md");
	assert.equal(
		(await collect(fx, fx.repo)).at(-3).detail,
		"GLOSSARY.md present, 2 ADRs, .torus/config.json present",
	);
});

test("a repository without a remote is a local tracker and reports no gh line", async () => {
	const fx = fixture({ origin: null });
	const checks = await collect(fx, fx.repo);
	assert.deepEqual(
		checks.map((check) => check.name),
		[
			"repository",
			"tracker",
			"tracker pointer",
			"AGENTS.md",
			"scope bar",
			"project files",
			"lsp config",
			"automode rules",
		],
	);
	assert.deepEqual(checks[1], {
		name: "tracker",
		status: "ok",
		detail: "local (no GitHub remote; tickets live under docs/issues/)",
	});
});

test("tracker.kind off reads off, needs no pointer, and asks for no reference", async () => {
	const fx = fixture({ origin: null });
	projectConfig(fx, { tracker: { kind: "off" } });
	const checks = await collect(fx, fx.repo);
	assert.deepEqual(checks.slice(0, 6), [
		{ name: "repository", status: "ok", detail: `work tree widgets at ${fx.repo}` },
		{ name: "tracker", status: "ok", detail: "off (tracker.kind is off)" },
		{ name: "tracker pointer", status: "ok", detail: "off: no pointer needed" },
		{ name: "AGENTS.md", status: "ok", detail: "off: nothing to reference" },
		{
			name: "scope bar",
			status: "warn",
			detail: "missing: issue triage falls back to the README's scope",
			next: "draft docs/SCOPE.md",
			owner: "command",
		},
		{
			name: "project files",
			status: "ok",
			detail: "GLOSSARY.md absent, 0 ADRs, .torus/config.json present",
		},
	]);
	assert.ok(
		!checks.some((check) => check.name === "pr template"),
		"the pr template line is absent with the tracker off",
	);
});

test("tracker.kind github without a GitHub origin fails the tracker line and the rest still runs", async () => {
	const fx = fixture({ origin: null });
	projectConfig(fx, { tracker: { kind: "github" } });
	const bare = bareChecks(fx.repo);
	// The gh stub is on PATH here; the gh line is dropped because the backend is unknown.
	assert.deepEqual(await collect(fx, fx.repo), [
		bare[0],
		{
			name: "tracker",
			status: "fail",
			detail: "tracker.kind is github but origin is not GitHub",
			next: "point origin at GitHub or set tracker.kind to local",
			owner: "you",
		},
		bare[2],
		bare[5],
		bare[6],
		{ ...bare[7], detail: "GLOSSARY.md absent, 0 ADRs, .torus/config.json present" },
		bare[8],
		bare[9],
	]);
});

test("an unknown tracker.kind fails the tracker line naming the kind", async () => {
	const fx = fixture();
	projectConfig(fx, { tracker: { kind: "gitlab" } });
	const checks = await collect(fx, fx.repo);
	assert.equal(checks.length, 8);
	assert.deepEqual(checks[1], {
		name: "tracker",
		status: "fail",
		detail: "tracker.kind gitlab is not github, local, or off",
		next: "set tracker.kind to github, local, or off",
		owner: "you",
	});
});

test("a directory outside a work tree reports the repository fail alone", async () => {
	const fx = fixture();
	const plain = tmpDir("torus-setup-plain-");
	assert.deepEqual(await collect(fx, plain), [
		{ name: "repository", status: "fail", detail: "not a git repository: /setup configures one" },
	]);
});

test("a core.worktree redirect outside the checkout reports the repository fail alone", async () => {
	const fx = fixture();
	const elsewhere = path.join(fx.base, "elsewhere");
	mkdirSync(elsewhere);
	git(fx.repo, "config", "core.worktree", elsewhere);
	// rev-parse answers the redirect target, so the session directory sits outside the reported root.
	assert.equal(git(fx.repo, "rev-parse", "--show-toplevel"), elsewhere);
	assert.deepEqual(await collect(fx, fx.repo), [
		{
			name: "repository",
			status: "fail",
			detail:
				"work-tree root rejected: the session's directory is outside the work tree — /setup writes only inside the checkout",
		},
	]);
});

test("a work-tree root without a .git entry reports the repository fail alone", async () => {
	const fx = fixture();
	const plain = path.join(fx.repo, "plain");
	mkdirSync(plain);
	git(fx.repo, "config", "core.worktree", plain);
	// rev-parse answers the plain directory from inside it, and it holds no .git entry.
	assert.equal(git(plain, "rev-parse", "--show-toplevel"), plain);
	assert.deepEqual(await collect(fx, plain), [
		{
			name: "repository",
			status: "fail",
			detail:
				"work-tree root rejected: no .git entry at the work-tree root — /setup writes only inside the checkout",
		},
	]);
});

test("a .git file at the root, as a worktree link file is, passes the repository check", async () => {
	const fx = fixture();
	const link = path.join(fx.base, "link");
	mkdirSync(link);
	writeFileSync(path.join(link, ".git"), `gitdir: ${path.join(fx.repo, ".git")}\n`);
	assert.equal(git(link, "rev-parse", "--show-toplevel"), link);
	const checks = await collect(fx, link);
	assert.deepEqual(checks[0], {
		name: "repository",
		status: "ok",
		detail: `work tree link at ${link}`,
	});
});

test("a session in a subdirectory reports the repository, every file read from its root", async () => {
	const fx = fixture();
	const dir = path.dirname(write(fx, "packages/core/README.md"));
	// Both would satisfy their line if the lookup started from the subdirectory.
	write(fx, "packages/core/AGENTS.md", `# core\n\n${REFERENCE}\n`);
	write(fx, "packages/core/docs/SCOPE.md");
	assert.deepEqual(await collect(fx, dir), bareChecks(fx.repo));
});

test("an inherited GIT_DIR does not redirect the work-tree lookup", async () => {
	const fx = fixture();
	const dir = path.dirname(write(fx, "packages/core/README.md"));
	assert.deepEqual(
		await collect(fx, dir, { GIT_DIR: path.join(fx.repo, ".git") }),
		bareChecks(fx.repo),
	);
});

test("workTreeRoot is the root git names inside a work tree and null outside one", async () => {
	const fx = fixture();
	const plain = tmpDir("torus-setup-plain-");
	assert.equal(await withEnv(setupEnv(fx), () => workTreeRoot(fx.repo)), fx.repo);
	assert.equal(await withEnv(setupEnv(fx), () => workTreeRoot(plain)), null);
});

// ---- gh and the automode rules ----

const ghFail = (detail, next) => ({ name: "gh", status: "fail", detail, next, owner: "you" });

/** The bare nine lines with the gh line (the fourth) replaced. */
const withGh = (fx, line) =>
	bareChecks(fx.repo).map((check, index) => (index === 3 ? line : check));

test("gh older than the floor fails the gh line naming both versions", async () => {
	const fx = fixture({ gh: { version: "2.103.0" } });
	assert.deepEqual(
		await collect(fx, fx.repo),
		withGh(fx, ghFail("gh 2.103.0 is older than 2.104.0", "upgrade gh")),
	);
});

test("an unauthenticated gh fails the gh line", async () => {
	const fx = fixture({ gh: { authenticated: false } });
	assert.deepEqual(
		await collect(fx, fx.repo),
		withGh(fx, ghFail("gh is not authenticated", "run gh auth login")),
	);
});

test("no gh on PATH fails the gh line", async () => {
	const fx = fixture({ gh: null });
	assert.deepEqual(
		await collect(fx, fx.repo),
		withGh(fx, ghFail("gh is not on PATH", "install gh")),
	);
});

test("two automode rules read as two rules in the user config", async () => {
	const fx = fixture();
	userConfig(fx, { automode: { allow: ["npm test"], deny: ["rm -rf /"] } });
	const checks = await collect(fx, fx.repo);
	assert.deepEqual(checks.at(-1), {
		name: "automode rules",
		status: "ok",
		detail: "2 rules in the user config",
	});
});

test("a user config without an automode section reads the warn with its next step", async () => {
	const fx = fixture();
	userConfig(fx, {});
	const checks = await collect(fx, fx.repo);
	assert.deepEqual(checks.at(-1), {
		name: "automode rules",
		status: "warn",
		detail: "no automode rules",
		next: "run /automode setup",
		owner: "session",
	});
});

test("a malformed automode section reads the warn carrying the loader's warning", async () => {
	const fx = fixture();
	userConfig(fx, { automode: ["npm test"] });
	const checks = await collect(fx, fx.repo);
	assert.deepEqual(checks.at(-1), {
		name: "automode rules",
		status: "warn",
		detail: 'config: "automode" in config.json is not an object; using the default',
		next: "fix the user config",
		owner: "you",
	});
});

// ---- the reference line ----

test("addTrackerReference appends after the last line, or nothing once the reference stands alone", () => {
	assert.equal(
		addTrackerReference("# widgets\n\nRun the tests before every commit."),
		"\n@docs/agents/tracker.md\n",
	);
	assert.equal(addTrackerReference("# widgets\n"), "@docs/agents/tracker.md\n");
	assert.equal(addTrackerReference(`# widgets\n\n${REFERENCE}\n`), null);
	assert.equal(addTrackerReference(`# widgets\n\n${REFERENCE}\n\nRun the tests.\n`), null);
	assert.equal(addTrackerReference(`Read ${REFERENCE} first.\n`), "@docs/agents/tracker.md\n");
});

// ---- the report ----

test("formatCheckReport carries next and owner on a line that is not ok, and nothing on an ok line", () => {
	const report = formatCheckReport("torus setup: widgets", [
		{
			name: "lsp config",
			status: "ok",
			detail: ".pi/lsp-client.json present",
			next: "never shown",
			owner: "session",
		},
		{
			name: "tracker pointer",
			status: "fail",
			detail: "missing",
			next: "run tracker init",
			owner: "command",
		},
		{ name: "gh", status: "fail", detail: "gh is not on PATH", owner: "you" },
		{ name: "lsp config", status: "warn", detail: "absent", next: "run torus-lsp-setup" },
		{ name: "automode rules", status: "warn", detail: "no automode rules", owner: "session" },
	]);
	assert.equal(
		report,
		[
			"torus setup: widgets — 5 checks: 2 fail, 2 warn",
			"✓ lsp config: .pi/lsp-client.json present",
			"✗ tracker pointer: missing (next: run tracker init; owner: this command)",
			"✗ gh: gh is not on PATH (owner: you)",
			"⚠ lsp config: absent (next: run torus-lsp-setup)",
			"⚠ automode rules: no automode rules (owner: the session)",
		].join("\n"),
	);
});

test("the setup report opens with the repository name and the counts", async () => {
	const fx = fixture();
	const report = formatCheckReport("torus setup: widgets", await collect(fx, fx.repo));
	assert.ok(report.startsWith("torus setup: widgets — 10 checks: 1 fail, 5 warn\n"), report);
});

// ---- the command ----

function makePi() {
	const commands = {};
	return {
		commands,
		registerCommand: (name, definition) => {
			commands[name] = definition;
		},
	};
}

/** A session context for the handler: `hasUI` as given, a recording `notify`, a `select` that answers `answer`, and the session `cwd`. */
function makeCtx(cwd, { hasUI = false, answer } = {}) {
	return makeUiCtx(cwd, { hasUI, select: answer === undefined ? [] : [answer] });
}

/**
 * A session context with a UI, for the interactive flow: `hasUI` as given
 * (true unless said otherwise), and `select`, `input`, and `editor` each
 * answering from its script in turn; past the script a dialog goes
 * unanswered. A scripted answer may be a function, run when its dialog
 * opens, whose result is the answer. `notify` records every call as
 * `{ message, type }`, and every dialog call as `{ kind, title, shown }`:
 * `shown` is the options, the placeholder, or the prefill.
 */
function makeUiCtx(cwd, { hasUI = true, select = [], input = [], editor = [] } = {}) {
	const notifications = [];
	const dialogs = [];
	const dialog = (kind, script) => {
		const answers = [...script];
		return async (title, shown) => {
			dialogs.push({ kind, title, shown });
			const answer = answers.shift();
			return typeof answer === "function" ? answer() : answer;
		};
	};
	const ctx = {
		hasUI,
		ui: {
			notify: (message, type) => {
				notifications.push({ message, type });
			},
			select: dialog("select", select),
			input: dialog("input", input),
			editor: dialog("editor", editor),
			setStatus: () => {},
		},
		cwd,
	};
	return { ctx, notifications, dialogs };
}

/** Load the extension into a fresh registry and run `/setup` once from the session `ctx`, under the fixture's environment plus `extra`. */
async function runCommand(fx, ctx, extra = {}) {
	const pi = makePi();
	await withEnv(setupEnv(fx, { TORUS_PLATFORM: undefined, ...extra }), async () => {
		setup.default(pi);
		await pi.commands.setup.handler("", ctx);
	});
	return pi.commands.setup;
}

/** Run `/setup` once from `cwd` under the fixture's environment. */
async function runSetup(fx, cwd, options) {
	const { ctx, notifications } = makeCtx(cwd, options);
	const command = await runCommand(fx, ctx);
	return { command, notifications };
}

/** Every custom message the roster's message sender received during a run. */
const sent = [];

/** Run `/setup` interactively from `cwd` with the scripted dialog answers, the roster's message sender captured into `sent`. */
async function runFlow(fx, cwd, script = {}, extra) {
	const { ctx, notifications, dialogs } = makeUiCtx(cwd, script);
	registry.setCustomSender((message, options) => sent.push({ message, options }));
	try {
		await runCommand(fx, ctx, extra);
	} finally {
		registry.setCustomSender(() => {});
	}
	return { notifications, dialogs };
}

/** Every file under `dir` by hash and every symlink by target, keyed by relative path. */
function snapshot(dir) {
	const files = {};
	const walk = (current, prefix) => {
		const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		for (const entry of entries) {
			const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			const file = path.join(current, entry.name);
			if (entry.isDirectory()) walk(file, rel);
			else if (entry.isSymbolicLink()) files[rel] = `link:${readlinkSync(file)}`;
			else files[rel] = createHash("sha256").update(readFileSync(file)).digest("hex");
		}
	};
	walk(dir, "");
	return files;
}

const RERUN = "rerun in an interactive session to write";

test("in a headless session the setup command notifies once with the report and the rerun hint, and writes nothing", async () => {
	const fx = fixture();
	const before = snapshot(fx.base);
	const { command, notifications } = await runSetup(fx, fx.repo);
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0].type, "info");
	assert.equal(
		notifications[0].message,
		`${formatCheckReport("torus setup: widgets", bareChecks(fx.repo))}\n${RERUN}`,
	);
	assert.ok(command.description !== undefined && !command.description.includes("\n"));
	assert.deepEqual(snapshot(fx.base), before);
});

test("outside a work tree the setup command names the directory and reports the one fail", async () => {
	const fx = fixture();
	const plain = path.join(tmpDir("torus-setup-plain-"), "notes");
	mkdirSync(plain);
	const { notifications } = await runSetup(fx, plain);
	assert.equal(notifications.length, 1);
	assert.equal(
		notifications[0].message,
		`torus setup: notes — 1 checks: 1 fail, 0 warn\n✗ repository: not a git repository: /setup configures one\n${RERUN}`,
	);
});

test("in an interactive session the setup command notifies once with the report alone", async () => {
	const fx = fixture();
	const before = snapshot(fx.base);
	const { notifications } = await runSetup(fx, fx.repo, { hasUI: true });
	assert.equal(notifications.length, 1);
	assert.equal(
		notifications[0].message,
		formatCheckReport("torus setup: widgets", bareChecks(fx.repo)),
	);
	assert.deepEqual(snapshot(fx.base), before);
});

// ---- the scope draft ----

test("scopeDraft is the heading, a blank line, and the paragraph, and nothing else", () => {
	assert.equal(
		scopeDraft("Widgets renders dashboards. It does not accept server-side state."),
		"# Scope\n\nWidgets renders dashboards. It does not accept server-side state.",
	);
});

// ---- the interactive flow ----

const TITLE = "torus setup: choose what to do";
const APPLY_INIT = "Apply: run tracker init";
const APPLY_INIT_REFERENCE = `${APPLY_INIT}, add @docs/agents/tracker.md to AGENTS.md`;
const APPLY_BOTH = `${APPLY_INIT_REFERENCE}, create the default PR template`;
const DRAFT_SCOPE = "Draft docs/SCOPE.md";
const LOCATIONS = "Set the artifact locations";
const LOCATIONS_TITLE = "torus setup: the two artifact locations";
const KEEP_LOCATIONS = "Keep the defaults (store docs/issues, initiatives docs/initiatives)";
const CUSTOM_LOCATIONS = "Set custom paths";
const HAND_OFF = "Hand the rest to the session";
const DONE = "Done";

test("a headless session gets the report and the rerun hint, and opens no dialog", async () => {
	const fx = fixture();
	const before = snapshot(fx.base);
	const { notifications, dialogs } = await runFlow(fx, fx.repo, {
		hasUI: false,
		select: [APPLY_BOTH],
		input: ["A paragraph."],
		editor: ["# Scope"],
	});
	assert.deepEqual(dialogs, []);
	assert.deepEqual(notifications, [
		{
			message: `${formatCheckReport("torus setup: widgets", bareChecks(fx.repo))}\n${RERUN}`,
			type: "info",
		},
	]);
	assert.deepEqual(snapshot(fx.base), before);
});

test("Done, or an unanswered dialog, ends the command with no further call and no write", async () => {
	const fx = fixture();
	const before = snapshot(fx.base);
	const report = formatCheckReport("torus setup: widgets", bareChecks(fx.repo));
	const done = await runFlow(fx, fx.repo, { select: [DONE, APPLY_BOTH] });
	assert.deepEqual(done.dialogs, [
		{ kind: "select", title: TITLE, shown: [APPLY_BOTH, DRAFT_SCOPE, LOCATIONS, HAND_OFF, DONE] },
	]);
	assert.deepEqual(done.notifications, [{ message: report, type: "warning" }]);
	const unanswered = await runFlow(fx, fx.repo, { select: [undefined, APPLY_BOTH] });
	assert.deepEqual(unanswered.dialogs, done.dialogs);
	assert.deepEqual(unanswered.notifications, done.notifications);
	assert.deepEqual(snapshot(fx.base), before);
});

test("outside a work tree the report is a warning and no dialog opens", async () => {
	const fx = fixture();
	const plain = path.join(tmpDir("torus-setup-plain-"), "notes");
	mkdirSync(plain);
	const { notifications, dialogs } = await runFlow(fx, plain, { select: [APPLY_BOTH] });
	assert.deepEqual(notifications, [
		{
			message:
				"torus setup: notes — 1 checks: 1 fail, 0 warn\n✗ repository: not a git repository: /setup configures one",
			type: "warning",
		},
	]);
	assert.deepEqual(dialogs, []);
});

test("a work-tree root that does not contain the session reports the warning and opens no dialog", async () => {
	const fx = fixture();
	const elsewhere = path.join(fx.base, "elsewhere");
	mkdirSync(elsewhere);
	git(fx.repo, "config", "core.worktree", elsewhere);
	const before = snapshot(fx.base);
	const { notifications, dialogs } = await runFlow(fx, fx.repo, { select: [APPLY_BOTH] });
	assert.deepEqual(notifications, [
		{
			message:
				"torus setup: elsewhere — 1 checks: 1 fail, 0 warn\n✗ repository: work-tree root rejected: the session's directory is outside the work tree — /setup writes only inside the checkout",
			type: "warning",
		},
	]);
	assert.deepEqual(dialogs, []);
	assert.deepEqual(snapshot(fx.base), before);
});

test("a work-tree root without a .git entry reports the warning and opens no dialog", async () => {
	const fx = fixture();
	const plain = path.join(fx.repo, "plain");
	mkdirSync(plain);
	git(fx.repo, "config", "core.worktree", plain);
	const before = snapshot(fx.base);
	const { notifications, dialogs } = await runFlow(fx, plain, { select: [APPLY_BOTH] });
	assert.deepEqual(notifications, [
		{
			message:
				"torus setup: plain — 1 checks: 1 fail, 0 warn\n✗ repository: work-tree root rejected: no .git entry at the work-tree root — /setup writes only inside the checkout",
			type: "warning",
		},
	]);
	assert.deepEqual(dialogs, []);
	assert.deepEqual(snapshot(fx.base), before);
});

test("a repository with nothing left to do is information, and the dialog offers the locations question beside Done", async () => {
	const fx = readyFixture();
	const { notifications, dialogs } = await runFlow(fx, fx.repo, { select: [DONE] });
	assert.deepEqual(
		notifications.map(({ type }) => type),
		["info"],
	);
	assert.ok(
		notifications[0].message.startsWith("torus setup: widgets — 10 checks: 0 fail, 0 warn\n"),
	);
	assert.deepEqual(dialogs, [{ kind: "select", title: TITLE, shown: [LOCATIONS, DONE] }]);
});

// ---- Apply ----

/** The ten lines once `Apply` ran on the bare fixture: the pointer is there, AGENTS.md references it, the template is written, and the rest is as it was. */
function appliedChecks(repo) {
	const after = bareChecks(repo);
	after[2] = { name: "tracker pointer", status: "ok", detail: "docs/agents/tracker.md present" };
	after[4] = prTemplateOk;
	after[5] = { name: "AGENTS.md", status: "ok", detail: "references @docs/agents/tracker.md" };
	return after;
}

test("Apply runs tracker init and appends the AGENTS.md reference behind one confirmation, then shows the report again", async () => {
	const fx = fixture();
	const log = path.join(fx.base, "gh.log");
	const { notifications, dialogs } = await runFlow(
		fx,
		fx.repo,
		{ select: [APPLY_BOTH, DONE] },
		{ SETUP_GH_LOG: log },
	);
	assert.deepEqual(dialogs, [
		{ kind: "select", title: TITLE, shown: [APPLY_BOTH, DRAFT_SCOPE, LOCATIONS, HAND_OFF, DONE] },
		{ kind: "select", title: TITLE, shown: [APPLY_INIT, DRAFT_SCOPE, LOCATIONS, HAND_OFF, DONE] },
	]);
	assert.ok(
		existsSync(path.join(fx.repo, "docs", "agents", "tracker.md")),
		"tracker init writes the pointer",
	);
	const created = readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line.startsWith("label create "));
	assert.equal(created.length, 15);
	assert.equal(
		readFileSync(path.join(fx.repo, "AGENTS.md"), "utf8"),
		`# widgets\n\nRun the tests before every commit.\n${REFERENCE}\n`,
	);
	assert.equal(
		readFileSync(path.join(fx.repo, ".github", "PULL_REQUEST_TEMPLATE.md"), "utf8"),
		PR_TEMPLATE_BODY,
	);
	assert.deepEqual(notifications, [
		{ message: formatCheckReport("torus setup: widgets", bareChecks(fx.repo)), type: "warning" },
		{ message: "tracker init: kind github; repo acme/widgets; labels ensured 15", type: "info" },
		{ message: "AGENTS.md: reference added", type: "info" },
		{ message: ".github/PULL_REQUEST_TEMPLATE.md written", type: "info" },
		{ message: formatCheckReport("torus setup: widgets", appliedChecks(fx.repo)), type: "info" },
	]);
});

test("the re-collection after Apply reuses the run's gh probe: no probe runs past the init's labels", async () => {
	const fx = fixture();
	const log = path.join(fx.base, "gh.log");
	await runFlow(fx, fx.repo, { select: [APPLY_BOTH, DONE] }, { SETUP_GH_LOG: log });
	const lines = readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line !== "");
	// One probe from the command's facts and one inside the init's backend
	// check; the report rebuild after the writes reuses the first, so the log
	// ends on the labels and carries no third `--version`.
	assert.equal(lines.filter((line) => line === "--version").length, 2, lines.join(" | "));
	assert.match(lines[lines.length - 1], /^label create/);
});

test("a symlinked AGENTS.md refuses the reference append, reports it at the dialog, and writes nothing through the link", async () => {
	const fx = fixture();
	write(fx, "docs/agents/tracker.md");
	// The template sits already, so the Apply run writes nothing new anywhere
	// and the snapshot stays clean.
	write(fx, ".github/PULL_REQUEST_TEMPLATE.md", "# custom\n");
	const target = path.join(fx.base, "agents-elsewhere.md");
	writeFileSync(target, "# widgets, elsewhere\n");
	rmSync(path.join(fx.repo, "AGENTS.md"));
	symlinkSync(target, path.join(fx.repo, "AGENTS.md"));
	const before = snapshot(fx.base);
	const linked = bareChecks(fx.repo);
	linked[2] = { name: "tracker pointer", status: "ok", detail: "docs/agents/tracker.md present" };
	linked[4] = prTemplateOk;
	const report = formatCheckReport("torus setup: widgets", linked);
	const { notifications, dialogs } = await runFlow(fx, fx.repo, { select: [APPLY_BOTH, DONE] });
	assert.deepEqual(notifications, [
		{ message: report, type: "info" },
		{ message: "tracker init: kind github; repo acme/widgets; labels ensured 15", type: "info" },
		{ message: "setup: AGENTS.md is a symbolic link — refused", type: "warning" },
		{ message: report, type: "info" },
	]);
	assert.deepEqual(
		dialogs.map(({ kind }) => kind),
		["select", "select"],
		"the flow returns to the dialog",
	);
	assert.equal(
		readFileSync(target, "utf8"),
		"# widgets, elsewhere\n",
		"nothing was appended through the link",
	);
	assert.deepEqual(snapshot(fx.base), before);
});

test("a symlinked .github/PULL_REQUEST_TEMPLATE.md refuses the write, reports it at the dialog, and writes nothing through the link", async () => {
	// The check follows the link, so a target that is there reads ok and the
	// write is never offered; a link with a missing target reads warn, and
	// the write refuses on the symlink before it touches anything.
	const fx = fixture();
	write(fx, "docs/agents/tracker.md");
	mkdirSync(path.join(fx.repo, ".github"));
	const target = path.join(fx.base, "template-elsewhere.md");
	symlinkSync(target, path.join(fx.repo, ".github", "PULL_REQUEST_TEMPLATE.md"));
	const before = snapshot(fx.base);
	const linked = bareChecks(fx.repo);
	linked[2] = { name: "tracker pointer", status: "ok", detail: "docs/agents/tracker.md present" };
	const report = formatCheckReport("torus setup: widgets", linked);
	// The reference append succeeds here, so only the template line stays at warn.
	const afterReference = [...linked];
	afterReference[5] = {
		name: "AGENTS.md",
		status: "ok",
		detail: "references @docs/agents/tracker.md",
	};
	const written = formatCheckReport("torus setup: widgets", afterReference);
	const { notifications, dialogs } = await runFlow(fx, fx.repo, { select: [APPLY_BOTH, DONE] });
	assert.deepEqual(notifications, [
		{ message: report, type: "info" },
		{ message: "tracker init: kind github; repo acme/widgets; labels ensured 15", type: "info" },
		{ message: "AGENTS.md: reference added", type: "info" },
		{
			message: "setup: .github/PULL_REQUEST_TEMPLATE.md is a symbolic link — refused",
			type: "warning",
		},
		{ message: written, type: "info" },
	]);
	assert.deepEqual(
		dialogs.map(({ kind }) => kind),
		["select", "select"],
		"the flow returns to the dialog",
	);
	assert.ok(!existsSync(target), "nothing was written through the link");
	assert.equal(readlinkSync(path.join(fx.repo, ".github", "PULL_REQUEST_TEMPLATE.md")), target);
	// The reference append is the one write that lands here; every other byte,
	// above all the template link, is unchanged.
	assert.deepEqual(
		{ ...snapshot(fx.base), "widgets/AGENTS.md": before["widgets/AGENTS.md"] },
		before,
	);
});

test("a second Apply names tracker init alone, and AGENTS.md, the pointer, and the template stay byte-identical", async () => {
	const fx = fixture();
	const log = path.join(fx.base, "gh.log");
	await runFlow(fx, fx.repo, { select: [APPLY_BOTH, DONE] }, { SETUP_GH_LOG: log });
	const agents = readFileSync(path.join(fx.repo, "AGENTS.md"));
	const pointer = readFileSync(path.join(fx.repo, "docs", "agents", "tracker.md"));
	const template = readFileSync(path.join(fx.repo, ".github", "PULL_REQUEST_TEMPLATE.md"), "utf8");
	assert.equal(template, PR_TEMPLATE_BODY, "the first Apply wrote the default body");
	const { notifications, dialogs } = await runFlow(
		fx,
		fx.repo,
		{ select: [APPLY_INIT, DONE] },
		{ SETUP_GH_LOG: log },
	);
	assert.deepEqual(dialogs[0], {
		kind: "select",
		title: TITLE,
		shown: [APPLY_INIT, DRAFT_SCOPE, LOCATIONS, HAND_OFF, DONE],
	});
	const report = formatCheckReport("torus setup: widgets", appliedChecks(fx.repo));
	assert.deepEqual(notifications, [
		{ message: report, type: "info" },
		{ message: "tracker init: kind github; repo acme/widgets; labels ensured 15", type: "info" },
		{ message: report, type: "info" },
	]);
	assert.deepEqual(readFileSync(path.join(fx.repo, "AGENTS.md")), agents);
	assert.deepEqual(readFileSync(path.join(fx.repo, "docs", "agents", "tracker.md")), pointer);
	assert.equal(
		readFileSync(path.join(fx.repo, ".github", "PULL_REQUEST_TEMPLATE.md"), "utf8"),
		template,
	);
});

test("without gh on PATH, Apply reports the refused tracker init and skips the AGENTS.md reference", async () => {
	const fx = fixture({ gh: null });
	const agents = readFileSync(path.join(fx.repo, "AGENTS.md"));
	const ghMissing = withGh(fx, ghFail("gh is not on PATH", "install gh"));
	const report = formatCheckReport("torus setup: widgets", ghMissing);
	// The template write still runs, so the second report reads it ok.
	const written = formatCheckReport(
		"torus setup: widgets",
		ghMissing.map((check, index) => (index === 4 ? prTemplateOk : check)),
	);
	const { notifications, dialogs } = await runFlow(fx, fx.repo, { select: [APPLY_BOTH, DONE] });
	assert.deepEqual(notifications, [
		{ message: report, type: "warning" },
		{
			message:
				"tracker init refused (exit 3): tracker: gh not found: install gh 2.104.0 or newer\ngh --version",
			type: "error",
		},
		{ message: "AGENTS.md: reference skipped, no tracker pointer", type: "warning" },
		{ message: ".github/PULL_REQUEST_TEMPLATE.md written", type: "info" },
		{ message: written, type: "warning" },
	]);
	assert.deepEqual(dialogs[1].shown, [
		APPLY_INIT_REFERENCE,
		DRAFT_SCOPE,
		LOCATIONS,
		HAND_OFF,
		DONE,
	]);
	assert.deepEqual(readFileSync(path.join(fx.repo, "AGENTS.md")), agents);
	assert.ok(!existsSync(path.join(fx.repo, "docs")), "no pointer was written");
});

test("an init failure that is not a refusal reports tracker init failed, skips the reference, and writes nothing", async () => {
	// init gets past its once-per-run check, then the first `label create` exits
	// 1: the way a real gh failure behind that check reaches the command.
	const fx = fixture({ gh: { createExit: 1 } });
	const log = path.join(fx.base, "gh.log");
	const agents = readFileSync(path.join(fx.repo, "AGENTS.md"));
	const { notifications, dialogs } = await runFlow(
		fx,
		fx.repo,
		{ select: [APPLY_BOTH, DONE] },
		{ SETUP_GH_LOG: log },
	);
	assert.equal(notifications[0].type, "warning");
	assert.match(notifications[1].message, /^tracker init failed \(1\): /);
	assert.ok(
		notifications[1].message.includes("\ngh label create "),
		"the failed argv is replayed on its own line",
	);
	assert.equal(notifications[1].type, "error");
	assert.equal(notifications[2].message, "AGENTS.md: reference skipped, no tracker pointer");
	assert.equal(notifications[2].type, "warning");
	assert.equal(notifications[3].message, ".github/PULL_REQUEST_TEMPLATE.md written");
	assert.equal(notifications[3].type, "info");
	// The template write still runs, so the second report reads it ok.
	const afterTemplate = bareChecks(fx.repo).map((check, index) =>
		index === 4 ? prTemplateOk : check,
	);
	assert.deepEqual(notifications[4], {
		message: formatCheckReport("torus setup: widgets", afterTemplate),
		type: "warning",
	});
	assert.deepEqual(dialogs[1].shown, [
		APPLY_INIT_REFERENCE,
		DRAFT_SCOPE,
		LOCATIONS,
		HAND_OFF,
		DONE,
	]);
	const created = readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line.startsWith("label create "));
	assert.equal(created.length, 1, "init stops at the first failed label create");
	assert.deepEqual(readFileSync(path.join(fx.repo, "AGENTS.md")), agents);
	assert.ok(!existsSync(path.join(fx.repo, "docs")), "no pointer was written");
});

test("a successful init without a pointer skips the reference: the decision re-reads the pointer, not the exit status", async () => {
	const fx = fixture();
	// `docs` is a regular file, so init's pointer write fails and init still
	// exits 0: only a fresh read of the pointer can decide the reference.
	writeFileSync(path.join(fx.repo, "docs"), "");
	const agents = readFileSync(path.join(fx.repo, "AGENTS.md"));
	const { notifications, dialogs } = await runFlow(fx, fx.repo, { select: [APPLY_BOTH, DONE] });
	assert.deepEqual(notifications[0], {
		message: formatCheckReport("torus setup: widgets", bareChecks(fx.repo)),
		type: "warning",
	});
	assert.deepEqual(notifications[1], {
		message: "tracker init: kind github; repo acme/widgets; labels ensured 15",
		type: "info",
	});
	assert.equal(notifications[2].message, "AGENTS.md: reference skipped, no tracker pointer");
	assert.equal(notifications[2].type, "warning");
	assert.equal(notifications[3].message, ".github/PULL_REQUEST_TEMPLATE.md written");
	assert.equal(notifications[3].type, "info");
	// The template write still runs, so the second report reads it ok.
	const afterTemplate = bareChecks(fx.repo).map((check, index) =>
		index === 4 ? prTemplateOk : check,
	);
	assert.deepEqual(notifications[4], {
		message: formatCheckReport("torus setup: widgets", afterTemplate),
		type: "warning",
	});
	assert.deepEqual(dialogs[1].shown, [
		APPLY_INIT_REFERENCE,
		DRAFT_SCOPE,
		LOCATIONS,
		HAND_OFF,
		DONE,
	]);
	assert.deepEqual(readFileSync(path.join(fx.repo, "AGENTS.md")), agents);
	assert.ok(
		statSync(path.join(fx.repo, "docs")).isFile(),
		"docs stays a file; no pointer appeared",
	);
	assert.ok(!existsSync(path.join(fx.repo, "docs", "agents")));
});

test("with the tracker off, Apply names no write for it: the scope bar and the session lines remain", async () => {
	const fx = fixture({ origin: null });
	projectConfig(fx, { tracker: { kind: "off" } });
	const { dialogs } = await runFlow(fx, fx.repo, { select: [DONE] });
	assert.deepEqual(dialogs, [
		{ kind: "select", title: TITLE, shown: [DRAFT_SCOPE, HAND_OFF, DONE] },
	]);
});

// ---- Draft docs/SCOPE.md ----

/** The bare ten lines once docs/SCOPE.md is in place. */
function scopedChecks(repo) {
	const after = bareChecks(repo);
	after[6] = { name: "scope bar", status: "ok", detail: "docs/SCOPE.md present" };
	return after;
}

test("Draft docs/SCOPE.md asks for a paragraph, shows the draft in the editor, and writes the edited text under docs/", async () => {
	const fx = fixture();
	const edited =
		"# Scope\n\nWidgets renders dashboards. It does not accept server-side state, ever.\n";
	const { notifications, dialogs } = await runFlow(fx, fx.repo, {
		select: [DRAFT_SCOPE, DONE],
		input: ["Widgets renders dashboards. It does not accept server-side state."],
		editor: [edited],
	});
	assert.deepEqual(dialogs, [
		{ kind: "select", title: TITLE, shown: [APPLY_BOTH, DRAFT_SCOPE, LOCATIONS, HAND_OFF, DONE] },
		{
			kind: "input",
			title: "Scope: one paragraph on what widgets does and does not accept",
			shown: undefined,
		},
		{
			kind: "editor",
			title: "docs/SCOPE.md: edit before it is written",
			shown: "# Scope\n\nWidgets renders dashboards. It does not accept server-side state.",
		},
		{ kind: "select", title: TITLE, shown: [APPLY_BOTH, LOCATIONS, HAND_OFF, DONE] },
	]);
	assert.equal(readFileSync(path.join(fx.repo, "docs", "SCOPE.md"), "utf8"), edited);
	assert.deepEqual(notifications, [
		{ message: formatCheckReport("torus setup: widgets", bareChecks(fx.repo)), type: "warning" },
		{ message: "docs/SCOPE.md written", type: "info" },
		{ message: formatCheckReport("torus setup: widgets", scopedChecks(fx.repo)), type: "warning" },
	]);
});

test("an unanswered or blank paragraph or draft writes nothing", async () => {
	const fx = fixture();
	const draft = "# Scope\n\nA paragraph.";
	const runs = [
		{ script: { input: [undefined], editor: [draft] }, dialogs: ["select", "input", "select"] },
		{ script: { input: ["   "], editor: [draft] }, dialogs: ["select", "input", "select"] },
		{
			script: { input: ["A paragraph."], editor: [undefined] },
			dialogs: ["select", "input", "editor", "select"],
		},
		{
			script: { input: ["A paragraph."], editor: [" \n"] },
			dialogs: ["select", "input", "editor", "select"],
		},
	];
	for (const { script, dialogs: kinds } of runs) {
		const { notifications, dialogs } = await runFlow(fx, fx.repo, {
			select: [DRAFT_SCOPE, DONE],
			...script,
		});
		assert.deepEqual(
			dialogs.map(({ kind }) => kind),
			kinds,
		);
		assert.deepEqual(notifications[1], { message: "nothing written", type: "info" });
	}
	assert.ok(!existsSync(path.join(fx.repo, "docs")), "no docs/ directory, no file");
});

test("a docs/SCOPE.md that appears while the editor is open is left byte-identical", async () => {
	const fx = fixture();
	const existing = "# Scope\n\nWritten elsewhere.\n";
	const { notifications } = await runFlow(fx, fx.repo, {
		select: [DRAFT_SCOPE, DONE],
		input: ["A paragraph."],
		editor: [
			() => {
				write(fx, "docs/SCOPE.md", existing);
				return "# Scope\n\nA paragraph.";
			},
		],
	});
	assert.deepEqual(notifications[1], {
		message: "docs/SCOPE.md exists; left as it is",
		type: "info",
	});
	assert.equal(readFileSync(path.join(fx.repo, "docs", "SCOPE.md"), "utf8"), existing);
});

test("a docs path that is a regular file reports nothing written instead of throwing out of the dialog", async () => {
	const fx = fixture();
	writeFileSync(path.join(fx.repo, "docs"), "not a directory\n");
	const { notifications } = await runFlow(fx, fx.repo, {
		select: [DRAFT_SCOPE, DONE],
		input: ["A paragraph."],
		editor: ["# Scope\n\nA paragraph."],
	});
	assert.deepEqual(notifications, [
		{ message: formatCheckReport("torus setup: widgets", bareChecks(fx.repo)), type: "warning" },
		{ message: "nothing written", type: "info" },
	]);
	assert.equal(readFileSync(path.join(fx.repo, "docs"), "utf8"), "not a directory\n");
});

test("a symlinked docs/SCOPE.md target or a symlinked docs/ ancestor refuses the draft and writes nothing through the link", async () => {
	const draft = "# Scope\n\nA paragraph.";
	const runs = [
		{
			name: "the scope bar itself is a symlink",
			checks: (fx) => {
				// The check reads through the link, so the scope bar reads ok.
				const expected = bareChecks(fx.repo);
				expected[6] = { name: "scope bar", status: "ok", detail: "docs/SCOPE.md present" };
				return expected;
			},
			setup: (fx) => {
				mkdirSync(path.join(fx.repo, "docs"));
				const target = path.join(fx.base, "scope-elsewhere.md");
				writeFileSync(target, "# elsewhere\n");
				symlinkSync(target, path.join(fx.repo, "docs", "SCOPE.md"));
				return () =>
					assert.equal(
						readFileSync(target, "utf8"),
						"# elsewhere\n",
						"nothing was written through the link",
					);
			},
		},
		{
			name: "docs is a symlink to a directory",
			checks: (fx) => bareChecks(fx.repo),
			setup: (fx) => {
				const dir = path.join(fx.base, "docs-elsewhere");
				mkdirSync(dir);
				symlinkSync(dir, path.join(fx.repo, "docs"));
				return () =>
					assert.equal(
						readdirSync(dir).length,
						0,
						"nothing was created or written through the link",
					);
			},
		},
	];
	for (const { name, checks, setup } of runs) {
		const fx = fixture();
		const through = setup(fx);
		const before = snapshot(fx.base);
		const { notifications, dialogs } = await runFlow(fx, fx.repo, {
			select: [DRAFT_SCOPE, DONE],
			input: ["A paragraph."],
			editor: [draft],
		});
		assert.deepEqual(
			notifications,
			[
				{
					message: formatCheckReport("torus setup: widgets", checks(fx)),
					type: "warning",
				},
				{ message: "setup: docs/SCOPE.md is a symbolic link — refused", type: "warning" },
			],
			name,
		);
		assert.deepEqual(
			dialogs.map(({ kind }) => kind),
			["select", "input", "editor", "select"],
			`${name}: the flow returns to the dialog`,
		);
		through();
		assert.deepEqual(snapshot(fx.base), before, `${name}: the snapshot is unchanged`);
	}
});

// The two read-only shapes the scope draft can meet. Root ignores file modes, so
// under uid 0 the writes would succeed and both refusals would be missing.
const ROOT_IGNORES_MODES = (process.getuid?.() ?? 0) === 0 && "chmod 0o555 cannot block root";

test("a scope draft that hits a read-only tree reports the write failure at the dialog and writes nothing", {
	skip: ROOT_IGNORES_MODES,
}, async () => {
	const draft = "# Scope\n\nA paragraph.";
	const runs = [
		{
			name: "the docs directory cannot be created",
			setup: () => {},
			lock: (fx) => chmodSync(fx.repo, 0o555),
			unlock: (fx) => chmodSync(fx.repo, 0o755),
			untouched: (fx) => !existsSync(path.join(fx.repo, "docs")),
		},
		{
			name: "the docs directory cannot be written into",
			setup: (fx) => mkdirSync(path.join(fx.repo, "docs")),
			lock: (fx) => chmodSync(path.join(fx.repo, "docs"), 0o555),
			unlock: (fx) => chmodSync(path.join(fx.repo, "docs"), 0o755),
			untouched: (fx) => readdirSync(path.join(fx.repo, "docs")).length === 0,
		},
	];
	for (const { name, setup, lock, unlock, untouched } of runs) {
		const fx = fixture();
		setup(fx);
		const before = snapshot(fx.base);
		lock(fx);
		let notifications;
		let dialogs;
		try {
			({ notifications, dialogs } = await runFlow(fx, fx.repo, {
				select: [DRAFT_SCOPE, DONE],
				input: ["A paragraph."],
				editor: [draft],
			}));
		} finally {
			unlock(fx);
		}
		assert.deepEqual(
			notifications,
			[
				{
					message: formatCheckReport("torus setup: widgets", bareChecks(fx.repo)),
					type: "warning",
				},
				{
					message: "setup: docs/SCOPE.md could not be written: EACCES",
					type: "warning",
				},
			],
			name,
		);
		assert.ok(untouched(fx), `${name}: nothing was created or written`);
		assert.deepEqual(snapshot(fx.base), before, `${name}: the snapshot is unchanged`);
		assert.deepEqual(
			dialogs.map(({ kind }) => kind),
			["select", "input", "editor", "select"],
			`${name}: the flow returned to the dialog after the failure`,
		);
		const rerun = await runSetup(fx, fx.repo);
		assert.equal(
			rerun.notifications[0].message,
			`${formatCheckReport("torus setup: widgets", bareChecks(fx.repo))}\n${RERUN}`,
			`${name}: the report keeps the scope bar at warn`,
		);
	}
});

// ---- Set the artifact locations ----

function userConfigText(fx) {
	try {
		return readFileSync(path.join(fx.home, "config.json"), "utf8");
	} catch {
		return null;
	}
}

test("Set the artifact locations offers the defaults first, and keeping them writes no config", async () => {
	const fx = fixture();
	const before = snapshot(fx.base);
	const { notifications, dialogs } = await runFlow(fx, fx.repo, {
		select: [LOCATIONS, KEEP_LOCATIONS, DONE],
	});
	assert.deepEqual(dialogs, [
		{
			kind: "select",
			title: TITLE,
			shown: [APPLY_BOTH, DRAFT_SCOPE, LOCATIONS, HAND_OFF, DONE],
		},
		{ kind: "select", title: LOCATIONS_TITLE, shown: [KEEP_LOCATIONS, CUSTOM_LOCATIONS] },
		{
			kind: "select",
			title: TITLE,
			shown: [APPLY_BOTH, DRAFT_SCOPE, LOCATIONS, HAND_OFF, DONE],
		},
	]);
	assert.equal(userConfigText(fx), null, "no user config was written");
	assert.deepEqual(snapshot(fx.base), before, "the repository is untouched");
	assert.ok(notifications.every(({ message }) => !message.includes("issuesPath")));
});

test("custom paths persist as tracker.issuesPath and initiatives.path in the user config", async () => {
	const fx = fixture();
	const { notifications, dialogs } = await runFlow(fx, fx.repo, {
		select: [LOCATIONS, CUSTOM_LOCATIONS, DONE],
		input: ["state/tickets", "notes/initiatives"],
	});
	assert.deepEqual(dialogs, [
		{
			kind: "select",
			title: TITLE,
			shown: [APPLY_BOTH, DRAFT_SCOPE, LOCATIONS, HAND_OFF, DONE],
		},
		{ kind: "select", title: LOCATIONS_TITLE, shown: [KEEP_LOCATIONS, CUSTOM_LOCATIONS] },
		{
			kind: "input",
			title: "Tracker store path, repository-relative (default docs/issues)",
			shown: undefined,
		},
		{
			kind: "input",
			title: "Initiatives path, repository-relative (default docs/initiatives)",
			shown: undefined,
		},
		// After the write the locations are no longer at the defaults, so the option drops out.
		{
			kind: "select",
			title: TITLE,
			shown: [APPLY_BOTH, DRAFT_SCOPE, HAND_OFF, DONE],
		},
	]);
	assert.deepEqual(JSON.parse(userConfigText(fx)), {
		tracker: { issuesPath: "state/tickets" },
		initiatives: { path: "notes/initiatives" },
	});
	assert.ok(
		notifications.some(
			({ message, type }) =>
				type === "info" &&
				message.includes("store state/tickets (tracker.issuesPath)") &&
				message.includes("initiatives notes/initiatives (initiatives.path)"),
		),
	);
});

test("a configured repository drops the locations option: the defaults are no longer offered", async () => {
	const fx = fixture({ origin: null });
	projectConfig(fx, { tracker: { issuesPath: "state/tickets" } });
	const { dialogs } = await runFlow(fx, fx.repo, { select: [DONE] });
	assert.deepEqual(dialogs, [
		{
			kind: "select",
			title: TITLE,
			shown: [APPLY_INIT_REFERENCE, DRAFT_SCOPE, HAND_OFF, DONE],
		},
	]);
});

test("one custom path alone writes only its knob, and an empty answer keeps the other default", async () => {
	const fx = fixture();
	await runFlow(fx, fx.repo, {
		select: [LOCATIONS, CUSTOM_LOCATIONS, DONE],
		input: ["state/tickets", ""],
	});
	assert.deepEqual(JSON.parse(userConfigText(fx)), { tracker: { issuesPath: "state/tickets" } });
});

test("a path the config layer refuses is named in one warning and nothing is written", async () => {
	for (const bad of ["/tmp/store", "../outside"]) {
		const fx = fixture();
		const before = snapshot(fx.base);
		const { notifications } = await runFlow(fx, fx.repo, {
			select: [LOCATIONS, CUSTOM_LOCATIONS, DONE],
			input: [bad, "notes/initiatives"],
		});
		assert.deepEqual(
			notifications.filter(
				({ type, message }) => type === "warning" && !messageIsReport({ message }),
			),
			[
				{
					message: `setup: unknown tracker.issuesPath value ${JSON.stringify(bad)}: expected a repository-relative path without ".." components, or empty for the default docs/issues; nothing written`,
					type: "warning",
				},
			],
			bad,
		);
		assert.equal(userConfigText(fx), null, `${bad}: no user config was written`);
		assert.deepEqual(snapshot(fx.base), before, `${bad}: the repository is untouched`);
	}
});

/** The report line the flow opens with: everything else is a round's own message. */
function messageIsReport({ message }) {
	return message.startsWith("torus setup: widgets — 10 checks:");
}

test("the locations round answers stay merged over an existing tracker section, and labels survive", async () => {
	const fx = fixture();
	userConfig(fx, { tracker: { kind: "local", labels: { kind: { spec: "user:plan" } } } });
	await runFlow(fx, fx.repo, {
		select: [LOCATIONS, CUSTOM_LOCATIONS, DONE],
		input: ["state/tickets", "notes/initiatives"],
	});
	assert.deepEqual(JSON.parse(userConfigText(fx)), {
		tracker: {
			kind: "local",
			labels: { kind: { spec: "user:plan" } },
			issuesPath: "state/tickets",
		},
		initiatives: { path: "notes/initiatives" },
	});
});

// ---- Hand the rest to the session ----

const RERUN_LINE = "Run the named skill or command for each, then ask me to rerun /setup.";

test("Hand the rest to the session sends one follow-up carrying the session's lines alone, and reports the count", async () => {
	// gh is unauthenticated here: a line the person owns, which stays out of the message.
	const fx = fixture({ gh: { authenticated: false } });
	sent.length = 0;
	const { notifications, dialogs } = await runFlow(fx, fx.repo, { select: [HAND_OFF, DONE] });
	assert.deepEqual(dialogs, [
		{ kind: "select", title: TITLE, shown: [APPLY_BOTH, DRAFT_SCOPE, LOCATIONS, HAND_OFF, DONE] },
	]);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.deepEqual(sent[0].message, {
		customType: "torus-setup",
		content: [
			{
				type: "text",
				text: `torus setup: these lines need the session\n- lsp config: run torus-lsp-setup\n- automode rules: run /automode setup\n${RERUN_LINE}`,
			},
		],
		display: true,
	});
	assert.deepEqual(notifications, [
		{
			message: formatCheckReport(
				"torus setup: widgets",
				withGh(fx, ghFail("gh is not authenticated", "run gh auth login")),
			),
			type: "warning",
		},
		{ message: "handed 2 lines to the session", type: "info" },
	]);
});

test("the hand-off carries every session-owned line in check order, a missing AGENTS.md first", async () => {
	const fx = fixture();
	rmSync(path.join(fx.repo, "AGENTS.md"));
	sent.length = 0;
	const { notifications } = await runFlow(fx, fx.repo, { select: [HAND_OFF] });
	assert.deepEqual(sent[0].message.content, [
		{
			type: "text",
			text: [
				"torus setup: these lines need the session",
				"- AGENTS.md: create AGENTS.md with the agents-md skill",
				"- lsp config: run torus-lsp-setup",
				"- automode rules: run /automode setup",
				RERUN_LINE,
			].join("\n"),
		},
	]);
	assert.deepEqual(notifications[1], { message: "handed 3 lines to the session", type: "info" });
});

test("with no live session the hand-off is dropped, and the notification says so", async () => {
	const fx = fixture();
	const ui = makeUiCtx(fx.repo, { select: [HAND_OFF] });
	registry.setCustomSender(null);
	try {
		await runCommand(fx, ui.ctx);
	} finally {
		registry.setCustomSender(() => {});
	}
	assert.deepEqual(ui.notifications[1], {
		message: "hand-off dropped: no live session",
		type: "warning",
	});
});
