import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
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
const { parseSpec } = await import("../extensions/specgrammar.ts");
const {
	computeFrontier,
	detailKey,
	gapReason,
	privatePathNames,
	redactPathLines,
	specBody,
	specLint,
	taskIssueBody,
	taskLint,
} = await import("../extensions/tracker/core.ts");
const { createLocalBackend } = await import("../extensions/tracker/local.ts");

const DEFAULT_LABELS = {
	kind: { spec: "torus:spec", task: "torus:task" },
	execution: { gap: "torus:gap" },
	state: {
		"needs-triage": "needs-triage",
		"needs-info": "needs-info",
		"ready-for-agent": "ready-for-agent",
		"ready-for-human": "ready-for-human",
		wontfix: "wontfix",
	},
	category: { bug: "bug", enhancement: "enhancement" },
	decision: {
		decision: "torus:decision",
		research: "torus:decision/research",
		prototype: "torus:decision/prototype",
		grilling: "torus:decision/grilling",
		task: "torus:decision/task",
	},
};
const FORCED_GITHUB_MESSAGE =
	"kind is github but origin is not a GitHub remote; point origin at GitHub or set kind local";

/** The two location knobs when nothing sets them, inside every resolveTrackerConfig result. */
const PATHS = { issuesPath: "docs/issues", initiativesPath: "docs/initiatives" };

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

