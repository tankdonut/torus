import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Sandbox first, before any import that reaches extensions/fsutil.ts (the
// tests/auto.test.mjs convention): TORUS_HOME derives every state path, and
// ambient TORUS_* exports from the running session must not leak in.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-tracker-test-"));
delete process.env.TORUS_STATE_DIR;
delete process.env.TORUS_SCRATCH_DIR;
delete process.env.TORUS_TRACKER;
process.env.TORUS_HOME = HOME;

const { TrackerError } = await import("../extensions/tracker/errors.ts");
const { LABEL_VOCABULARY, resolveLabels } = await import("../extensions/tracker/labels.ts");
const { resolveTrackerConfig } = await import("../extensions/tracker/config.ts");
const { _resetConfigCache, configFilePath } = await import("../extensions/config/loader.ts");

const DEFAULT_LABELS = {
	kind: { spec: "torus:spec", ticket: "torus:ticket" },
	execution: { gap: "torus:gap" },
};
const FORCED_GITHUB_MESSAGE =
	"kind is github but origin is not a GitHub remote; point origin at GitHub or set kind local";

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
	const dir = tmpDir("torus-tracker-repo-");
	git(dir, "init", "-q");
	if (origin !== undefined) git(dir, "remote", "add", "origin", origin);
	return dir;
}

function withProjectConfig(repo, config) {
	mkdirSync(path.join(repo, ".torus"));
	writeFileSync(path.join(repo, ".torus", "config.json"), `${JSON.stringify(config)}\n`);
	return repo;
}

function withTrackerEnv(value, fn) {
	const before = process.env.TORUS_TRACKER;
	process.env.TORUS_TRACKER = value;
	try {
		return fn();
	} finally {
		if (before === undefined) delete process.env.TORUS_TRACKER;
		else process.env.TORUS_TRACKER = before;
	}
}

function sink() {
	const lines = [];
	return { lines, stderr: (line) => lines.push(line) };
}

after(() => {
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
	rmSync(HOME, { recursive: true, force: true });
});

// ---- labels ----

test("labels: the vocabulary holds the spec, ticket, and gap labels", () => {
	assert.deepEqual(LABEL_VOCABULARY, [
		{
			group: "kind",
			role: "spec",
			label: "torus:spec",
			color: "5319E7",
			description: "A torus plan published as the parent issue",
		},
		{
			group: "kind",
			role: "ticket",
			label: "torus:ticket",
			color: "0075CA",
			description: "One wave task of a published plan",
		},
		{
			group: "execution",
			role: "gap",
			label: "torus:gap",
			color: "E99695",
			description:
				"Closed with a gap: a human decides; never on the frontier; does not block dependents",
		},
	]);
});

test("labels: no overrides resolves the defaults without warning", () => {
	const out = sink();
	assert.deepEqual(resolveLabels({ warn: out.stderr }), DEFAULT_LABELS);
	assert.deepEqual(resolveLabels({ user: {}, project: {}, warn: out.stderr }), DEFAULT_LABELS);
	assert.equal(out.lines.length, 0);
});

test("labels: a user group override wins whole over the project's for that group only", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { kind: { spec: "acme:plan", ticket: "acme:task" } } } },
		project: {
			tracker: {
				labels: {
					kind: { spec: "proj:plan", ticket: "proj:task" },
					execution: { gap: "proj:gap" },
				},
			},
		},
		warn: out.stderr,
	});
	assert.deepEqual(resolved, {
		kind: { spec: "acme:plan", ticket: "acme:task" },
		execution: { gap: "proj:gap" },
	});
	assert.equal(out.lines.length, 0);
});

