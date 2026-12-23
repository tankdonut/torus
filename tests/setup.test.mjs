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
const { addTrackerReference, collectSetupChecks, workTreeRoot } = setup;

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
function writeGhStub(file, { version = "2.104.0", authenticated = true } = {}) {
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
	projectConfig(fx, {});
	write(fx, ".pi/lsp-client.json", "{}\n");
	userConfig(fx, { automode: { allow: ["npm test", "npm run lint"] } });
	return fx;
}

/** What the module sees of the environment for one test: the fixture's sandbox home and PATH, and no inherited tracker kind. */
function setupEnv(fx, extra = {}) {
	return { TORUS_HOME: fx.home, PATH: fx.bin, TORUS_TRACKER: undefined, ...extra };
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

/** The nine lines of the bare fixture as the contract writes them; only the root path comes from the fixture. */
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

test("a bare repository reports nine checks in order, each line that is not ok with its next step and owner", async () => {
	const fx = fixture();
	assert.deepEqual(await collect(fx, fx.repo), bareChecks(fx.repo));
});

test("a repository with every artifact in place reports nine ok lines", async () => {
	const fx = readyFixture();
	assert.deepEqual(await collect(fx, fx.repo), [
		{ name: "repository", status: "ok", detail: `work tree widgets at ${fx.repo}` },
		{ name: "tracker", status: "ok", detail: "github (acme/widgets)" },
		{ name: "tracker pointer", status: "ok", detail: "docs/agents/tracker.md present" },
		{ name: "gh", status: "ok", detail: "gh 2.104.0, authenticated" },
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
		detail: "local (no GitHub remote; tickets live under .torus/issues/)",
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
		bare[4],
		bare[5],
		{ ...bare[6], detail: "GLOSSARY.md absent, 0 ADRs, .torus/config.json present" },
		bare[7],
		bare[8],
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
	assert.ok(report.startsWith("torus setup: widgets — 9 checks: 1 fail, 4 warn\n"), report);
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
	const notifications = [];
	const ctx = {
		hasUI,
		ui: {
			notify: (message, type) => {
				notifications.push({ message, type });
			},
			select: async () => answer,
			setStatus: () => {},
		},
		cwd,
	};
	return { ctx, notifications };
}

/** Load the extension into a fresh registry and run `/setup` once from `cwd` under the fixture's environment. */
async function runSetup(fx, cwd, options) {
	const pi = makePi();
	const { ctx, notifications } = makeCtx(cwd, options);
	await withEnv(setupEnv(fx, { TORUS_PLATFORM: undefined }), async () => {
		setup.default(pi);
		await pi.commands.setup.handler("", ctx);
	});
	return { command: pi.commands.setup, notifications };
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