async function withTrackerEnv(value, fn) {
	const before = process.env.TORUS_TRACKER;
	process.env.TORUS_TRACKER = value;
	try {
		return await fn();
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

test("labels: the vocabulary holds the fifteen labels across the five groups", () => {
	assert.deepEqual(LABEL_VOCABULARY, [
		{
			group: "kind",
			role: "spec",
			label: "torus:spec",
			color: "5319E7",
			description: "A torus spec published as the parent issue",
		},
		{
			group: "kind",
			role: "task",
			label: "torus:task",
			color: "0075CA",
			description: "One wave task of a published spec",
		},
		{
			group: "execution",
			role: "gap",
			label: "torus:gap",
			color: "E99695",
			description:
				"Closed with a gap: a human decides; never on the frontier; does not block dependents",
		},
		{
			group: "state",
			role: "needs-triage",
			label: "needs-triage",
			color: "D876E3",
			description: "A new issue a maintainer has yet to triage",
		},
		{
			group: "state",
			role: "needs-info",
			label: "needs-info",
			color: "D876E3",
			description: "Waiting on the reporter for more information",
		},
		{
			group: "state",
			role: "ready-for-agent",
			label: "ready-for-agent",
			color: "D876E3",
			description: "Fully specified, ready for an agent to pick up",
		},
		{
			group: "state",
			role: "ready-for-human",
			label: "ready-for-human",
			color: "D876E3",
			description: "Ready for a human to implement",
		},
		{
			group: "state",
			role: "wontfix",
			label: "wontfix",
			color: "D876E3",
			description: "Will not be actioned",
		},
		{
			group: "category",
			role: "bug",
			label: "bug",
			color: "FBCA04",
			description: "Something is broken or behaves wrongly",
		},
		{
			group: "category",
			role: "enhancement",
			label: "enhancement",
			color: "FBCA04",
			description: "A new feature or an improvement",
		},
		{
			group: "decision",
			role: "decision",
			label: "torus:decision",
			color: "5319E7",
			description: "A decision task issue projected from an initiative",
		},
		{
			group: "decision",
			role: "research",
			label: "torus:decision/research",
			color: "CCCCCC",
			description: "Decision type: a research spike",
		},
		{
			group: "decision",
			role: "prototype",
			label: "torus:decision/prototype",
			color: "CCCCCC",
			description: "Decision type: a throwaway prototype",
		},
		{
			group: "decision",
			role: "grilling",
			label: "torus:decision/grilling",
			color: "CCCCCC",
			description: "Decision type: a grilling interview that fleshed out a request",
		},
		{
			group: "decision",
			role: "task",
			label: "torus:decision/task",
			color: "CCCCCC",
			description: "Decision type: a task carved out of a decision",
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
		user: { tracker: { labels: { kind: { spec: "acme:plan", task: "acme:task" } } } },
		project: {
			tracker: {
				labels: {
					kind: { spec: "proj:plan", task: "proj:task" },
					execution: { gap: "proj:gap" },
				},
			},
		},
		warn: out.stderr,
	});
	assert.deepEqual(resolved, {
		...DEFAULT_LABELS,
		kind: { spec: "acme:plan", task: "acme:task" },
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
		user: { tracker: { labels: { execution: { gap: "torus:spec" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /execution/);
	assert.match(out.lines[0], /"torus:spec"/);
});

test("labels: an invalid user group falls back to the defaults, not to the project group", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { kind: { spec: "" } } } },
		project: { tracker: { labels: { kind: { spec: "proj:plan", task: "proj:task" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /user config "kind"/);
});

test("labels: an empty or non-string role value falls the group back with one warning", () => {
	for (const [kind, offending] of [
		[{ spec: "", task: "acme:task" }, '""'],
		[{ spec: "acme:plan", task: 42 }, "42"],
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

test("labels: a role value starting with a dash falls the group back with one warning naming the role and the value", () => {
	for (const [kind, warning] of [
		[{ spec: "-spec", task: "acme:task" }, /"spec" is "-spec", which gh would read as a flag/],
		[{ spec: "acme:plan", task: "--task" }, /"task" is "--task", which gh would read as a flag/],
	]) {
		const out = sink();
		const resolved = resolveLabels({
			user: { tracker: { labels: { kind } } },
			warn: out.stderr,
		});
		assert.deepEqual(resolved, DEFAULT_LABELS);
		assert.equal(out.lines.length, 1);
		assert.match(out.lines[0], /user config "kind"/);
		assert.match(out.lines[0], warning);
	}
	const out = sink();
	const resolved = resolveLabels({
		project: { tracker: { labels: { execution: { gap: "-gap" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /project config "execution"/);
	assert.match(out.lines[0], /"gap" is "-gap"/);
});

test("labels: a missing role falls the group back with one warning", () => {
	const out = sink();
	const resolved = resolveLabels({
		project: { tracker: { labels: { kind: { task: "acme:task" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /project config "kind"/);
	assert.match(out.lines[0], /"spec" is missing/);
});

test("labels: a kind override spelled with the retired ticket key warns once and resolves as task", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { kind: { spec: "acme:plan", ticket: "acme:task" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, {
		...DEFAULT_LABELS,
		kind: { spec: "acme:plan", task: "acme:task" },
	});
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /user config "kind"/);
	assert.match(out.lines[0], /"ticket" is the retired spelling of "task"/);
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
				labels: { kind: { spec: "custom:x", task: "acme:task" }, execution: { gap: "custom:x" } },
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

test("labels: a partial state override wins its roles and leaves the others at the defaults", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { state: { "needs-triage": "triage:new" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, {
		...DEFAULT_LABELS,
		state: {
			"needs-triage": "triage:new",
			"needs-info": "needs-info",
			"ready-for-agent": "ready-for-agent",
			"ready-for-human": "ready-for-human",
			wontfix: "wontfix",
		},
	});
	assert.equal(out.lines.length, 0);
});

test("labels: a partial category override wins its role and leaves the other at the default, without a warning", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { category: { bug: "acme:defect" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, {
		...DEFAULT_LABELS,
		category: { bug: "acme:defect", enhancement: "enhancement" },
	});
	assert.equal(out.lines.length, 0);
});

test("labels: a partial decision override wins its role and leaves the other four at the defaults, without a warning", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { decision: { research: "acme:spike" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, {
		...DEFAULT_LABELS,
		decision: {
			decision: "torus:decision",
			research: "acme:spike",
			prototype: "torus:decision/prototype",
			grilling: "torus:decision/grilling",
			task: "torus:decision/task",
		},
	});
	assert.equal(out.lines.length, 0);
});

test("labels: an execution override that names no role is incomplete, not partial: it falls back with one warning saying gap is missing", () => {
	const out = sink();
	const resolved = resolveLabels({
		project: { tracker: { labels: { execution: {} } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /project config "execution"/);
	assert.match(out.lines[0], /"gap" is missing/);
});

test("labels: a user decision override beats the project's whole group", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: {
			tracker: {
				labels: {
					decision: {
						decision: "user:adr",
						research: "user:adr/research",
						prototype: "user:adr/prototype",
						grilling: "user:adr/grilling",
						task: "user:adr/task",
					},
				},
			},
		},
		project: {
			tracker: {
				labels: {
					decision: {
						decision: "proj:adr",
						research: "proj:adr/research",
						prototype: "proj:adr/prototype",
						grilling: "proj:adr/grilling",
						task: "proj:adr/task",
					},
				},
			},
		},
		warn: out.stderr,
	});
	assert.deepEqual(resolved, {
		...DEFAULT_LABELS,
		decision: {
			decision: "user:adr",
			research: "user:adr/research",
			prototype: "user:adr/prototype",
			grilling: "user:adr/grilling",
			task: "user:adr/task",
		},
	});
	assert.equal(out.lines.length, 0);
});

test("labels: an invalid state name falls back to the defaults with one warning naming the dotted role path", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { state: { "needs-triage": "" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /user config "state"/);
	assert.match(out.lines[0], /state\.needs-triage/);
	assert.match(out.lines[0], /using the default state labels/);
});

test("labels: duplicated names in one group fall back whole", () => {
	const out = sink();
	const resolved = resolveLabels({
		user: { tracker: { labels: { category: { bug: "acme:x", enhancement: "acme:x" } } } },
		warn: out.stderr,
	});
	assert.deepEqual(resolved, DEFAULT_LABELS);
	assert.equal(out.lines.length, 1);
	assert.match(out.lines[0], /"acme:x" names/);
	assert.match(out.lines[0], /category\.bug/);
	assert.match(out.lines[0], /category\.enhancement/);
	assert.match(out.lines[0], /using the default category labels/);
});

// ---- config ----

test("config: a GitHub ssh origin detects github with owner/repo and default labels", async () => {
	const out = sink();
	const resolved = await resolveTrackerConfig({
		cwd: gitRepo("git@github.com:acme/widgets.git"),
		stderr: out.stderr,
	});
	assert.deepEqual(resolved, {
		kind: "github",
		repo: "acme/widgets",
		...PATHS,
		labels: DEFAULT_LABELS,
	});
	assert.equal(out.lines.length, 0);
});

test("config: an https origin ending in .git detects the same repo", async () => {
	const out = sink();
	const resolved = await resolveTrackerConfig({
		cwd: gitRepo("https://github.com/acme/widgets.git"),
		stderr: out.stderr,
	});
	assert.deepEqual(resolved, {
		kind: "github",
		repo: "acme/widgets",
		...PATHS,
		labels: DEFAULT_LABELS,
	});
	assert.equal(out.lines.length, 0);
});

test("config: a GitLab ssh origin and a repo without origin both detect local", async () => {
	const out = sink();
	for (const origin of ["git@gitlab.com:acme/widgets.git", undefined]) {
		const resolved = await resolveTrackerConfig({ cwd: gitRepo(origin), stderr: out.stderr });
		assert.deepEqual(resolved, { kind: "local", repo: null, ...PATHS, labels: DEFAULT_LABELS });
	}
	assert.equal(out.lines.length, 0);
});

test("config: a missing cwd detects local", async () => {
	const out = sink();
	const resolved = await resolveTrackerConfig({
		cwd: path.join(HOME, "missing"),
		stderr: out.stderr,
	});
	assert.deepEqual(resolved, { kind: "local", repo: null, ...PATHS, labels: DEFAULT_LABELS });
	assert.equal(out.lines.length, 0);
});

test("config: a project kind github without a GitHub origin is refused with exit code 3", async () => {
	const out = sink();
	const cwd = withProjectConfig(gitRepo(), { tracker: { kind: "github" } });
	await assert.rejects(
		() => resolveTrackerConfig({ cwd, stderr: out.stderr }),
		(error) =>
			error instanceof TrackerError &&
			error.exitCode === 3 &&
			error.message === FORCED_GITHUB_MESSAGE,
	);
});

test("config: TORUS_TRACKER=bogus is refused with exit code 2 naming the value", async () => {
	const out = sink();
	const cwd = gitRepo("git@github.com:acme/widgets.git");
	await withTrackerEnv("bogus", async () => {
		await assert.rejects(
			() => resolveTrackerConfig({ cwd, stderr: out.stderr }),
			(error) =>
				error instanceof TrackerError && error.exitCode === 2 && error.message.includes("bogus"),
		);
	});
	assert.equal(process.env.TORUS_TRACKER, undefined);
});

test("config: TORUS_TRACKER=off returns off with no repo", async () => {
	const out = sink();
	const cwd = gitRepo("git@github.com:acme/widgets.git");
	const resolved = await withTrackerEnv("off", () =>
		resolveTrackerConfig({ cwd, stderr: out.stderr }),
	);
	assert.deepEqual(resolved, { kind: "off", repo: null, ...PATHS, labels: DEFAULT_LABELS });
});

test("config: TORUS_TRACKER=local overrides a GitHub origin", async () => {
	const out = sink();
	const cwd = gitRepo("git@github.com:acme/widgets.git");
	const resolved = await withTrackerEnv("local", () =>
		resolveTrackerConfig({ cwd, stderr: out.stderr }),
	);
	assert.deepEqual(resolved, { kind: "local", repo: null, ...PATHS, labels: DEFAULT_LABELS });
});

test("config: a project kind local is honored in a GitHub-origin repo", async () => {
	const out = sink();
	const cwd = withProjectConfig(gitRepo("git@github.com:acme/widgets.git"), {
		tracker: { kind: "local" },
	});
	const resolved = await resolveTrackerConfig({ cwd, stderr: out.stderr });
	assert.deepEqual(resolved, { kind: "local", repo: null, ...PATHS, labels: DEFAULT_LABELS });
	assert.equal(out.lines.length, 0);
});

test("config: ssh.github.com, a port, a password-bearing userinfo, and a mixed-case host all detect github", async () => {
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
		const resolved = await resolveTrackerConfig({ cwd: gitRepo(origin), stderr: out.stderr });
		assert.deepEqual(resolved, { kind: "github", repo, ...PATHS, labels: DEFAULT_LABELS }, origin);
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

test("config: github.com as a path segment, a look-alike host, a misplaced authority, or a malformed remainder detects local", async () => {
	const out = sink();
	for (const origin of NOT_GITHUB_ORIGINS) {
		const resolved = await resolveTrackerConfig({ cwd: gitRepo(origin), stderr: out.stderr });
		assert.deepEqual(
			resolved,
			{ kind: "local", repo: null, ...PATHS, labels: DEFAULT_LABELS },
			origin,
		);
	}
	assert.equal(out.lines.length, 0);
});

test("config: a forced github over each non-GitHub origin is refused with exit code 3", async () => {
	const out = sink();
	for (const origin of NOT_GITHUB_ORIGINS) {
		const cwd = withProjectConfig(gitRepo(origin), { tracker: { kind: "github" } });
		await assert.rejects(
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

test("config: a project kind local and TORUS_TRACKER=off never run git; a detect does", async () => {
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
		const resolved = await resolveTrackerConfig({ cwd: repo, stderr: out.stderr });
		assert.deepEqual(resolved, { kind: "local", repo: null, ...PATHS, labels: DEFAULT_LABELS });
		assert.equal(existsSync(marker), false, "a project kind local ran git");
		const off = await withTrackerEnv("off", () =>
			resolveTrackerConfig({ cwd: repo, stderr: out.stderr }),
		);
		assert.deepEqual(off, { kind: "off", repo: null, ...PATHS, labels: DEFAULT_LABELS });
		assert.equal(existsSync(marker), false, "TORUS_TRACKER=off ran git");
		rmSync(path.join(repo, ".torus", "config.json"));
		_resetConfigCache();
		const detected = await resolveTrackerConfig({ cwd: repo, stderr: out.stderr });
		// The fake git fails, so the detect has no origin to read and lands on local.
		assert.deepEqual(detected, { kind: "local", repo: null, ...PATHS, labels: DEFAULT_LABELS });
		assert.equal(existsSync(marker), true, "a detect did not run git");
		assert.equal(readFileSync(marker, "utf8"), "remote get-url origin\n");
		assert.equal(out.lines.length, 0);
	} finally {
		process.env.PATH = originalPath;
	}
});

test("config: a user tracker.kind local is honored in a GitHub-origin repo", async () => {
	const file = configFilePath();
	assert.equal(file, path.join(HOME, "config.json"));
	writeFileSync(file, `${JSON.stringify({ tracker: { kind: "local" } })}\n`);
	_resetConfigCache();
	try {
		const out = sink();
		const cwd = gitRepo("git@github.com:acme/widgets.git");
		const resolved = await resolveTrackerConfig({ cwd, stderr: out.stderr });
		assert.deepEqual(resolved, { kind: "local", repo: null, ...PATHS, labels: DEFAULT_LABELS });
		assert.equal(out.lines.length, 0);
	} finally {
		rmSync(file);
		_resetConfigCache();
	}
});

test("config: a user tracker.labels kind override beats the project's through resolveTrackerConfig", async () => {
	const file = configFilePath();
	writeFileSync(
		file,
		`${JSON.stringify({ tracker: { labels: { kind: { spec: "user:plan", task: "user:task" } } } })}\n`,
	);
	_resetConfigCache();
	try {
		const out = sink();
		const cwd = withProjectConfig(gitRepo("git@github.com:acme/widgets.git"), {
			tracker: {
				labels: {
					kind: { spec: "proj:plan", task: "proj:task" },
					execution: { gap: "proj:gap" },
				},
			},
		});
		const resolved = await resolveTrackerConfig({ cwd, stderr: out.stderr });
		assert.deepEqual(resolved, {
			kind: "github",
			repo: "acme/widgets",
			...PATHS,
			labels: {
				...DEFAULT_LABELS,
				kind: { spec: "user:plan", task: "user:task" },
				execution: { gap: "proj:gap" },
			},
		});
		assert.equal(out.lines.length, 0);
	} finally {
		rmSync(file);
		_resetConfigCache();
	}
});

test("config: tracker.issuesPath resolves the store root and an empty value keeps the default", async () => {
	const out = sink();
	const cwd = withProjectConfig(gitRepo(), { tracker: { issuesPath: "state/tickets" } });
	const resolved = await resolveTrackerConfig({ cwd, stderr: out.stderr });
	assert.deepEqual(resolved, {
		kind: "local",
		repo: null,
		issuesPath: "state/tickets",
		initiativesPath: "docs/initiatives",
		labels: DEFAULT_LABELS,
	});
	assert.equal(out.lines.length, 0);
	const empty = withProjectConfig(gitRepo(), { tracker: { issuesPath: "" } });
	const emptyResolved = await resolveTrackerConfig({ cwd: empty, stderr: out.stderr });
	assert.equal(emptyResolved.issuesPath, "docs/issues");
	assert.equal(out.lines.length, 0);
});

test("config: tracker.issuesPath that is absolute or carries a .. component is refused with exit code 2", async () => {
	const out = sink();
	for (const bad of ["/tmp/store", "C:\\store", "../outside", "docs/../escape", "..\\escape"]) {
		const cwd = withProjectConfig(gitRepo(), { tracker: { issuesPath: bad } });
		await assert.rejects(
			() => resolveTrackerConfig({ cwd, stderr: out.stderr }),
			(error) =>
				error instanceof TrackerError &&
				error.exitCode === 2 &&
				error.message.includes(JSON.stringify(bad)),
			bad,
		);
	}
	assert.equal(out.lines.length, 0);
});

test("config: initiatives.path resolves the initiative directory and refuses the same shapes", async () => {
	const out = sink();
	const cwd = withProjectConfig(gitRepo(), { initiatives: { path: "notes/initiatives" } });
	const resolved = await resolveTrackerConfig({ cwd, stderr: out.stderr });
	assert.equal(resolved.initiativesPath, "notes/initiatives");
	assert.equal(resolved.issuesPath, "docs/issues");
	assert.equal(out.lines.length, 0);
	for (const bad of ["/abs", "a/../b"]) {
		const refused = withProjectConfig(gitRepo(), { initiatives: { path: bad } });
		await assert.rejects(
			() => resolveTrackerConfig({ cwd: refused, stderr: out.stderr }),
			(error) =>
				error instanceof TrackerError &&
				error.exitCode === 2 &&
				error.message.includes("initiatives.path"),
			bad,
		);
	}
});

test("config: the resolved issuesPath drives the local backend's store, and nothing lands under docs/issues", async () => {
	const cwd = withProjectConfig(gitRepo(), {
		tracker: { kind: "local", issuesPath: "state/tickets" },
	});
	const out = sink();
	const resolved = await resolveTrackerConfig({ cwd, stderr: out.stderr });
	const backend = createLocalBackend({
		cwd,
		stem: STEM,
		labels: DEFAULT_LABELS,
		issuesPath: resolved.issuesPath,
	});
	await backend.publishSpec({ plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) });
	assert.match(
		readFileSync(path.join(cwd, "state", "tickets", STEM, "issue.md"), "utf8"),
		/^Spec: tracker-plan$/m,
	);
	assert.ok(!existsSync(path.join(cwd, "docs")), "no default store was created");
});

test("config: the local backend refuses an issuesPath with a .. component at creation", () => {
	assert.throws(
		() =>
			createLocalBackend({
				cwd: ".",
				stem: null,
				labels: DEFAULT_LABELS,
				issuesPath: "../outside",
			}),
		(error) =>
			error instanceof TrackerError && error.exitCode === 2 && error.message.includes("../outside"),
	);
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

// ---- core ----

const STEM = "tracker-plan";
const FIXTURE = readFileSync(new URL("fixtures/tracker-plan.md", import.meta.url), "utf8");
const PARSED = parseSpec(FIXTURE);
const FIXTURE_TASKS = PARSED.waves.flatMap((wave) => wave.tasks);
/** The body block a local ticket file holds: `taskIssueBody` without its header block of three lines, which the file header carries instead. */
const localBody = (task) => {
	const body = taskIssueBody(task, STEM);
	return body.slice(body.indexOf("\n\n") + 2);
};

const AS_PUBLISHED = [
	"Write the shared fixture",
	"Parse the plan once",
	"Render the tracker",
	"Sync checkbox state",
	"Surface gap reasons",
].map((title, index) => ({
	ref: index + 1,
	plan: STEM,
	task: String(index + 1),
	wave: index < 3 ? 1 : 2,
	title,
	open: true,
	gap: false,
	blockers: index < 3 ? [] : [1, 2, 3],
	assignee: null,
	parent: 0,
}));

function localBackend(cwd, stem) {
	return createLocalBackend({ cwd, stem, labels: DEFAULT_LABELS });
}

/** Today's local date, the stamp every comment bullet carries. */
function today() {
	const now = new Date();
	const pad = (n) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function ticketFile(cwd, stem, ref) {
	const dir = path.join(cwd, "docs", "issues", stem);
	const prefix = `${String(ref).padStart(2, "0")}-`;
	return path.join(
		dir,
		readdirSync(dir).find((file) => file.startsWith(prefix)),
	);
}

/** Publish the fixture plan: the spec, then every wave task in order, each wave-2 ticket blocked by the previous wave's refs. */
async function publishFixture(backend, stem = STEM) {
	await backend.publishSpec({ plan: stem, title: PARSED.title, body: specBody(PARSED, stem) });
	let previous = [];
	for (const wave of PARSED.waves) {
		const refs = [];
		for (const task of wave.tasks) {
			refs.push(
				await backend.publishTaskIssue(
					{
						plan: stem,
						task: task.id,
						wave: task.wave,
						title: task.title,
						body: taskIssueBody(task, stem),
					},
					previous,
				),
			);
		}
		previous = refs;
	}
	return previous;
}

function ticket(overrides) {
	return {
		ref: 1,
		plan: "p",
		task: "1",
		wave: 1,
		title: "t",
		open: true,
		gap: false,
		blockers: [],
		assignee: null,
		...overrides,
	};
}

test("core: the frontier walks the published fixture as tickets are claimed, closed, and blocked", async () => {
	const backend = localBackend(tmpDir("torus-tracker-frontier-"), STEM);
	await publishFixture(backend);
	const frontier = async () =>
		computeFrontier(await backend.listTaskIssues(), STEM).map((t) => t.task);
	assert.deepEqual(await frontier(), ["1", "2", "3"]);
	await backend.claim(1, "Ada");
	assert.deepEqual(await frontier(), ["2", "3"]);
	await backend.close(1, "Done: task 1 closed");
	assert.deepEqual(await frontier(), ["2", "3"]);
	await backend.close(2, "Done: task 2 closed");
	await backend.close(3, "Done: task 3 closed");
	assert.deepEqual(await frontier(), ["4", "5"]);
	await backend.block(5, "fixture gap");
	assert.deepEqual(await frontier(), ["4"]);
});

test("core: a stem filter returns one plan; null spans every plan ordered by stem, wave, and numeric id", async () => {
	const cwd = tmpDir("torus-tracker-plans-");
	await publishFixture(localBackend(cwd, STEM));
	await publishFixture(localBackend(cwd, "a-second-plan"), "a-second-plan");
	const every = await createLocalBackend({
		cwd,
		stem: null,
		labels: DEFAULT_LABELS,
	}).listTaskIssues();
	const names = (tickets) => tickets.map((t) => `${t.plan}/${t.task}`);
	assert.deepEqual(names(computeFrontier(every, STEM)), [
		"tracker-plan/1",
		"tracker-plan/2",
		"tracker-plan/3",
	]);
	assert.deepEqual(names(computeFrontier(every, "a-second-plan")), [
		"a-second-plan/1",
		"a-second-plan/2",
		"a-second-plan/3",
	]);
	assert.deepEqual(names(computeFrontier(every, null)), [
		"a-second-plan/1",
		"a-second-plan/2",
		"a-second-plan/3",
		"tracker-plan/1",
		"tracker-plan/2",
		"tracker-plan/3",
	]);
	// Within a plan: wave ascending with null last, numeric ids ascending, then non-numeric ids by string.
	const mixed = [
		ticket({ plan: "z", ref: 1, wave: 1, task: "10" }),
		ticket({ plan: "z", ref: 2, wave: null, task: "1" }),
		ticket({ plan: "z", ref: 3, wave: 1, task: "9" }),
		ticket({ plan: "z", ref: 4, wave: 2, task: "a" }),
		ticket({ plan: "z", ref: 5, wave: 1, task: "b" }),
		ticket({ plan: "a", ref: 6, wave: 5, task: "F1" }),
	];
	assert.deepEqual(
		computeFrontier(mixed, null).map((t) => t.ref),
		[6, 3, 1, 5, 4, 2],
	);
});

test("core: a blocker ref absent from the list never blocks", () => {
	const orphan = ticket({ ref: 7, task: "7", blockers: [99, 1] });
	const one = ticket({ ref: 1 });
	// #1 is on the list and open, so it blocks; #99 is unknown and does not.
	assert.deepEqual(computeFrontier([one, orphan], "p"), [one]);
	assert.deepEqual(computeFrontier([orphan], "p"), [orphan]);
});

test("core: a blocker ref belonging to another plan never blocks", () => {
	// Only plan "a" has a #1: it does not block plan "b"'s ticket, which stays on the frontier.
	const foreign = ticket({ plan: "a", ref: 1 });
	const dependent = ticket({ plan: "b", ref: 2, task: "2", blockers: [1] });
	assert.deepEqual(computeFrontier([foreign, dependent], null), [foreign, dependent]);
	// Plan "a"'s own #1 does block its #2.
	const sibling = ticket({ plan: "a", ref: 2, task: "2", blockers: [1] });
	assert.deepEqual(computeFrontier([foreign, sibling], null), [foreign]);
});

test("core: a gap blocker never blocks, and a gap ticket is never on the frontier", () => {
	const gapped = ticket({ ref: 1, gap: true });
	const dependent = ticket({ ref: 2, task: "2", blockers: [1] });
	assert.deepEqual(computeFrontier([gapped, dependent], "p"), [dependent]);
});

test("core: a closed blocker is satisfied; a closed or assigned ticket is left out", () => {
	const closed = ticket({ ref: 1, open: false });
	const dependent = ticket({ ref: 2, task: "2", blockers: [1] });
	const assigned = ticket({ ref: 3, task: "3", assignee: "Ada" });
	assert.deepEqual(computeFrontier([closed, dependent, assigned], "p"), [dependent]);
});

test("core: specBody renders the Plan line, the four sections the plan has, and the wave tasks without F-tasks", () => {
	const body = specBody(PARSED, STEM);
	const sections = [
		"Destination",
		"Affected user & ideal state",
		"Constraints",
		"Stopping condition",
	].map((heading) => `## ${heading}\n\n${PARSED.sections.get(heading)}`);
	const rows = FIXTURE_TASKS.map((task) => `- [ ] ${task.id}. ${task.title}`);
	assert.equal(
		body,
		`${["Spec: tracker-plan", ...sections, `## Tasks\n\n${rows.join("\n")}`].join("\n\n")}\n`,
	);
	// The ideal-state table goes in verbatim, and the `## Waves` section stays out: its rows are the Tasks block.
	assert.ok(body.includes(`\n\n## Affected user & ideal state\n\n| User | Today | After |\n`));
	assert.equal(
		body.split("\n").includes("## Waves"),
		false,
		"the Waves section is the Tasks block, not a verbatim section",
	);
	assert.deepEqual(
		body
			.slice(body.indexOf("## Tasks"))
			.split("\n")
			.filter((line) => line.startsWith("- [ ] ")),
		rows,
	);
});

test("core: specBody renders all four sections in order and a task row without an id", () => {
	const plan = parseSpec(
		[
			"# Plan — Four sections",
			"## Stopping condition",
			"",
			"Stop here.",
			"## Destination",
			"",
			"There.",
			"## Affected user & ideal state",
			"",
			"For x.",
			"## Constraints",
			"",
			"- None",
			"## Waves",
			"### Wave 1 — Build",
			"",
			"- [ ] Untitled row",
			"- [ ] 7. Seventh",
			"",
			"### Final verification wave",
			"",
			"- [ ] F1. Review",
		].join("\n"),
	);
	assert.equal(
		specBody(plan, "four"),
		`${[
			"Spec: four",
			"## Destination\n\nThere.",
			"## Affected user & ideal state\n\nFor x.",
			"## Constraints\n\n- None",
			"## Stopping condition\n\nStop here.",
			"## Tasks\n\n- [ ] Untitled row\n- [ ] 7. Seventh",
		].join("\n\n")}\n`,
	);
});

test("core: taskIssueBody renders the header lines, Delivers, a rule, and one section per detail key in written order, Files, References, and Executor included", () => {
	const task = FIXTURE_TASKS.find((candidate) => candidate.id === "2");
	assert.deepEqual(Object.keys(task.detail), [
		"Files",
		"Change",
		"References",
		"Acceptance",
		"QA",
		"Executor",
		"Closes",
	]);
	const body = taskIssueBody(task, STEM);
	assert.equal(
		body,
		[
			"Spec: tracker-plan",
			"Task: 2",
			"Wave: 1",
			"",
			"Delivers: Parse the plan once",
			"",
			"---",
			"",
			"## Files",
			"",
			"extensions/specgrammar.ts, extensions/work/index.ts",
			"",
			"## Change",
			"",
			"Make the import at extensions/work/index.ts pull the one parser and keep the task wrapper thin.",
			"",
			"## References",
			"",
			"extensions/specgrammar.ts:103-149, extensions/work/index.ts:28",
			"",
			"## Acceptance",
			"",
			task.detail["Acceptance"],
			"",
			"## QA",
			"",
			task.detail["QA"],
			"",
			"## Executor",
			"",
			"builder",
			"",
			"## Closes",
			"",
			"GAP-2",
			"",
		].join("\n"),
	);
	// A null wave leaves `Wave: ` empty, and the plan row's lowercase gap key is just another detail section.
	const gapTask = FIXTURE_TASKS.find((candidate) => candidate.id === "5");
	const gapBody = taskIssueBody({ ...gapTask, wave: null }, STEM);
	assert.ok(
		gapBody.startsWith(
			"Spec: tracker-plan\nTask: 5\nWave: \n\nDelivers: Surface gap reasons\n\n---\n\n## blocked by\n\nfixture gap\n",
		),
		gapBody,
	);
});

test("core: taskIssueBody names the spec issue between Delivers and the rule only when given one", () => {
	const task = FIXTURE_TASKS.find((candidate) => candidate.id === "2");
	const withSpec = taskIssueBody(task, STEM, 173);
	assert.ok(
		withSpec.startsWith(
			"Spec: tracker-plan\nTask: 2\nWave: 1\n\nDelivers: Parse the plan once\n\nPart of #173\n\n---\n\n## Files\n",
		),
		withSpec,
	);
	assert.equal(taskIssueBody(task, STEM).includes("Part of"), false);
	assert.deepEqual(
		withSpec.split("\n").filter((line) => /^(?:Spec|Task|Wave|Delivers):/.test(line)),
		["Spec: tracker-plan", "Task: 2", "Wave: 1", "Delivers: Parse the plan once"],
	);
});

test("core: a detail value with continuation lines renders under its section with the list or fence intact", () => {
	const task = parseSpec(
		[
			"### Wave 1 — Build",
			"",
			"- [ ] 1. List the cases",
			"  Change: export the constants. Cases:",
			"    - (a) `auth status` exits 0 gives ok",
			"    - (b) `--version` prints 2.63.0 gives warn",
			"  QA: run the doctor:",
			"    ```sh",
			"    node --test foo",
			"    ```",
			"    and expect the row.",
			"",
		].join("\n"),
	).waves[0].tasks[0];
	assert.equal(
		taskIssueBody(task, STEM),
		[
			"Spec: tracker-plan",
			"Task: 1",
			"Wave: 1",
			"",
			"Delivers: List the cases",
			"",
			"---",
			"",
			"## Change",
			"",
			"export the constants. Cases:",
			"- (a) `auth status` exits 0 gives ok",
			"- (b) `--version` prints 2.63.0 gives warn",
			"",
			"## QA",
			"",
			"run the doctor:",
			"```sh",
			"node --test foo",
			"```",
			"and expect the row.",
			"",
		].join("\n"),
	);
});

test("core: a host:port in a detail value survives the redaction", () => {
	const task = FIXTURE_TASKS.find((candidate) => candidate.id === "3");
	assert.ok(task.detail["- QA"].includes("at localhost:3000/tracker."));
	assert.ok(taskIssueBody(task, STEM).includes(`## QA\n\n${task.detail["- QA"]}`));
});

test("core: the published body of the bullet-style fixture task carries QA once and Files, References, and Executor under their normalized names", () => {
	const task = FIXTURE_TASKS.find((candidate) => candidate.id === "3");
	assert.deepEqual(Object.keys(task.detail), [
		"Change",
		"Acceptance",
		"- Files",
		"- References",
		"- QA",
		"- Executor",
		"- Closes",
	]);
	const body = taskIssueBody(task, STEM);
	assert.equal(
		body,
		[
			"Spec: tracker-plan",
			"Task: 3",
			"Wave: 1",
			"",
			"Delivers: Render the tracker",
			"",
			"---",
			"",
			"## Change",
			"",
			"Render the parsed waves and tasks as a tracker page.",
			"",
			"## Acceptance",
			"",
			task.detail["Acceptance"],
			"",
			"## Files",
			"",
			"site/src/pages/tracker.astro",
			"",
			"## References",
			"",
			"site/src/pages/tracker.astro, site/AGENTS.md",
			"",
			"## QA",
			"",
			task.detail["- QA"],
			"",
			"## Executor",
			"",
			"builder",
			"",
			"## Closes",
			"",
			"GAP-3",
			"",
		].join("\n"),
	);
	for (const key of ["Files", "References", "Executor"]) {
		assert.ok(body.includes(`## ${key}\n`), key);
	}
});

test("core: redactPathLines drops the :line suffix from path tokens and leaves everything else", () => {
	const cases = [
		["extensions/foo.ts:12", "extensions/foo.ts"],
		["runtime/bin/torus.mjs:202-232", "runtime/bin/torus.mjs"],
		["`work/index.ts:28`", "`work/index.ts`"],
		["localhost:3000", "localhost:3000"],
		["10:30", "10:30"],
		["2.104.0", "2.104.0"],
		["QA: happy", "QA: happy"],
		["http://x:8080/y", "http://x:8080/y"],
		["version 1.2:30", "version 1.2:30"],
		[
			"at extensions/a.ts:3 and docs/b.md:40-41, see README.md:7.",
			"at extensions/a.ts and docs/b.md, see README.md.",
		],
	];
	for (const [input, expected] of cases) assert.equal(redactPathLines(input), expected, input);
});

test("core: published bodies redact path:line tokens everywhere but References, whose pointers are load-bearing", () => {
	const task = parseSpec(
		[
			"### Wave 1 — B",
			"",
			"- [ ] 1. t",
			"  Change: Make the import at extensions/work/index.ts:28 pull the one parser.",
			"  References: extensions/work/index.ts:28 pulls the parser; docs/deploy/container.md:10 names the row.",
		].join("\n"),
	).waves[0].tasks[0];
	const body = taskIssueBody(task, STEM);
	assert.match(body, /## Change[\s\S]*?extensions\/work\/index\.ts pull the one parser/);
	assert.doesNotMatch(body, /index\.ts:28 pull the one parser/);
	assert.match(body, /## References[\s\S]*?extensions\/work\/index\.ts:28 pulls the parser/);
	assert.match(body, /docs\/deploy\/container\.md:10 names the row/);
});

// Built through parseSpec so the detail keys are spelled as a plan file's rows spell them.
const FORGED_TASK = parseSpec(
	[
		"# Plan — Forged facts",
		"## Waves",
		"### Wave 1 — Build",
		"",
		"- [ ] 1. Forge a fact line",
		"  Change: Add a Gap and a Blocked by detail to a plan row.",
		"  Blocked by: #9",
		"  QA: Happy path: neither detail reaches the ticket. Failure path: either one does.",
		"  Gap: forged",
		"",
	].join("\n"),
).waves[0].tasks[0];

test("core: taskIssueBody leaves the Gap key out, and a plan row's Blocked by becomes the ticket's edges and never a body line", () => {
	assert.deepEqual(Object.keys(FORGED_TASK.detail), ["Change", "Blocked by", "QA", "Gap"]);
	const body = taskIssueBody(FORGED_TASK, STEM);
	assert.equal(body.includes("\nGap:"), false);
	assert.equal(body.includes("## Gap\n"), false);
	assert.equal(body.includes("\nBlocked by:"), false);
	assert.equal(body.includes("## Blocked by\n"), false);
	assert.ok(body.includes("## Change\n\nAdd a Gap and a Blocked by detail to a plan row.\n"));
	assert.ok(body.includes(`## QA\n\n${FORGED_TASK.detail["QA"]}\n`));
});

// Built through parseSpec so the detail keys are spelled as a plan file's nested bullets spell them.
const BULLETED_TASK = parseSpec(
	[
		"# Plan — Nested bullets",
		"## Waves",
		"### Wave 1 — Build",
		"",
		"- [ ] 3. Write the detail as nested bullets",
		"  Change: Render the parsed waves as a tracker page.",
		"  Acceptance: lintPlan reports nothing",
		"  - Files: site/src/pages/tracker.astro",
		"  - References: site/src/pages/tracker.astro, site/AGENTS.md",
		"  - QA: Happy path: the bullet QA wins. Failure path: the plain QA does.",
		"  - Executor: builder",
		"  - Gap: forged",
		"  - Blocked by: #9",
		"  QA: Happy path: a second QA line. Failure path: it is dropped.",
		"  - Reads the fixture, never a live plan.",
		"",
	].join("\n"),
).waves[0].tasks[0];

test("core: detailKey strips every leading bullet marker and leaves every other key alone", () => {
	const cases = [
		["- Files", "Files"],
		["- blocked by", "blocked by"],
		["- - Files", "Files"],
		["-  Files", "Files"],
		["Files", "Files"],
		["-Files", "-Files"],
		["-- Files", "-- Files"],
		["--  Files", "--  Files"],
		[" - Files", " - Files"],
		["-", "-"],
		["", ""],
	];
	for (const [key, expected] of cases) assert.equal(detailKey(key), expected, JSON.stringify(key));
});

test("core: taskIssueBody renders bullet-style detail keys under their normalized name, once, Files, References, and Executor included, and leaves Gap and Blocked by out however they are written", () => {
	assert.deepEqual(Object.keys(BULLETED_TASK.detail), [
		"Change",
		"Acceptance",
		"- Files",
		"- References",
		"- QA",
		"- Executor",
		"- Gap",
		"- Blocked by",
		"QA",
	]);
	const body = taskIssueBody(BULLETED_TASK, STEM);
	assert.equal(
		body,
		[
			"Spec: tracker-plan",
			"Task: 3",
			"Wave: 1",
			"",
			"Delivers: Write the detail as nested bullets",
			"",
			"---",
			"",
			"## Change",
			"",
			"Render the parsed waves as a tracker page.",
			"",
			"## Acceptance",
			"",
			"lintPlan reports nothing",
			"",
			"## Files",
			"",
			"site/src/pages/tracker.astro",
			"",
			"## References",
			"",
			"site/src/pages/tracker.astro, site/AGENTS.md",
			"",
			"## QA",
			"",
			"Happy path: a second QA line. Failure path: it is dropped.",
			"",
			"## Executor",
			"",
			"builder",
			"",
		].join("\n"),
	);
	for (const key of ["Gap", "Blocked by"]) {
		assert.equal(body.includes(`## ${key}\n`), false, key);
	}
	// The References value is verbatim with its path:line pointers intact: References is the redaction exemption.
	assert.ok(body.includes("## References\n\nsite/src/pages/tracker.astro, site/AGENTS.md\n"), body);
	// Written the other way round, the bullet key comes later and wins the same way.
	const { "- QA": bullet, QA: plain, ...rest } = BULLETED_TASK.detail;
	const reversed = taskIssueBody(
		{ ...BULLETED_TASK, detail: { ...rest, QA: plain, "- QA": bullet } },
		STEM,
	);
	assert.ok(
		reversed.includes(
			"## QA\n\nHappy path: the bullet QA wins. Failure path: the plain QA does.\n",
		),
		reversed,
	);
});

// Built through parseSpec so the detail keys are spelled as a plan file's rows spell them; the fixture carries no Seams row.
const SEAMS_TASK = parseSpec(
	[
		"# Plan — Seams",
		"## Waves",
		"### Wave 1 — Build",
		"",
		"- [ ] 1. Mind the seams",
		"  Seams: where the publish path meets applyState",
		"  Acceptance: the ticket carries both lines",
		"",
	].join("\n"),
).waves[0].tasks[0];

test("core: a plan row whose only detail lines are Seams and Acceptance publishes both, in written order, after Delivers", () => {
	assert.deepEqual(Object.keys(SEAMS_TASK.detail), ["Seams", "Acceptance"]);
	const body = taskIssueBody(SEAMS_TASK, STEM);
	assert.equal(
		body,
		[
			"Spec: tracker-plan",
			"Task: 1",
			"Wave: 1",
			"",
			"Delivers: Mind the seams",
			"",
			"---",
			"",
			"## Seams",
			"",
			"where the publish path meets applyState",
			"",
			"## Acceptance",
			"",
			"the ticket carries both lines",
			"",
		].join("\n"),
	);
});

// Built through parseSpec so the lint reads the plan as publish does; the F-task carries the pointers a plan may keep, and the first task's References shows References is read too.
const POINTING_PLAN = parseSpec(
	[
		"### Wave 1 — Build",
		"",
		"- [ ] 1. Point at the plan",
		"  Change: as the Target block under `## Edit text`, task 1, at `:539`; F2 repeats it on this plan's base.",
		"  References: extensions/tracker/github.ts:535-551, under `## Edit text`",
		"  Acceptance: the page gains `## Setup`",
		"  QA: evidence under $TORUS_STATE_DIR/work/plan.ledger.jsonl",
		"  Executor: builder",
		"",
		"- [ ] 2. Keep to the ticket",
		"  Change: export GH_NOT_FOUND_MESSAGE from extensions/tracker/github.ts (localhost:3000 stays).",
		"  Acceptance: npm test exits 0",
		"",
		"- [ ] F1. Review",
		"  Change: under `## Edit text`",
		"",
	].join("\n"),
);

test("core: taskLint refuses every published key that points into the plan file, at the task's row, naming the key and the pointer", () => {
	const refusal =
		"; the tracker publishes no plan file, so carry the text in the key or move the pointer to References";
	const privacy = "; the tracker is public, so write the reference repository-relative";
	assert.deepEqual(taskLint(POINTING_PLAN), [
		{ line: 3, message: `Change names a plan section (\`## Edit text\`)${refusal}` },
		{ line: 3, message: `References names a plan section (\`## Edit text\`)${refusal}` },
		{ line: 3, message: `QA carries the state directory (\`$TORUS_STATE_DIR\`)${privacy}` },
	]);
	const one = (change) =>
		taskLint(parseSpec(`### Wave 1 — B\n\n- [ ] 1. t\n  Change: ${change}\n  Acceptance: none\n`));
	assert.match(
		one("at `:214` and `:535-551`")[0]?.message ?? "",
		/^Change names a bare line number/,
	);
	assert.match(
		one("F2 repeats the run")[0]?.message ?? "",
		/^Change names a final-verification task/,
	);
	assert.match(
		one("verified on this plan's base")[0]?.message ?? "",
		/^Change names the plan itself/,
	);
	// One violation per key, for the first pointer in the text.
	assert.equal(one("F2 under `## Edit text`").length, 1);
});

test("core: taskLint passes the fixture and a key that keeps to the ticket, reads References, and never an F-task", () => {
	assert.deepEqual(taskLint(PARSED), []);
	const second = POINTING_PLAN.waves[0].tasks[1];
	assert.deepEqual(
		taskLint({ ...POINTING_PLAN, waves: [{ ...POINTING_PLAN.waves[0], tasks: [second] }] }),
		[],
	);
	// Every violation sits on the first task's row: the F-task never publishes, and References is read like any key.
	assert.deepEqual(
		taskLint(POINTING_PLAN).map((violation) => violation.line),
		[3, 3, 3],
	);
	const bulleted = parseSpec(
		"### Wave 1 — B\n\n- [ ] 1. t\n  Acceptance: none\n  - QA: see $TORUS_STATE_DIR\n",
	);
	assert.match(taskLint(bulleted)[0]?.message ?? "", /^QA carries the state directory/);
});

// Built through parseSpec so the lint reads the plan as publish does: References is the sanctioned pointer home.
const REFS_PLAN = parseSpec(
	[
		"### Wave 1 — Build",
		"",
		"- [ ] 1. Read the references",
		"  References: `extensions/tracker/github.ts:535-551`, `runtime/bin/torus.mjs:202-232`, tests/tracker.test.mjs",
		"  Acceptance: npm test exits 0",
		"",
	].join("\n"),
);

test("core: taskLint lets a References value carry backticked repo pointers and skips the bare-line-number leg there alone, while a bare `:539` in Change still refuses", () => {
	assert.deepEqual(taskLint(REFS_PLAN), []);
	const bare = parseSpec(
		"### Wave 1 — B\n\n- [ ] 1. t\n  References: see the parser, `:539`\n  Acceptance: none\n",
	);
	assert.deepEqual(taskLint(bare), []);
	const change = parseSpec(
		"### Wave 1 — B\n\n- [ ] 1. t\n  Change: at `:539`\n  Acceptance: none\n",
	);
	assert.match(taskLint(change)[0]?.message ?? "", /^Change names a bare line number/);
});

test("core: taskLint refuses a published key whose single bullet or paragraph runs past 60 words, and passes bullets, a fence, and the boundary", () => {
	const run = (value) =>
		taskLint(parseSpec(`### Wave 1 — B\n\n- [ ] 1. t\n  Change: ${value}\n  Acceptance: none\n`));
	const runOn = Array.from({ length: 61 }, (_, i) => `word${i}`).join(" ");
	assert.match(
		run(runOn)[0]?.message ?? "",
		/^Change reads as a prose wall \(61 words in one paragraph\); write the value as bullets, one claim per bullet$/,
	);
	const bulletedRunOn = Array.from({ length: 61 }, (_, i) => `word${i}`).join("\n    ");
	assert.match(
		run(`- ${bulletedRunOn}`)[0]?.message ?? "",
		/^Change reads as a prose wall \(61 words in one bullet\)/,
	);
	// Given short one-claim bullets and a fenced command, the wall budget reads neither; exactly 60 words closes it.
	assert.deepEqual(
		run(
			[
				"- adds the wrapper and bakes it as the ENTRYPOINT",
				"- drops the CMD line",
				"",
				"```sh",
				runOn,
				"```",
			].join("\n    "),
		),
		[],
	);
	assert.deepEqual(run(Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ")), []);
	// The bullet shape closes at exactly 60 words too: the marker does not count as a word.
	assert.deepEqual(run(`- ${Array.from({ length: 60 }, (_, i) => `word${i}`).join("\n    ")}`), []);
});

test("core: privatePathNames names the authoring home's layout, the tilde state spell, and the state dir, and passes container paths", () => {
	const home = "/home/alice";
	assert.deepEqual(privatePathNames("reads /home/alice/secret/work", home), {
		names: "a path under the authoring home (`/home/alice`)",
		match: "/home/alice",
	});
	// A bare home, a trailing slash, and the home as a sibling's prefix: the
	// first two leak, the third does not (the boundary stops at the digit).
	assert.deepEqual(privatePathNames("lives at /home/alice", home), {
		names: "a path under the authoring home (`/home/alice`)",
		match: "/home/alice",
	});
	assert.deepEqual(privatePathNames("checkout /home/alice/torus", home), {
		names: "a path under the authoring home (`/home/alice`)",
		match: "/home/alice",
	});
	assert.equal(privatePathNames("sibling /home/alice2/x", home), undefined);
	// Standard container paths are not machine detail.
	assert.equal(
		privatePathNames("patches /etc/passwd, /tmp/torus-home, /usr/local/bin", home),
		undefined,
	);
	assert.deepEqual(privatePathNames("reads ~/.torus/work/x.ledger.jsonl", home), {
		names: "a state directory under the home (`~/.torus`)",
		match: "~/.torus",
	});
	assert.deepEqual(privatePathNames("evidence in $TORUS_STATE_DIR/work/x", home), {
		names: "the state directory (`$TORUS_STATE_DIR`)",
		match: "$TORUS_STATE_DIR",
	});
	// The empty home disables the home-prefix leg only; the spelling legs hold.
	assert.equal(privatePathNames("reads /home/alice/secret", ""), undefined);
	assert.deepEqual(privatePathNames("reads ~/.pi/state", ""), {
		names: "a state directory under the home (`~/.pi`)",
		match: "~/.pi",
	});
	// Several leaks report the first in the text.
	assert.deepEqual(privatePathNames("/home/alice then ~/.torus", home), {
		names: "a path under the authoring home (`/home/alice`)",
		match: "/home/alice",
	});
});

test("core: taskLint refuses a private filesystem path in a key or the Delivers title; the empty home disables only the home-prefix leg", () => {
	const home = "/home/alice";
	const one = (change) =>
		taskLint(
			parseSpec(`### Wave 1 — B\n\n- [ ] 1. t\n  Change: ${change}\n  Acceptance: none\n`),
			home,
		);
	assert.deepEqual(one("the gate runs at /home/alice/gates/plan.gate.md"), [
		{
			line: 3,
			message:
				"Change carries a path under the authoring home (`/home/alice`); the tracker is public, so write the reference repository-relative",
		},
	]);
	assert.deepEqual(one("evidence in $TORUS_STATE_DIR/work/x.ledger.jsonl"), [
		{
			line: 3,
			message:
				"Change carries the state directory (`$TORUS_STATE_DIR`); the tracker is public, so write the reference repository-relative",
		},
	]);
	// A title leak reports at Delivers.
	const titled = parseSpec(
		`### Wave 1 — B\n\n- [ ] 1. Fix /home/alice/tools/hook\n  Change: the hook fires\n  Acceptance: none\n`,
	);
	assert.deepEqual(taskLint(titled, home), [
		{
			line: 3,
			message:
				"Delivers carries a path under the authoring home (`/home/alice`); the tracker is public, so write the reference repository-relative",
		},
	]);
	// Without a home, a foreign home path is not machine detail; the tilde spell still is.
	assert.deepEqual(
		taskLint(
			parseSpec(`### Wave 1 — B\n\n- [ ] 1. t\n  Change: /home/alice/x\n  Acceptance: none\n`),
		),
		[],
	);
	assert.match(
		taskLint(
			parseSpec(`### Wave 1 — B\n\n- [ ] 1. t\n  Change: ~/.torus/x\n  Acceptance: none\n`),
		)[0]?.message ?? "",
		/^Change carries a state directory under the home/,
	);
});

test("core: specLint refuses a private filesystem path in a published spec section, at the plan line the leak sits on", () => {
	const home = "/home/alice";
	const source = [
		"# Plan — Leak",
		"",
		"## Destination",
		"",
		"The gate passes.",
		"",
		"## Constraints",
		"",
		"- The gate report lives at /home/alice/state/gates/plan.gate.md.",
		"- Standard paths (/etc/passwd) publish.",
		"",
	].join("\n");
	const plan = parseSpec(source);
	assert.deepEqual(specLint(plan, source, home), [
		{
			line: 9,
			message:
				"Constraints carries a path under the authoring home (`/home/alice`); the tracker is public, so write the reference repository-relative",
		},
	]);
	// A section the spec body does not publish is never read.
	const filesOnly = "# Plan — L\n\n## Files\n\n/home/alice/x\n\n## Stopping condition\n\nclean\n";
	assert.deepEqual(specLint(parseSpec(filesOnly), filesOnly, home), []);
});

test("core: gapReason reads the plain blocked by key, then the bullet key, else says no reason was recorded", () => {
	const gapRow = (detail) => ({ id: "5", line: 3, wave: 2, title: "t", state: "gap", detail });
	assert.equal(
		gapReason(gapRow({ "blocked by": "fixture gap", "- blocked by": "the bullet" })),
		"fixture gap",
	);
	assert.equal(gapReason(gapRow({ "- blocked by": "fixture gap" })), "fixture gap");
	assert.equal(gapReason(gapRow({ "blocked by": "fixture gap" })), "fixture gap");
	assert.equal(gapReason(gapRow({})), "gap closed, no reason recorded");
	assert.equal(
		gapReason(gapRow({ "blocked by": "", "- blocked by": "" })),
		"gap closed, no reason recorded",
	);
	assert.equal(gapReason(gapRow({ Blocked: "not the key" })), "gap closed, no reason recorded");
	const rows = parseSpec(
		[
			"### Wave 2 — Sync",
			"",
			"- [~] 5. Surface gap reasons",
			"  blocked by: plain reason",
			"- [~] 6. Nested reason",
			"  - blocked by: bullet reason",
			"- [~] 7. No reason",
			"  Acceptance: nothing",
			"",
		].join("\n"),
	).waves[0].tasks;
	assert.deepEqual(rows.map(gapReason), [
		"plain reason",
		"bullet reason",
		"gap closed, no reason recorded",
	]);
	assert.equal(gapReason(FIXTURE_TASKS[4]), "fixture gap");
});

test("core: redactPathLines drops line, range, and column suffixes from path tokens up to a boundary and leaves hostnames, ports, versions, and times alone", () => {
	const cases = [
		["a.ts:12:30", "a.ts"],
		["extensions/foo.ts:12", "extensions/foo.ts"],
		["`work/index.ts:28`", "`work/index.ts`"],
		["runtime/bin/torus.mjs:202-232", "runtime/bin/torus.mjs"],
		["a.ts:1-2", "a.ts"],
		["a.ts:12.", "a.ts."],
		["(a.ts:12)", "(a.ts)"],
		["docs/contrib/style.md:3", "docs/contrib/style.md"],
		["package.json:3", "package.json"],
		["example.com:8080/tracker", "example.com:8080/tracker"],
		["staging.example.com:8443", "staging.example.com:8443"],
		["ghcr.io/tankdonut/torus:1.2", "ghcr.io/tankdonut/torus:1.2"],
		["localhost:3000", "localhost:3000"],
		["10:30", "10:30"],
		["2.104.0", "2.104.0"],
		["http://x:8080/y", "http://x:8080/y"],
		["foo.ts:12abc", "foo.ts:12abc"],
		["a.ts:1-2-3", "a.ts:1-2-3"],
		["Makefile:12", "Makefile:12"],
		[".editorconfig:4", ".editorconfig:4"],
		["QA: happy", "QA: happy"],
	];
	for (const [input, expected] of cases) assert.equal(redactPathLines(input), expected, input);
});

test("core: a taskIssueBody detail line loses a file:line:column and keeps a hostname with its port", () => {
	const task = parseSpec(
		[
			"# Plan — Positions",
			"## Waves",
			"### Wave 1 — Build",
			"",
			"- [ ] 1. Fix the errors",
			"  Change: Fix the Biome error at extensions/foo.ts:12:30 and the staging redirect at staging.example.com:8443/.",
			"  QA: Happy path: the path loses its column and the host keeps its port. Failure path: either one changes.",
			"",
		].join("\n"),
	).waves[0].tasks[0];
	const body = taskIssueBody(task, STEM);
	assert.ok(
		body.includes(
			"## Change\n\nFix the Biome error at extensions/foo.ts and the staging redirect at staging.example.com:8443/.\n",
		),
	);
});

// ---- local ----

test("local: publishing the fixture writes issue.md and five ticket files numbered in publish order", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	await publishFixture(localBackend(cwd, STEM));
	const dir = path.join(cwd, "docs", "issues", STEM);
	assert.deepEqual(readdirSync(dir).sort(), [
		"01-write-the-shared-fixture.md",
		"02-parse-the-plan-once.md",
		"03-render-the-tracker.md",
		"04-sync-checkbox-state.md",
		"05-surface-gap-reasons.md",
		"issue.md",
	]);
	assert.equal(
		readFileSync(path.join(dir, "issue.md"), "utf8"),
		`Spec: ${STEM}\nLabels: torus:spec\nStatus: open\n\n${specBody(PARSED, STEM)}`,
	);
	for (const ref of [4, 5]) {
		const text = readFileSync(ticketFile(cwd, STEM, ref), "utf8");
		assert.ok(text.includes("\n\nBlocked by: #1, #2, #3\n\n## Comments\n\n"), text);
	}
	const first = readFileSync(ticketFile(cwd, STEM, 1), "utf8");
	assert.ok(
		first.startsWith(`Spec: ${STEM}\nTask: 1\nWave: 1\nStatus: open\nAssignee:\n\n`),
		first,
	);
	assert.equal(first.includes("Blocked by:"), false);
	assert.ok(first.endsWith(`${localBody(FIXTURE_TASKS[0])}\n## Comments\n\n`), first);
});

test("local: a ticket published with a state opens with its State line after Assignee under the resolved name of the role, and a later applyState replaces that line in place", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	const input = {
		plan: STEM,
		task: "1",
		wave: 1,
		title: "First",
		body: taskIssueBody(FIXTURE_TASKS[0], STEM),
		state: "ready-for-agent",
	};
	assert.equal(await backend.publishTaskIssue(input, []), 1);
	assert.equal(
		readFileSync(ticketFile(cwd, STEM, 1), "utf8"),
		`Spec: ${STEM}\nTask: 1\nWave: 1\nStatus: open\nAssignee:\nState: ready-for-agent\n\n${localBody(FIXTURE_TASKS[0])}\n## Comments\n\n`,
	);
	assert.deepEqual(await backend.listTaskIssues(), [AS_PUBLISHED[0]]);

	await backend.applyState(1, { state: "needs-info" });
	const retriaged = readFileSync(ticketFile(cwd, STEM, 1), "utf8");
	assert.ok(
		retriaged.startsWith(
			`Spec: ${STEM}\nTask: 1\nWave: 1\nStatus: open\nAssignee:\nState: needs-info\n\n`,
		),
		retriaged,
	);
	assert.equal(retriaged.split("\n").filter((line) => line.startsWith("State:")).length, 1);

	const labels = {
		...DEFAULT_LABELS,
		state: { ...DEFAULT_LABELS.state, "ready-for-agent": "grab-it" },
	};
	const other = tmpDir("torus-tracker-local-");
	await createLocalBackend({ cwd: other, stem: STEM, labels }).publishTaskIssue(input, []);
	const renamed = readFileSync(ticketFile(other, STEM, 1), "utf8");
	assert.ok(
		renamed.startsWith(
			`Spec: ${STEM}\nTask: 1\nWave: 1\nStatus: open\nAssignee:\nState: grab-it\n\n`,
		),
		renamed,
	);
	assert.equal(renamed.includes("ready-for-agent"), false);
});

test("local: listTaskIssues reads every field back as published", async () => {
	const backend = localBackend(tmpDir("torus-tracker-local-"), STEM);
	await publishFixture(backend);
	assert.deepEqual(await backend.listTaskIssues(), AS_PUBLISHED);
});

test("local: publishSpec is idempotent: an existing spec with the same Plan line is left alone", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	const spec = { plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) };
	assert.equal(await backend.publishSpec(spec), 0);
	const file = path.join(cwd, "docs", "issues", STEM, "issue.md");
	writeFileSync(file, `${readFileSync(file, "utf8")}hand-edited trailer\n`);
	assert.equal(await backend.publishSpec(spec), 0);
	assert.ok(readFileSync(file, "utf8").endsWith("hand-edited trailer\n"));
	assert.deepEqual(readdirSync(path.dirname(file)), ["issue.md"]);
});

test("local: updateBody rewrites the spec body and returns true, with the header lines intact", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	assert.equal(
		await backend.publishSpec({ plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) }),
		0,
	);
	const file = path.join(cwd, "docs", "issues", STEM, "issue.md");
	assert.equal(await backend.updateBody(0, "## Goal\n\nRewritten body.\n"), true);
	assert.equal(
		readFileSync(file, "utf8"),
		`Spec: ${STEM}\nLabels: torus:spec\nStatus: open\n\n## Goal\n\nRewritten body.\n\n## Comments\n\n`,
	);
});

test("local: updateBody with an unchanged body, even one differing only in line endings, writes nothing and returns false", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await backend.publishSpec({ plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) });
	const file = path.join(cwd, "docs", "issues", STEM, "issue.md");
	const published = readFileSync(file, "utf8");
	assert.equal(await backend.updateBody(0, specBody(PARSED, STEM)), false);
	assert.equal(readFileSync(file, "utf8"), published);
	assert.equal(await backend.updateBody(0, "## Goal\r\n\r\nRewritten body.\r\n"), true);
	const rewritten = readFileSync(file, "utf8");
	assert.equal(await backend.updateBody(0, "## Goal\n\nRewritten body.\n"), false);
	assert.equal(readFileSync(file, "utf8"), rewritten);
});

test("local: an issue.md carrying another plan's Plan line is refused rather than overwritten", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await backend.publishSpec({ plan: STEM, title: PARSED.title, body: "Spec: tracker-plan\n" });
	const file = path.join(cwd, "docs", "issues", STEM, "issue.md");
	writeFileSync(file, readFileSync(file, "utf8").replace(`Spec: ${STEM}`, "Spec: other-plan"));
	await assert.rejects(
		() => backend.publishSpec({ plan: STEM, title: PARSED.title, body: "Spec: tracker-plan\n" }),
		(error) =>
			error instanceof TrackerError &&
			error.exitCode === 1 &&
			error.message.includes("other-plan") &&
			error.message.includes("issue.md"),
	);
});

test("local: a later publishTaskIssue continues the numbering from the highest numbered file", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	await backend.listTaskIssues();
	const ref = await backend.publishTaskIssue(
		{
			plan: STEM,
			task: "6",
			wave: 2,
			title: "Sixth task",
			body: taskIssueBody(FIXTURE_TASKS[0], STEM),
		},
		[5],
	);
	assert.equal(ref, 6);
	assert.ok(readdirSync(path.join(cwd, "docs", "issues", STEM)).includes("06-sixth-task.md"));
	assert.equal(
		await backend.publishTaskIssue(
			{ plan: STEM, task: "6", wave: 2, title: "Sixth task", body: "Spec: tracker-plan\n" },
			[],
		),
		7,
	);
	const fresh = localBackend(tmpDir("torus-tracker-local-"), STEM);
	assert.equal(
		await fresh.publishTaskIssue(
			{ plan: STEM, task: "1", wave: 1, title: "First", body: "Spec: x\n" },
			[],
		),
		1,
	);
});

test("local: addEdge adds a blocker to the Blocked by line, ascending and deduplicated, or inserts the line", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	await backend.addEdge(5, 4);
	await backend.addEdge(5, 4);
	const fifth = readFileSync(ticketFile(cwd, STEM, 5), "utf8");
	assert.ok(fifth.includes("\n\nBlocked by: #1, #2, #3, #4\n\n## Comments\n\n"), fifth);
	assert.deepEqual((await backend.listTaskIssues())[4].blockers, [1, 2, 3, 4]);
	await backend.addEdge(2, 3);
	const second = readFileSync(ticketFile(cwd, STEM, 2), "utf8");
	assert.ok(
		second.endsWith(`${localBody(FIXTURE_TASKS[1])}\nBlocked by: #3\n\n## Comments\n\n`),
		second,
	);
	assert.deepEqual((await backend.listTaskIssues())[1].blockers, [3]);
});

test("local: addEdge on a ticket that does not exist throws TrackerError with exit code 1", async () => {
	const backend = localBackend(tmpDir("torus-tracker-local-"), STEM);
	await publishFixture(backend);
	await assert.rejects(
		() => backend.addEdge(9, 1),
		(error) =>
			error instanceof TrackerError && error.exitCode === 1 && error.message.includes("#9"),
	);
});

test("local: block sets Status gap, keeps one Gap line in the body block, and appends the dated reason", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const date = today();
	await backend.block(5, "fixture gap");
	const fifth = readFileSync(ticketFile(cwd, STEM, 5), "utf8");
	assert.ok(fifth.includes("\nStatus: gap\n"), fifth);
	assert.ok(
		fifth.endsWith(
			`\n\nBlocked by: #1, #2, #3\nGap: fixture gap\n\n## Comments\n\n- ${date} fixture gap\n`,
		),
		fifth,
	);
	const gapped = (await backend.listTaskIssues())[4];
	assert.equal(gapped.gap, true);
	assert.equal(gapped.open, true);
	// A ticket without a Blocked by line gets the Gap line behind one blank line.
	await backend.block(1, "why");
	assert.ok(
		readFileSync(ticketFile(cwd, STEM, 1), "utf8").endsWith(
			`${localBody(FIXTURE_TASKS[0])}\nGap: why\n\n## Comments\n\n- ${date} why\n`,
		),
	);
	// A second block replaces the Gap line and adds a second comment, never a second Gap line.
	await backend.block(5, "still blocked");
	const again = readFileSync(ticketFile(cwd, STEM, 5), "utf8");
	assert.equal(again.split("\n").filter((line) => line.startsWith("Gap:")).length, 1);
	assert.ok(again.includes("\nGap: still blocked\n\n## Comments\n\n"), again);
	assert.equal(again.split("\n").filter((line) => line.startsWith(`- ${date} `)).length, 2);
});

test("local: close sets Status closed and appends a dated bullet, the evidence as an indented fenced block", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const date = today();
	await backend.close(2, `Done: task 2 closed ${date}`, "evidence text");
	const second = readFileSync(ticketFile(cwd, STEM, 2), "utf8");
	assert.ok(second.includes("\nStatus: closed\n"), second);
	assert.ok(
		second.endsWith(
			`\n\n## Comments\n\n- ${date} Done: task 2 closed ${date}\n\n  \`\`\`text\n  evidence text\n  \`\`\`\n`,
		),
		second,
	);
	assert.equal((await backend.listTaskIssues())[1].open, false);
	await backend.close(3, "Done: task 3");
	await backend.close(4, "Done: task 4", "line one\nline two\n");
	const third = readFileSync(ticketFile(cwd, STEM, 3), "utf8");
	assert.ok(third.endsWith(`\n\n## Comments\n\n- ${date} Done: task 3\n`), third);
	const fourth = readFileSync(ticketFile(cwd, STEM, 4), "utf8");
	assert.ok(
		fourth.endsWith(`\n- ${date} Done: task 4\n\n  \`\`\`text\n  line one\n  line two\n  \`\`\`\n`),
		fourth,
	);
});

test("local: claim writes the assignee header and an empty claim clears it", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	await backend.claim(1, "Ada");
	const first = readFileSync(ticketFile(cwd, STEM, 1), "utf8");
	assert.ok(
		first.startsWith(`Spec: ${STEM}\nTask: 1\nWave: 1\nStatus: open\nAssignee: Ada\n\n`),
		first,
	);
	assert.equal((await backend.listTaskIssues())[0].assignee, "Ada");
	await backend.claim(1, "");
	assert.ok(
		readFileSync(ticketFile(cwd, STEM, 1), "utf8").includes("\nStatus: open\nAssignee:\n\n"),
	);
	assert.equal((await backend.listTaskIssues())[0].assignee, null);
});

test("local: a null stem lists every plan directory sorted by plan then ref; a stem lists its own only", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	await publishFixture(localBackend(cwd, STEM));
	await publishFixture(localBackend(cwd, "a-second-plan"), "a-second-plan");
	const every = await createLocalBackend({
		cwd,
		stem: null,
		labels: DEFAULT_LABELS,
	}).listTaskIssues();
	assert.deepEqual(
		every.map((t) => `${t.plan}#${t.ref}`),
		[
			"a-second-plan#1",
			"a-second-plan#2",
			"a-second-plan#3",
			"a-second-plan#4",
			"a-second-plan#5",
			"tracker-plan#1",
			"tracker-plan#2",
			"tracker-plan#3",
			"tracker-plan#4",
			"tracker-plan#5",
		],
	);
	assert.deepEqual(
		(await localBackend(cwd, STEM).listTaskIssues()).map((t) => t.plan),
		Array(5).fill(STEM),
	);
	assert.deepEqual(await localBackend(tmpDir("torus-tracker-local-"), STEM).listTaskIssues(), []);
});

test("local: every write on a null-stem backend throws TrackerError with exit code 1 naming the operation", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = createLocalBackend({ cwd, stem: null, labels: DEFAULT_LABELS });
	const spec = { plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) };
	const one = { plan: STEM, task: "1", wave: 1, title: "One", body: "Spec: tracker-plan\n" };
	for (const [operation, call] of [
		["publishSpec", () => backend.publishSpec(spec)],
		["publishTaskIssue", () => backend.publishTaskIssue(one, [])],
		["addEdge", () => backend.addEdge(1, 2)],
		["close", () => backend.close(1, "done")],
		["block", () => backend.block(1, "why")],
		["claim", () => backend.claim(1, "Ada")],
	]) {
		await assert.rejects(
			call,
			(error) =>
				error instanceof TrackerError && error.exitCode === 1 && error.message.includes(operation),
			operation,
		);
	}
	assert.equal(existsSync(path.join(cwd, ".torus")), false);
});

test("local: a hand-edited Blocked by line is what listTaskIssues reports", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const file = ticketFile(cwd, STEM, 4);
	writeFileSync(
		file,
		readFileSync(file, "utf8").replace("Blocked by: #1, #2, #3", "Blocked by: #3, #9"),
	);
	assert.deepEqual((await backend.listTaskIssues())[3].blockers, [3, 9]);
	// The edit survives the next write to that file.
	await backend.claim(4, "Grace");
	assert.ok(readFileSync(file, "utf8").includes("\nBlocked by: #3, #9\n"));
});

test("local: rewriting a ticket with nothing changed leaves the file byte for byte", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const before = [1, 5].map((ref) => readFileSync(ticketFile(cwd, STEM, ref), "utf8"));
	await backend.claim(1, "");
	await backend.addEdge(5, 1);
	assert.deepEqual(
		[1, 5].map((ref) => readFileSync(ticketFile(cwd, STEM, ref), "utf8")),
		before,
	);
});

test("local: ensureLabels and dispose do nothing", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await backend.ensureLabels([DEFAULT_LABELS.kind.spec, DEFAULT_LABELS.kind.task]);
	backend.dispose();
	assert.equal(existsSync(path.join(cwd, ".torus")), false);
});

test("local: a numbered file without a Task header, an unnumbered file, and issue.md are not tickets", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const dir = path.join(cwd, "docs", "issues", STEM);
	writeFileSync(
		path.join(dir, "06-notes.md"),
		`Spec: ${STEM}\nStatus: open\n\nNotes, not a task issue.\n`,
	);
	writeFileSync(path.join(dir, "notes.md"), "Task: 9\n");
	writeFileSync(path.join(dir, "07.txt"), "Task: 9\n");
	assert.deepEqual(
		(await backend.listTaskIssues()).map((t) => t.ref),
		[1, 2, 3, 4, 5],
	);
	// Numbering still steps past the numbered intruder so no file is ever replaced.
	const ref = await backend.publishTaskIssue(
		{ plan: STEM, task: "6", wave: null, title: "Sixth", body: "Spec: tracker-plan\n" },
		[],
	);
	assert.equal(ref, 7);
	assert.ok(readdirSync(dir).includes("07-sixth.md"));
});

test("local: slugs are lowercase alphanumerics, cut at 40 characters, `task` when empty, and deduplicated", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	const publish = (title) =>
		backend.publishTaskIssue(
			{ plan: STEM, task: "1", wave: 1, title, body: "Spec: tracker-plan\n" },
			[],
		);
	for (const title of [
		"Parse the plan once",
		"Parse the plan once",
		"  --Parse the plan once--  ",
		"!!!",
		"A task whose title runs well past forty characters and keeps going",
	])
		await publish(title);
	assert.deepEqual(readdirSync(path.join(cwd, "docs", "issues", STEM)), [
		"01-parse-the-plan-once.md",
		"02-parse-the-plan-once-2.md",
		"03-parse-the-plan-once-3.md",
		"04-task.md",
		"05-a-task-whose-title-runs-well-past-forty.md",
	]);
});

test("local: an empty, aliasing, separator-bearing, or NUL-bearing stem throws TrackerError with exit code 2 before anything is written", () => {
	for (const stem of ["", ".", "..", "../x", "a/b", "a\\b", "a\0b"]) {
		const cwd = tmpDir("torus-tracker-stem-");
		const label = JSON.stringify(stem);
		assert.throws(
			() => createLocalBackend({ cwd, stem, labels: DEFAULT_LABELS }),
			(error) =>
				error instanceof TrackerError && error.exitCode === 2 && error.message.includes(label),
			label,
		);
		assert.equal(existsSync(path.join(cwd, ".torus")), false, label);
	}
});

test("local: every write on a symlinked docs, issues directory, or plan directory throws TrackerError with exit code 2 and writes nothing into the target", async () => {
	const spec = { plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) };
	const one = { plan: STEM, task: "1", wave: 1, title: "One", body: `Spec: ${STEM}\n` };
	const writes = (backend) => [
		["publishSpec", () => backend.publishSpec(spec)],
		["publishTaskIssue", () => backend.publishTaskIssue(one, [])],
		["addEdge", () => backend.addEdge(1, 2)],
		["close", () => backend.close(1, "done")],
		["block", () => backend.block(1, "why")],
		["claim", () => backend.claim(1, "Ada")],
	];
	for (const component of [
		"docs",
		path.join("docs", "issues"),
		path.join("docs", "issues", STEM),
	]) {
		const cwd = tmpDir("torus-tracker-symlink-");
		const target = tmpDir("torus-tracker-symlink-target-");
		const link = path.join(cwd, component);
		mkdirSync(path.dirname(link), { recursive: true });
		symlinkSync(target, link, "dir");
		const label = `${component}: `;
		const backend = localBackend(cwd, STEM);
		for (const [operation, call] of writes(backend)) {
			await assert.rejects(
				call,
				(error) =>
					error instanceof TrackerError &&
					error.exitCode === 2 &&
					error.message.includes(
						`${operation}: ${link} is a symlink; the local tracker store refuses to write through one`,
					),
				`${label}${operation}`,
			);
		}
		assert.deepEqual(readdirSync(target), [], `${label}something was written into the target`);
		if (component !== "docs") {
			assert.deepEqual(readdirSync(path.join(cwd, "docs")), ["issues"], label);
		}
		if (component.endsWith(STEM)) {
			assert.deepEqual(readdirSync(path.join(cwd, "docs", "issues")), [STEM], label);
		}
	}

	// A dangling plan-directory link is refused the same way: the lstat sees
	// the link, not its missing target, and nothing is created anywhere in
	// the store.
	{
		const cwd = tmpDir("torus-tracker-symlink-");
		const link = path.join(cwd, "docs", "issues", STEM);
		mkdirSync(path.dirname(link), { recursive: true });
		symlinkSync(path.join(link, "missing-target"), link, "dir");
		const backend = localBackend(cwd, STEM);
		for (const [operation, call] of writes(backend)) {
			await assert.rejects(
				call,
				(error) =>
					error instanceof TrackerError &&
					error.exitCode === 2 &&
					error.message.includes(
						`${operation}: ${link} is a symlink; the local tracker store refuses to write through one`,
					),
				`dangling ${operation}`,
			);
		}
		assert.deepEqual(readdirSync(path.join(cwd, "docs")), ["issues"]);
		assert.deepEqual(readdirSync(path.join(cwd, "docs", "issues")), [STEM]);
		assert.equal(existsSync(path.join(link, "missing-target")), false);
	}
});

test("local: an issue.md replaced by a dangling symlink refuses publishSpec with exit code 2 and creates nothing at the target", async () => {
	const cwd = tmpDir("torus-tracker-symlink-");
	const backend = localBackend(cwd, STEM);
	await backend.publishSpec({ plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) });
	const dir = path.join(cwd, "docs", "issues", STEM);
	const spec = path.join(dir, "issue.md");
	rmSync(spec);
	const target = path.join(dir, "missing-spec-target");
	symlinkSync(target, spec);
	await assert.rejects(
		backend.publishSpec({
			plan: STEM,
			title: PARSED.title,
			body: `${specBody(PARSED, STEM)}\nA second body the first publish never wrote.\n`,
		}),
		(error) =>
			error instanceof TrackerError &&
			error.exitCode === 2 &&
			error.message.includes(
				`publishSpec: ${spec} is a symlink; the local tracker store refuses to write through one`,
			),
	);
	assert.equal(existsSync(target), false, "nothing was created at the symlink's target");
});

test("local: a pre-planted ticket name that is a symlink is never followed by publishTaskIssue", async () => {
	const cwd = tmpDir("torus-tracker-symlink-");
	const backend = localBackend(cwd, STEM);
	await backend.publishSpec({ plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) });
	const first = await backend.publishTaskIssue(
		{ plan: STEM, task: "1", wave: 1, title: "One", body: `Spec: ${STEM}\n` },
		[],
	);
	const dir = path.join(cwd, "docs", "issues", STEM);
	// The same title again reuses its slug under a `-2` suffix, so the link
	// is planted under the name the next publish would naturally take; the
	// numbering and slug dedup it forces make publishTaskIssue choose a fresh
	// name, and the exclusive write can only ever fail loud, never follow.
	const target = path.join(dir, "missing-ticket-target");
	symlinkSync(target, path.join(dir, `${String(first + 1).padStart(2, "0")}-one-2.md`));
	const second = await backend.publishTaskIssue(
		{ plan: STEM, task: "2", wave: 1, title: "One", body: `Spec: ${STEM}\n` },
		[],
	);
	assert.equal(second, first + 2, "the planted name forced a fresh number instead of a follow");
	assert.deepEqual(readdirSync(dir).sort(), [
		"01-one.md",
		"02-one-2.md",
		"03-one-3.md",
		"issue.md",
	]);
	assert.equal(existsSync(target), false, "nothing was created at the symlink's target");
});

test("local: a null-stem listing skips a symlinked plan directory, reading the store's own directories only", async () => {
	const cwd = tmpDir("torus-tracker-symlink-");
	await publishFixture(localBackend(cwd, STEM));
	const elsewhere = tmpDir("torus-tracker-symlink-target-");
	await publishFixture(localBackend(elsewhere, "other-plan"), "other-plan");
	symlinkSync(
		path.join(elsewhere, "docs", "issues", "other-plan"),
		path.join(cwd, "docs", "issues", "other-plan"),
		"dir",
	);
	const every = await createLocalBackend({
		cwd,
		stem: null,
		labels: DEFAULT_LABELS,
	}).listTaskIssues();
	assert.deepEqual(
		every.map((t) => t.plan),
		Array(5).fill(STEM),
	);
	assert.deepEqual(
		(await localBackend(cwd, "other-plan").listTaskIssues()).map((t) => t.plan),
		Array(5).fill("other-plan"),
	);
});

test("local: listTaskIssues reports parent 0, the spec ref, on every ticket, and the backend offers no reparent", async () => {
	const backend = localBackend(tmpDir("torus-tracker-local-"), STEM);
	await publishFixture(backend);
	assert.deepEqual(
		(await backend.listTaskIssues()).map((t) => t.parent),
		[0, 0, 0, 0, 0],
	);
	assert.equal(backend.reparent, undefined);
});

test("local: a plan-shaped stem is accepted and its publish lands under docs/issues/<stem>/", async () => {
	for (const stem of ["tracker-plan", "2026-12-03-tracker-foundation"]) {
		const cwd = tmpDir("torus-tracker-stem-");
		const backend = localBackend(cwd, stem);
		await publishFixture(backend, stem);
		const issues = path.join(cwd, "docs", "issues");
		assert.deepEqual(readdirSync(issues), [stem]);
		assert.deepEqual(readdirSync(path.join(issues, stem)).sort(), [
			"01-write-the-shared-fixture.md",
			"02-parse-the-plan-once.md",
			"03-render-the-tracker.md",
			"04-sync-checkbox-state.md",
			"05-surface-gap-reasons.md",
			"issue.md",
		]);
		assert.ok(
			readFileSync(path.join(issues, stem, "issue.md"), "utf8").startsWith(`Spec: ${stem}\n`),
		);
		assert.deepEqual(
			(await backend.listTaskIssues()).map((t) => t.plan),
			Array(5).fill(stem),
		);
	}
});

test("local: a ticket published from a task with Gap and Blocked by details lists as neither a gap nor blocked", async () => {
	const backend = localBackend(tmpDir("torus-tracker-local-"), STEM);
	const ref = await backend.publishTaskIssue(
		{
			plan: STEM,
			task: FORGED_TASK.id,
			wave: FORGED_TASK.wave,
			title: FORGED_TASK.title,
			body: taskIssueBody(FORGED_TASK, STEM),
		},
		[],
	);
	const tickets = await backend.listTaskIssues();
	assert.deepEqual(
		tickets.map((t) => t.ref),
		[ref],
	);
	assert.equal(tickets[0].gap, false);
	assert.deepEqual(tickets[0].blockers, []);
});

test("local: ticket files rewritten with CRLF list as the same tickets", async () => {
	const cwd = tmpDir("torus-tracker-crlf-");
	const backend = localBackend(cwd, STEM);
	const ref = await backend.publishTaskIssue(
		{ plan: STEM, task: "1", wave: 1, title: "First", body: taskIssueBody(FIXTURE_TASKS[0], STEM) },
		[2],
	);
	assert.equal(ref, 1);
	const before = await backend.listTaskIssues();
	assert.deepEqual(before[0].blockers, [2]);
	const file = ticketFile(cwd, STEM, 1);
	writeFileSync(file, readFileSync(file, "utf8").replace(/\n/g, "\r\n"));
	const after = await backend.listTaskIssues();
	assert.deepEqual(after, before);
	assert.equal(after[0].assignee, null);
	assert.equal(after[0].title, FIXTURE_TASKS[0].title);
	assert.equal(after[0].wave, 1);
	assert.equal(after[0].open, true);
	assert.equal(after[0].gap, false);
	const full = tmpDir("torus-tracker-crlf-");
	await publishFixture(localBackend(full, STEM));
	const dir = path.join(full, "docs", "issues", STEM);
	for (const name of readdirSync(dir)) {
		const file = path.join(dir, name);
		writeFileSync(file, readFileSync(file, "utf8").replace(/\n/g, "\r\n"));
	}
	assert.deepEqual(await localBackend(full, STEM).listTaskIssues(), AS_PUBLISHED);
});

test("local: closing a CRLF ticket rewrites it with LF, one ## Comments heading, and the body outside the header block", async () => {
	const cwd = tmpDir("torus-tracker-crlf-");
	const backend = localBackend(cwd, STEM);
	await backend.publishTaskIssue(
		{ plan: STEM, task: "1", wave: 1, title: "First", body: taskIssueBody(FIXTURE_TASKS[0], STEM) },
		[2],
	);
	const file = ticketFile(cwd, STEM, 1);
	const lf = readFileSync(file, "utf8");
	writeFileSync(file, lf.replace(/\n/g, "\r\n"));
	await backend.close(1, "done");
	const text = readFileSync(file, "utf8");
	assert.equal(text.includes("\r"), false);
	assert.equal(text.match(/^## Comments$/gm).length, 1);
	assert.ok(
		text.startsWith(`Spec: ${STEM}\nTask: 1\nWave: 1\nStatus: closed\nAssignee:\n\n`),
		text,
	);
	assert.equal(text, `${lf.replace("Status: open", "Status: closed")}- ${today()} done\n`);
});

test("local: a ticket file with a leading BOM lists as published, and its next rewrite drops the BOM", async () => {
	const cwd = tmpDir("torus-tracker-bom-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const file = ticketFile(cwd, STEM, 1);
	writeFileSync(file, `\uFEFF${readFileSync(file, "utf8")}`);
	const tickets = await backend.listTaskIssues();
	assert.deepEqual(
		tickets.map((t) => t.ref),
		[1, 2, 3, 4, 5],
	);
	assert.deepEqual(tickets[0], AS_PUBLISHED[0]);
	await backend.claim(1, "Ada");
	assert.ok(
		readFileSync(file, "utf8").startsWith(
			`Spec: ${STEM}\nTask: 1\nWave: 1\nStatus: open\nAssignee: Ada\n`,
		),
	);
});

test("local: store files published under the retired `Plan:` header still read and are reused by a rerun", async () => {
	const cwd = tmpDir("torus-tracker-legacy-header-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const dir = path.join(cwd, "docs", "issues", STEM);
	// Rewrite every `Spec:` header the publish wrote back to the retired `Plan:`.
	for (const name of readdirSync(dir)) {
		const file = path.join(dir, name);
		writeFileSync(file, readFileSync(file, "utf8").replaceAll(`Spec: ${STEM}`, `Plan: ${STEM}`));
	}
	const tickets = await backend.listTaskIssues();
	assert.equal(tickets.length, FIXTURE_TASKS.length);
	assert.ok(
		tickets.every((ticket) => ticket.plan === STEM),
		"the legacy header still names the stem",
	);
	// publishSpec reuses the spec file found by its legacy header instead of refusing it.
	assert.equal(
		await backend.publishSpec({ plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) }),
		0,
	);
	// The read task issue carries the facts the legacy header names.
	assert.deepEqual(
		tickets.find((ticket) => ticket.task === "1"),
		{
			ref: 1,
			plan: STEM,
			task: "1",
			wave: 1,
			title: "Write the shared fixture",
			open: true,
			gap: false,
			blockers: [],
			assignee: null,
			parent: 0,
		},
	);
});

test("local: a CRLF issue.md with the same Plan line is reused by publishSpec and left as written", async () => {
	const cwd = tmpDir("torus-tracker-crlf-");
	const backend = localBackend(cwd, STEM);
	const spec = { plan: STEM, title: PARSED.title, body: specBody(PARSED, STEM) };
	await backend.publishSpec(spec);
	const file = path.join(cwd, "docs", "issues", STEM, "issue.md");
	writeFileSync(file, readFileSync(file, "utf8").replace(/\n/g, "\r\n"));
	const crlf = readFileSync(file, "utf8");
	assert.equal(await backend.publishSpec(spec), 0);
	assert.equal(readFileSync(file, "utf8"), crlf);
});

test("local: header and Delivers values are read trimmed: `Status: closed ` is closed and `Assignee:  Ada` is Ada", async () => {
	const cwd = tmpDir("torus-tracker-trim-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const file = ticketFile(cwd, STEM, 1);
	const text = readFileSync(file, "utf8");
	assert.ok(text.includes("\nStatus: open\nAssignee:\n\n"));
	writeFileSync(
		file,
		text
			.replace("\nStatus: open\nAssignee:\n", "\nStatus: closed \nAssignee:  Ada\n")
			.replace(
				"\nDelivers: Write the shared fixture\n",
				"\nDelivers:  Write the shared fixture \n",
			),
	);
	const [first] = await backend.listTaskIssues();
	assert.equal(first.open, false);
	assert.equal(first.assignee, "Ada");
	assert.equal(first.title, "Write the shared fixture");
	// The next write renders the assignee it sets in its canonical spelling and leaves the rest as edited.
	await backend.claim(1, "Grace");
	const rewritten = readFileSync(file, "utf8");
	assert.ok(rewritten.includes("\nStatus: closed \nAssignee: Grace\n\n"), rewritten);
	assert.ok(rewritten.includes("\nDelivers:  Write the shared fixture \n"), rewritten);
});

test("local: a hand-edited Blocked by line with bare refs and a note reads its refs, and the next addEdge rewrites it canonically", async () => {
	const cwd = tmpDir("torus-tracker-local-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const file = ticketFile(cwd, STEM, 4);
	writeFileSync(
		file,
		readFileSync(file, "utf8").replace(
			"Blocked by: #1, #2, #3",
			"Blocked by: 1, #3 (needs review)",
		),
	);
	assert.deepEqual((await backend.listTaskIssues())[3].blockers, [1, 3]);
	await backend.addEdge(4, 2);
	assert.ok(readFileSync(file, "utf8").includes("\n\nBlocked by: #1, #2, #3\n\n## Comments\n\n"));
	assert.deepEqual((await backend.listTaskIssues())[3].blockers, [1, 2, 3]);
});

test("local: when several file names map to one ref, every write picks the lexicographically smallest", async () => {
	const cwd = tmpDir("torus-tracker-dup-");
	const backend = localBackend(cwd, STEM);
	await publishFixture(backend);
	const dir = path.join(cwd, "docs", "issues", STEM);
	const canonical = path.join(dir, "01-write-the-shared-fixture.md");
	const twin = path.join(dir, "1-x.md");
	writeFileSync(twin, readFileSync(canonical, "utf8"));
	for (let attempt = 0; attempt < 4; attempt += 1) await backend.claim(1, "Ada");
	assert.ok(readFileSync(canonical, "utf8").includes("\nAssignee: Ada\n"));
	assert.equal(readFileSync(twin, "utf8").includes("Assignee: Ada"), false);
	await backend.close(1, "done");
	assert.ok(readFileSync(canonical, "utf8").endsWith(`- ${today()} done\n`));
	assert.equal(readFileSync(twin, "utf8").includes("done"), false);
});

test("local: publishSpec and publishTaskIssue refuse an input naming another plan than the backend's stem, writing nothing", async () => {
	const cwd = tmpDir("torus-tracker-plan-");
	const backend = localBackend(cwd, STEM);
	const spec = { plan: "other", title: PARSED.title, body: specBody(PARSED, "other") };
	const one = { plan: "other", task: "1", wave: 1, title: "One", body: "Spec: other\n" };
	for (const [operation, call] of [
		["publishSpec", () => backend.publishSpec(spec)],
		["publishTaskIssue", () => backend.publishTaskIssue(one, [])],
	]) {
		await assert.rejects(
			call,
			(error) =>
				error instanceof TrackerError &&
				error.exitCode === 1 &&
				error.message.includes(operation) &&
				error.message.includes(JSON.stringify("other")) &&
				error.message.includes(JSON.stringify(STEM)),
			operation,
		);
		assert.equal(existsSync(path.join(cwd, ".torus")), false, operation);
	}
	assert.equal(await backend.publishSpec({ ...spec, plan: STEM, body: specBody(PARSED, STEM) }), 0);
	assert.equal(
		await backend.publishTaskIssue({ ...one, plan: STEM, body: `Spec: ${STEM}\n` }, []),
		1,
	);
	assert.deepEqual(
		(await backend.listTaskIssues()).map((t) => t.plan),
		[STEM],
	);
});

test("local: a Blocked by line reads its refs item by item, so a note after a ref or a number inside a note is never a blocker", async () => {
	const cwd = tmpDir("torus-tracker-blocked-by-");
	const backend = createLocalBackend({ cwd, stem: "p", labels: DEFAULT_LABELS });
	await backend.publishSpec({ plan: "p", title: "T", body: "Spec: p\n" });
	await backend.publishTaskIssue(
		{
			plan: "p",
			task: "1",
			wave: 1,
			title: "One",
			body: "Spec: p\nTask: 1\nWave: 1\nDelivers: One\n",
		},
		[],
	);
	const file = path.join(cwd, "docs", "issues", "p", "01-one.md");
	const writeBlockedBy = (line) => {
		const text = readFileSync(file, "utf8");
		writeFileSync(
			file,
			text.includes("\nBlocked by:")
				? text.replace(/^Blocked by:.*$/m, line)
				: text.replace("\n\n## Comments", `\n\n${line}\n\n## Comments`),
		);
	};
	writeBlockedBy("Blocked by: #1 (waiting on 3 reviews)");
	assert.deepEqual((await backend.listTaskIssues())[0].blockers, [1]);
	writeBlockedBy("Blocked by: 1, #3 (needs review)");
	assert.deepEqual((await backend.listTaskIssues())[0].blockers, [1, 3]);
	writeBlockedBy("Blocked by: (waiting on 3 reviews), 2");
	assert.deepEqual((await backend.listTaskIssues())[0].blockers, [2]);
});