test("labels: a project-only override applies", () => {
	const out = sink();
	const resolved = resolveLabels({
		project: { tracker: { labels: { execution: { gap: "proj:gap" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, { ...DEFAULT_LABELS, execution: { gap: "proj:gap" } });
	assert.equal(out.lines.length, 0);
});

test("labels: an override colliding with a default name falls back with one warning naming the group", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { execution: { gap: "torus:ticket" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /execution/);
	assert.match(out.lines[0], /"torus:ticket"/);
});

test("labels: an invalid user group falls back to the defaults, not to the project group", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { kind: { spec: "" } } } },
		project: { tracker: { labels: { kind: { spec: "proj:plan", ticket: "proj:task" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /user config "kind"/);
});

test("labels: an empty or non-string role value falls the group back with one warning", () => {
	for (const [kind, offending] of [
		[{ spec: "", ticket: "acme:task" }, '""'],
		[{ spec: "acme:plan", ticket: 42 }, "42"],
	]) {
		const out = sink();
		const resolved = resolveLabels({
			user: { tracker: { labels: { kind } } },
			warn: out.stderr,
		});
		assert.deepEqual(resolved, DEFAULT_LABELS);
		assert.equal(out.lines.length, 1);
		assert.match(out.lines[0], /"kind"/);
		assert.ok(out.lines[0].includes(offending), `warning does not name the value: ${out.lines[0]}`);
	}
});

test("labels: a missing role falls the group back with one warning", () => {
	const out = sink();
	const resolved = resolveLabels({
		project: { tracker: { labels: { kind: { ticket: "acme:task" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /project config "kind"/);
	assert.match(out.lines[0], /"spec" is missing/);
});

test("labels: a group override that is not an object falls back with one warning naming the value", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { kind: "acme:plan" } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /user config "kind"/);
	assert.match(out.lines[0], /not an object \("acme:plan"\)/);
});

test("labels: two colliding user overrides leave every name at the defaults with two warnings", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: {
			tracker: {
				labels: { kind: { spec: "custom:x", ticket: "acme:task" }, execution: { gap: "custom:x" } },
			},
		},
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 2);
	assert.match(out.lines[0], /"custom:x"/);
	assert.match(out.lines[0], /kind labels/);
	assert.match(out.lines[1], /"custom:x"/);
	assert.match(out.lines[1], /execution labels/);
});

// ---- config ----

test("config: a GitHub ssh origin detects github with owner/repo and default labels", () => {
	const out = sink();
	const resolved = resolveTrackerConfig({
		cwd: gitRepo("git@github.com:acme/widgets.git"),
		stderr: out.stderr,
	});
	assert.deepEqual(resolved, { kind: "github", repo: "acme/widgets", labels: DEFAULT_LABELS });
	assert.equal(out.lines.length, 0);
});

test("config: an https origin ending in .git detects the same repo", () => {
	const out = sink();
	const resolved = resolveTrackerConfig({
		cwd: gitRepo("https://github.com/acme/widgets.git"),
		stderr: out.stderr,
	});
	assert.deepEqual(resolved, { kind: "github", repo: "acme/widgets", labels: DEFAULT_LABELS });
	assert.equal(out.lines.length, 0);
});

test("config: a GitLab ssh origin and a repo without origin both detect local", () => {
	const out = sink();
	for (const origin of ["git@gitlab.com:acme/widgets.git", undefined]) {
		const resolved = resolveTrackerConfig({ cwd: gitRepo(origin), stderr: out.stderr });
		assert.deepEqual(resolved, { kind: "local", repo: null, labels: DEFAULT_LABELS });
	}
	assert.equal(out.lines.length, 0);
});

test("config: a missing cwd detects local", () => {
	const out = sink();
	const resolved = resolveTrackerConfig({ cwd: path.join(HOME, "missing"), stderr: out.stderr });
	assert.deepEqual(resolved, { kind: "local", repo: null, labels: DEFAULT_LABELS });
	assert.equal(out.lines.length, 0);
});

test("config: a project kind github without a GitHub origin is refused with exit code 3", () => {
	const out = sink();
	const cwd = withProjectConfig(gitRepo(), { tracker: { kind: "github" } });
	assert.throws(
		() => resolveTrackerConfig({ cwd, stderr: out.stderr }),
		(error) =>
			error instanceof TrackerError &&
			error.exitCode === 3 &&
			error.message === FORCED_GITHUB_MESSAGE,
	);
});

test("config: TORUS_TRACKER=bogus is refused with exit code 2 naming the value", () => {
	const out = sink();
	const cwd = gitRepo("git@github.com:acme/widgets.git");
	withTrackerEnv("bogus", () => {
		assert.throws(
			() => resolveTrackerConfig({ cwd, stderr: out.stderr }),
			(error) =>
				error instanceof TrackerError && error.exitCode === 2 && error.message.includes("bogus"),
		);
	});
	assert.equal(process.env.TORUS_TRACKER, undefined);
});

test("config: TORUS_TRACKER=off returns off with no repo", () => {
	const out = sink();
	const cwd = gitRepo("git@github.com:acme/widgets.git");
	const resolved = withTrackerEnv("off", () => resolveTrackerConfig({ cwd, stderr: out.stderr }));
	assert.deepEqual(resolved, { kind: "off", repo: null, labels: DEFAULT_LABELS });
});

test("config: TORUS_TRACKER=local overrides a GitHub origin", () => {
	const out = sink();
	const cwd = gitRepo("git@github.com:acme/widgets.git");
	const resolved = withTrackerEnv("local", () => resolveTrackerConfig({ cwd, stderr: out.stderr }));
	assert.deepEqual(resolved, { kind: "local", repo: null, labels: DEFAULT_LABELS });
});

test("config: a project kind local is honored in a GitHub-origin repo", () => {
	const out = sink();
	const cwd = withProjectConfig(gitRepo("git@github.com:acme/widgets.git"), {
		tracker: { kind: "local" },
	});
	const resolved = resolveTrackerConfig({ cwd, stderr: out.stderr });
	assert.deepEqual(resolved, { kind: "local", repo: null, labels: DEFAULT_LABELS });
	assert.equal(out.lines.length, 0);
});

test("config: ssh.github.com, a port, a password-bearing userinfo, and a mixed-case host all detect github", () => {
	const out = sink();
	for (const [origin, repo] of [
		["ssh://git@ssh.github.com:443/acme/widgets.git", "acme/widgets"],
		["ssh://git@github.com:22/acme/widgets.git", "acme/widgets"],
		["https://github.com:443/acme/widgets", "acme/widgets"],
		["https://user:pa@ss@github.com/acme/widgets.git", "acme/widgets"],
		["https://GitHub.com/Acme/Widgets", "Acme/Widgets"],
		["github.com:acme/widgets", "acme/widgets"],
		["https://github.com/acme/widgets/", "acme/widgets"],
	]) {
		const resolved = resolveTrackerConfig({ cwd: gitRepo(origin), stderr: out.stderr });
		assert.deepEqual(resolved, { kind: "github", repo, labels: DEFAULT_LABELS }, origin);
	}
	assert.equal(out.lines.length, 0);
});

const NOT_GITHUB_ORIGINS = [
	"git@gitlab.com:mirror/github.com/acme/widgets.git",
	"https://bitbucket.org/github.com/acme/widgets.git",
	"https://gitlab.com/gh/github.com/acme/widgets.git",
	"https://evil.example/@github.com/acme/widgets",
	"git@evil.example:github.com/acme/widgets.git",
	"git@evil.example:@github.com:acme/widgets",
	"https://user@github.com@evil.example/acme/widgets",
	"git@notgithub.com:acme/widgets.git",
	"https://github.com.evil.example/acme/widgets",
	"git@hub.github.com:acme/widgets.git",
	"git@ssh.github.com:acme/widgets.git",
	"git@github.com:/acme/widgets",
	"github.com/acme/",
	"https://github.com/acme",
	"https://github.com/acme/widgets/issues",
	"git@github.com:acme/widgets.git.git",
	"git@github.com:.git.git",
];

test("config: github.com as a path segment, a look-alike host, a misplaced authority, or a malformed remainder detects local", () => {
	const out = sink();
	for (const origin of NOT_GITHUB_ORIGINS) {
		const resolved = resolveTrackerConfig({ cwd: gitRepo(origin), stderr: out.stderr });
		assert.deepEqual(resolved, { kind: "local", repo: null, labels: DEFAULT_LABELS }, origin);
	}
	assert.equal(out.lines.length, 0);
});

test("config: a forced github over each non-GitHub origin is refused with exit code 3", () => {
	const out = sink();
	for (const origin of NOT_GITHUB_ORIGINS) {
		const cwd = withProjectConfig(gitRepo(origin), { tracker: { kind: "github" } });
		assert.throws(
			() => resolveTrackerConfig({ cwd, stderr: out.stderr }),
			(error) =>
				error instanceof TrackerError &&
				error.exitCode === 3 &&
				error.message === FORCED_GITHUB_MESSAGE,
			origin,
		);
	}
	assert.equal(out.lines.length, 0);
});

test("config: a project kind local and TORUS_TRACKER=off never run git; a detect does", () => {
	const repo = withProjectConfig(gitRepo("git@github.com:acme/widgets.git"), {
		tracker: { kind: "local" },
	});
	// A fake git first on PATH (the gh shim convention of tests/auto.test.mjs)
	// records every call; the real git created the repo above.
	const binDir = tmpDir("torus-tracker-gitbin-");
	const marker = path.join(binDir, "git-calls.txt");
	writeFileSync(path.join(binDir, "git"), `#!/bin/sh\necho "$@" >> '${marker}'\nexit 1\n`);
	chmodSync(path.join(binDir, "git"), 0o755);
	const originalPath = process.env.PATH;
	process.env.PATH = [binDir, originalPath].join(path.delimiter);
	try {
		const out = sink();
		const resolved = resolveTrackerConfig({ cwd: repo, stderr: out.stderr });
		assert.deepEqual(resolved, { kind: "local", repo: null, labels: DEFAULT_LABELS });
		assert.equal(existsSync(marker), false, "a project kind local ran git");
		const off = withTrackerEnv("off", () =>
			resolveTrackerConfig({ cwd: repo, stderr: out.stderr }),
		);
		assert.deepEqual(off, { kind: "off", repo: null, labels: DEFAULT_LABELS });
		assert.equal(existsSync(marker), false, "TORUS_TRACKER=off ran git");
		rmSync(path.join(repo, ".torus", "config.json"));
		_resetConfigCache();
		const detected = resolveTrackerConfig({ cwd: repo, stderr: out.stderr });
		// The fake git fails, so the detect has no origin to read and lands on local.
		assert.deepEqual(detected, { kind: "local", repo: null, labels: DEFAULT_LABELS });
		assert.equal(existsSync(marker), true, "a detect did not run git");
		assert.equal(readFileSync(marker, "utf8"), "remote get-url origin\n");
		assert.equal(out.lines.length, 0);
	} finally {
		process.env.PATH = originalPath;
	}
});

test("config: a user tracker.kind local is honored in a GitHub-origin repo", () => {
	const file = configFilePath();
	assert.equal(file, path.join(HOME, "config.json"));
	writeFileSync(file, `${JSON.stringify({ tracker: { kind: "local" } })}\n`);
	_resetConfigCache();
	try {
		const out = sink();
		const cwd = gitRepo("git@github.com:acme/widgets.git");
		const resolved = resolveTrackerConfig({ cwd, stderr: out.stderr });
		assert.deepEqual(resolved, { kind: "local", repo: null, labels: DEFAULT_LABELS });
		assert.equal(out.lines.length, 0);
	} finally {
		rmSync(file);
		_resetConfigCache();
	}
});

test("config: a user tracker.labels kind override beats the project's through resolveTrackerConfig", () => {
	const file = configFilePath();
	writeFileSync(
		file,
		`${JSON.stringify({ tracker: { labels: { kind: { spec: "user:plan", ticket: "user:task" } } } })}\n`,
	);
	_resetConfigCache();
	try {
		const out = sink();
		const cwd = withProjectConfig(gitRepo("git@github.com:acme/widgets.git"), {
			tracker: {
				labels: {
					kind: { spec: "proj:plan", ticket: "proj:task" },
					execution: { gap: "proj:gap" },
				},
			},
		});
		const resolved = resolveTrackerConfig({ cwd, stderr: out.stderr });
		assert.deepEqual(resolved, {
			kind: "github",
			repo: "acme/widgets",
			labels: { kind: { spec: "user:plan", ticket: "user:task" }, execution: { gap: "proj:gap" } },
		});
		assert.equal(out.lines.length, 0);
	} finally {
		rmSync(file);
		_resetConfigCache();
	}
});

// ---- errors ----

test("errors: TrackerError carries its name, exit code, argv, and stderr", () => {
	const error = new TrackerError("m", 1, ["a"], "e");
	assert.equal(error.name, "TrackerError");
	assert.equal(error.message, "m");
	assert.equal(error.exitCode, 1);
	assert.deepEqual(error.argv, ["a"]);
	assert.equal(error.stderr, "e");
	assert.ok(error instanceof Error);
});
