import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const {
	default: worktreesExtension,
	validateBranch,
	performCreate,
	performMerge,
	performRemove,
	runGit,
	worktreeRoot,
	worktreePath,
} = await import("../extensions/worktrees/index.ts");
const { gitEnv } = await import("../extensions/git-env.ts");

const WT_ROOT = mkdtempSync(path.join(tmpdir(), "torus-wt-root-"));
const HOME_SANDBOX = mkdtempSync(path.join(tmpdir(), "torus-wt-home-"));
const repo = mkdtempSync(path.join(tmpdir(), "torus-wt-repo-"));
const nonRepoCwd = mkdtempSync(path.join(tmpdir(), "torus-wt-nonrepo-"));

process.env["TORUS_WORKTREES_ROOT"] = WT_ROOT;
process.env["TORUS_HOME"] = HOME_SANDBOX;

const { projectKey } = await import("../extensions/fsutil.ts");
const canonicalRoot = path.join(WT_ROOT, projectKey(repo));
const basenameRoot = path.join(WT_ROOT, path.basename(repo));

const sh = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });

function commitAll(cwd, message) {
	sh(cwd, ["add", "."]);
	const res = sh(cwd, ["commit", "-m", message]);
	assert.equal(res.status, 0, `commit failed: ${res.stderr}`);
}

before(() => {
	assert.equal(sh(repo, ["init", "-b", "main"]).status, 0);
	sh(repo, ["config", "user.email", "test@torus"]);
	sh(repo, ["config", "user.name", "torus-test"]);
	writeFileSync(path.join(repo, "base.txt"), "base\n");
	commitAll(repo, "init");
	assert.notEqual(
		sh(nonRepoCwd, ["rev-parse", "--git-common-dir"]).status,
		0,
		`premise: ${nonRepoCwd} must be inside no repository`,
	);
});

after(() => {
	rmSync(repo, { recursive: true, force: true });
	rmSync(nonRepoCwd, { recursive: true, force: true });
	rmSync(WT_ROOT, { recursive: true, force: true });
	rmSync(HOME_SANDBOX, { recursive: true, force: true });
});

test("validateBranch allowlists path-safe branch names only", () => {
	assert.equal(validateBranch("feat/x"), null);
	assert.equal(validateBranch("a-b_c.d/e"), null);
	assert.equal(validateBranch(""), "branch is required");
	assert.equal(validateBranch("../escape"), "branch must not contain '..'");
	assert.match(validateBranch("-rf"), /must match/);
	assert.match(validateBranch("rm -rf /"), /must match/);
	assert.match(validateBranch("a;sh"), /must match/);
	assert.match(validateBranch("/abs"), /must match/);
});

test("worktrees live outside the repo under TORUS_WORKTREES_ROOT/--<project-key>--/<branch>", async () => {
	const res = await performCreate(repo, "feat/location");
	assert.equal(res.ok, true, JSON.stringify(res));
	const wt = worktreePath(repo, "feat/location");
	assert.ok(wt.startsWith(WT_ROOT), `worktree outside override root: ${wt}`);
	assert.equal(
		wt,
		path.join(canonicalRoot, "feat/location"),
		"rooted under the canonical project key",
	);
	assert.ok(existsSync(path.join(wt, ".git")));
	await performRemove(repo, "feat/location");
});

test("performCreate reports a failed setup command instead of implying success", async () => {
	const res = await performCreate(repo, "feat/setup-fail", {
		setupCommand: "echo boom >&2; exit 3",
	});
	assert.equal(res.ok, true, JSON.stringify(res));
	assert.match(res.message, /DEPENDENCY SETUP FAILED/);
	assert.match(res.message, /setup command failed \(boom\)/);
	assert.ok(!/worktree ready/.test(res.message));
	await performRemove(repo, "feat/setup-fail", { force: true });
});

test("performCreate reports a successful setup command as ready", async () => {
	const res = await performCreate(repo, "feat/setup-ok", { setupCommand: "true" });
	assert.equal(res.ok, true, JSON.stringify(res));
	assert.match(res.message, /worktree ready/);
	assert.match(res.message, /setup: setup command/);
	await performRemove(repo, "feat/setup-ok", { force: true });
});

test("worktreeRoot keys by the canonical project identity, not the bare basename", () => {
	assert.equal(worktreeRoot(repo), canonicalRoot);
	assert.notEqual(worktreeRoot(repo), basenameRoot);
	// same basename under a different parent must not collide
	const twinRepo = path.join(tmpdir(), "elsewhere", path.basename(repo));
	assert.notEqual(worktreeRoot(twinRepo), canonicalRoot);
});

test("full create→merge cycle lands via the canonical project-key path", async () => {
	assert.equal((await performCreate(repo, "feat/canonical-cycle")).ok, true);
	const wt = path.join(canonicalRoot, "feat/canonical-cycle");
	assert.ok(existsSync(path.join(wt, ".git")), `worktree at canonical path: ${wt}`);
	writeFileSync(path.join(wt, "canon.txt"), "canon\n");
	commitAll(wt, "add canon");

	const merge = await performMerge(repo, "feat/canonical-cycle", {
		subject: "feat: canonical cycle",
	});
	assert.equal(merge.ok, true, JSON.stringify(merge));
	assert.ok(existsSync(path.join(repo, "canon.txt")), "content landed on main");
	assert.ok(!existsSync(wt), "canonical worktree torn down");
});

test("create refuses duplicate worktrees", async () => {
	assert.equal((await performCreate(repo, "feat/dup")).ok, true);
	const second = await performCreate(repo, "feat/dup");
	assert.equal(second.ok, false);
	assert.match(second.error, /already exists/);
	await performRemove(repo, "feat/dup");
});

test("full cycle: create → commit → merge fast-forwards by default, tears down, deletes branch", async () => {
	assert.equal((await performCreate(repo, "feat/ship")).ok, true);
	const wt = worktreePath(repo, "feat/ship");
	writeFileSync(path.join(wt, "g.txt"), "new\n");
	commitAll(wt, "add g");

	const merge = await performMerge(repo, "feat/ship", { subject: "feat: ship g" });
	assert.equal(merge.ok, true, JSON.stringify(merge));
	assert.match(merge.message, /\(ff\)/, "the default lands via fast-forward when possible");

	const log = sh(repo, ["log", "--format=%B", "-2"]).stdout;
	assert.match(log, /add g/, "the original commit message survives verbatim");
	assert.ok(!log.includes("Squash of"), "no squash wrapper on a fast-forward");
	assert.ok(existsSync(path.join(repo, "g.txt")), "content landed on main");
	assert.ok(!existsSync(wt), "worktree removed");
	assert.ok(!sh(repo, ["rev-parse", "--verify", "feat/ship"]).stdout, "branch deleted post-proof");
});

test("a single-commit squash keeps the original message with no wrapper", async () => {
	assert.equal((await performCreate(repo, "feat/single")).ok, true);
	const wt = worktreePath(repo, "feat/single");
	writeFileSync(path.join(wt, "one.txt"), "1\n");
	commitAll(wt, "feat: original subject\n\nOriginal body paragraph.");

	const merge = await performMerge(repo, "feat/single", { strategy: "squash" });
	assert.equal(merge.ok, true, JSON.stringify(merge));
	assert.match(merge.message, /\(squash\)/);

	const log = sh(repo, ["log", "--format=%B", "-1"]).stdout;
	assert.match(log, /feat: original subject/);
	assert.match(log, /Original body paragraph\./);
	assert.ok(!log.includes("Squash of"), "no wrapper text on a single commit");
});

test("a single-commit squash with an explicit subject keeps the subject and the original body", async () => {
	assert.equal((await performCreate(repo, "feat/subjected")).ok, true);
	const wt = worktreePath(repo, "feat/subjected");
	writeFileSync(path.join(wt, "two.txt"), "2\n");
	commitAll(wt, "wip subject\n\nOriginal body paragraph.");

	const merge = await performMerge(repo, "feat/subjected", {
		strategy: "squash",
		subject: "feat: explicit subject",
	});
	assert.equal(merge.ok, true, JSON.stringify(merge));

	const log = sh(repo, ["log", "--format=%B", "-1"]).stdout;
	assert.match(log, /feat: explicit subject/);
	assert.match(log, /Original body paragraph\./);
	assert.ok(!log.includes("Squash of"), "no wrapper text on a single commit");
});

test("a multi-commit squash keeps the series wrapper listing the squashed commits", async () => {
	assert.equal((await performCreate(repo, "feat/multi")).ok, true);
	const wt = worktreePath(repo, "feat/multi");
	writeFileSync(path.join(wt, "m1.txt"), "1\n");
	commitAll(wt, "m1");
	writeFileSync(path.join(wt, "m2.txt"), "2\n");
	commitAll(wt, "m2");

	const merge = await performMerge(repo, "feat/multi", {
		strategy: "squash",
		subject: "feat: multi",
	});
	assert.equal(merge.ok, true, JSON.stringify(merge));

	const log = sh(repo, ["log", "--format=%B", "-1"]).stdout;
	assert.match(log, /feat: multi/);
	assert.match(log, /Squash of feat\/multi \(2 commits\)/);
	assert.match(log, /\bm1\b/);
	assert.match(log, /\bm2\b/);
});

test("a squash after a rebase that drops an already-upstream commit counts the surviving series", async () => {
	assert.equal((await performCreate(repo, "feat/dropped")).ok, true);
	const wt = worktreePath(repo, "feat/dropped");
	writeFileSync(path.join(repo, "drop.txt"), "drop\n");
	commitAll(repo, "upstream drop");
	writeFileSync(path.join(wt, "drop.txt"), "drop\n");
	commitAll(wt, "duplicate drop");
	writeFileSync(path.join(wt, "r1.txt"), "1\n");
	commitAll(wt, "real one");
	writeFileSync(path.join(wt, "r2.txt"), "2\n");
	commitAll(wt, "real two");

	const merge = await performMerge(repo, "feat/dropped", {
		strategy: "squash",
		subject: "feat: dropped",
	});
	assert.equal(merge.ok, true, JSON.stringify(merge));

	const log = sh(repo, ["log", "--format=%B", "-1"]).stdout;
	assert.match(log, /feat: dropped/);
	assert.match(log, /Squash of feat\/dropped \(2 commits\)/, "count from the post-rebase series");
	assert.ok(!log.includes("(3 commits)"), "not the pre-rebase count");
	assert.match(log, /real one/);
	assert.match(log, /real two/);
	assert.ok(!log.includes("duplicate drop"), "the dropped commit is not listed");
});

test("ff merge preserves the commit series verbatim", async () => {
	assert.equal((await performCreate(repo, "feat/series")).ok, true);
	const wt = worktreePath(repo, "feat/series");
	writeFileSync(path.join(wt, "s1.txt"), "1\n");
	commitAll(wt, "s1");
	writeFileSync(path.join(wt, "s2.txt"), "2\n");
	commitAll(wt, "s2");

	const merge = await performMerge(repo, "feat/series", { strategy: "ff" });
	assert.equal(merge.ok, true, JSON.stringify(merge));
	const subjects = sh(repo, ["log", "--format=%s", "-2"]).stdout.split("\n");
	assert.deepEqual(subjects.slice(0, 2), ["s2", "s1"]);
});

test("remove never deletes the branch", async () => {
	assert.equal((await performCreate(repo, "feat/keep")).ok, true);
	const wt = worktreePath(repo, "feat/keep");
	writeFileSync(path.join(wt, "k.txt"), "k\n");
	commitAll(wt, "keep work");

	const res = await performRemove(repo, "feat/keep");
	assert.equal(res.ok, true, JSON.stringify(res));
	assert.ok(!existsSync(wt), "worktree removed");
	assert.ok(sh(repo, ["rev-parse", "--verify", "feat/keep"]).stdout, "branch survives removal");
});

test("merge refuses a dirty main checkout", async () => {
	assert.equal((await performCreate(repo, "feat/dirtymain")).ok, true);
	const wt = worktreePath(repo, "feat/dirtymain");
	writeFileSync(path.join(wt, "d.txt"), "d\n");
	commitAll(wt, "d");
	writeFileSync(path.join(repo, "base.txt"), "base\ndirty\n");

	const merge = await performMerge(repo, "feat/dirtymain", { subject: "x" });
	assert.equal(merge.ok, false);
	assert.match(merge.error, /main checkout has uncommitted changes/);
	assert.ok(existsSync(wt), "worktree kept on refusal");

	sh(repo, ["checkout", "--", "base.txt"]);
	assert.equal((await performRemove(repo, "feat/dirtymain")).ok, true);
});

test("remove refuses a dirty worktree unless forced", async () => {
	assert.equal((await performCreate(repo, "feat/dirtywt")).ok, true);
	const wt = worktreePath(repo, "feat/dirtywt");
	writeFileSync(path.join(wt, "base.txt"), "base\nmutated\n");

	const refuse = await performRemove(repo, "feat/dirtywt");
	assert.equal(refuse.ok, false);
	assert.match(refuse.error, /uncommitted/);
	assert.ok(existsSync(wt), "dirty worktree survives refusal");

	assert.equal((await performRemove(repo, "feat/dirtywt", { force: true })).ok, true);
	assert.ok(!existsSync(wt), "forced removal tears down");
});

test("dirty means tracked changes: staged edits refuse, untracked files pass the clean check", async () => {
	assert.equal((await performCreate(repo, "feat/tracked-only")).ok, true);
	const wt = worktreePath(repo, "feat/tracked-only");
	writeFileSync(path.join(wt, "staged.txt"), "staged\n");
	sh(wt, ["add", "staged.txt"]);
	const stagedRefusal = await performRemove(repo, "feat/tracked-only");
	assert.equal(stagedRefusal.ok, false);
	assert.match(stagedRefusal.error, /uncommitted \(tracked\) changes/);

	sh(wt, ["reset", "--hard", "HEAD"]);
	writeFileSync(path.join(wt, "loose.txt"), "loose\n");
	const untracked = await performRemove(repo, "feat/tracked-only");
	assert.equal(untracked.ok, false);
	assert.match(
		untracked.error,
		/git worktree remove failed \(untracked files\?\)/,
		"untracked files pass the clean check; git itself refuses the removal",
	);
	assert.equal((await performRemove(repo, "feat/tracked-only", { force: true })).ok, true);
});

test("rebase conflict aborts cleanly, keeping branch and worktree", async () => {
	assert.equal((await performCreate(repo, "feat/conflict")).ok, true);
	const wt = worktreePath(repo, "feat/conflict");
	writeFileSync(path.join(wt, "base.txt"), "worktree version\n");
	commitAll(wt, "worktree change");

	writeFileSync(path.join(repo, "base.txt"), "main version\n");
	commitAll(repo, "main change");

	const merge = await performMerge(repo, "feat/conflict", { subject: "x" });
	assert.equal(merge.ok, false);
	assert.match(merge.error, /aborted cleanly/);
	assert.ok(existsSync(wt), "worktree kept after conflict abort");
	assert.ok(sh(repo, ["rev-parse", "--verify", "feat/conflict"]).stdout, "branch kept");
	const status = sh(wt, ["status", "--porcelain"]).stdout;
	assert.equal(status, "", "no mid-flight rebase left behind");

	sh(repo, ["checkout", "--", "."]);
	assert.equal((await performRemove(repo, "feat/conflict", { force: true })).ok, true);
});

test("merge refuses a branch with no commits beyond main", async () => {
	assert.equal((await performCreate(repo, "feat/empty")).ok, true);
	const merge = await performMerge(repo, "feat/empty", { subject: "x" });
	assert.equal(merge.ok, false);
	assert.match(merge.error, /no commits beyond/);
	await performRemove(repo, "feat/empty");
});

test("runGit surfaces failures without throwing", async () => {
	const bad = await runGit(repo, ["rev-parse", "definitely-not-a-ref"]);
	assert.equal(bad.ok, false);
	assert.ok(bad.stderr.length > 0);
});

test("tool handlers maintain the torus:worktree count chip across worktrees", async () => {
	const tools = [];
	// hermetic under delegation children: registration is parent-session-only
	const ambientChild = process.env["TORUS_ENGINE_CHILD"];
	delete process.env["TORUS_ENGINE_CHILD"];
	try {
		worktreesExtension({ registerTool: (t) => tools.push(t) });
	} finally {
		if (ambientChild !== undefined) process.env["TORUS_ENGINE_CHILD"] = ambientChild;
	}
	assert.equal(tools.length, 3);
	const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

	const { torusChips } = await import("../extensions/statusline-chip.ts");
	torusChips().clear();
	const ctx = {
		cwd: repo,
		ui: {
			theme: { fg: (_key, text) => text },
		},
	};

	const first = await byName.worktree_create.execute(
		"t1",
		{ branch: "feat/chip" },
		undefined,
		undefined,
		ctx,
	);
	assert.match(first.content[0].text, /worktree ready/);
	assert.equal(torusChips().get("torus:worktree"), "wt:1", "chip counts one after first create");

	const second = await byName.worktree_create.execute(
		"t2",
		{ branch: "feat/second" },
		undefined,
		undefined,
		ctx,
	);
	assert.match(second.content[0].text, /worktree ready/);
	assert.equal(
		torusChips().get("torus:worktree"),
		"wt:2",
		"chip counts every live worktree, not just the last created",
	);

	const removedOne = await byName.worktree_remove.execute(
		"t3",
		{ branch: "feat/chip" },
		undefined,
		undefined,
		ctx,
	);
	assert.match(removedOne.content[0].text, /removed worktree/);
	assert.equal(torusChips().get("torus:worktree"), "wt:1", "chip decrements after removing one");

	const removedLast = await byName.worktree_remove.execute(
		"t4",
		{ branch: "feat/second" },
		undefined,
		undefined,
		ctx,
	);
	assert.match(removedLast.content[0].text, /removed worktree/);
	assert.equal(torusChips().has("torus:worktree"), false, "chip clears with the last worktree");
});

test("tool refusals carry isError so the TUI paints them red", async () => {
	const tools = [];
	const ambientChild = process.env["TORUS_ENGINE_CHILD"];
	delete process.env["TORUS_ENGINE_CHILD"];
	try {
		worktreesExtension({ registerTool: (t) => tools.push(t) });
	} finally {
		if (ambientChild !== undefined) process.env["TORUS_ENGINE_CHILD"] = ambientChild;
	}
	const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
	const ctx = { cwd: repo, ui: { setStatus: () => {}, theme: { fg: (_k, t) => t } } };

	const created = await byName.worktree_create.execute(
		"t1",
		{ branch: "feat/redflag" },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(created.isError, false, "success must not flag isError");

	writeFileSync(path.join(repo, "base.txt"), "base\ndirty\n");
	try {
		const refused = await byName.worktree_merge.execute(
			"t2",
			{ branch: "feat/redflag", subject: "x" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(refused.isError, true, "refusal must carry isError: true");
		assert.match(refused.content[0].text, /error: /);
	} finally {
		sh(repo, ["checkout", "--", "base.txt"]);
		await performRemove(repo, "feat/redflag", { force: true });
	}
});

function registeredTools() {
	const tools = [];
	// hermetic under delegation children: registration is parent-session-only
	const ambientChild = process.env["TORUS_ENGINE_CHILD"];
	delete process.env["TORUS_ENGINE_CHILD"];
	try {
		worktreesExtension({ registerTool: (t) => tools.push(t) });
	} finally {
		if (ambientChild !== undefined) process.env["TORUS_ENGINE_CHILD"] = ambientChild;
	}
	return Object.fromEntries(tools.map((t) => [t.name, t]));
}

const callTool = (tool, params, ctx) => tool.execute("t", params, undefined, undefined, ctx);

const plainCtx = (cwd) => ({ cwd, ui: { theme: { fg: (_key, text) => text } } });

const LIFECYCLE_TOOLS = ["worktree_create", "worktree_merge", "worktree_remove"];

async function cycleThroughTools(byName, ctx, tag, extra = {}) {
	const call = (name, params) => callTool(byName[name], { ...params, ...extra }, ctx);
	const landed = `feat/${tag}`;
	const removed = `feat/${tag}-remove`;
	for (const branch of [landed, removed]) {
		const created = await call("worktree_create", { branch });
		assert.match(
			created.content[0].text,
			/worktree ready/,
			`${branch}: ${created.content[0].text}`,
		);
		assert.ok(
			existsSync(path.join(worktreePath(repo, branch), ".git")),
			`${branch} created under the repository's worktree root`,
		);
	}

	const wt = worktreePath(repo, landed);
	writeFileSync(path.join(wt, `${tag}.txt`), `${tag}\n`);
	commitAll(wt, `add ${tag}`);
	const merged = await call("worktree_merge", { branch: landed, subject: `feat: ${tag}` });
	assert.equal(merged.isError, false, merged.content[0].text);
	assert.ok(existsSync(path.join(repo, `${tag}.txt`)), "content landed on main");
	assert.ok(!existsSync(wt), "worktree torn down by the merge");

	const gone = await call("worktree_remove", { branch: removed });
	assert.match(gone.content[0].text, /removed worktree/, gone.content[0].text);
	assert.ok(!existsSync(worktreePath(repo, removed)), "worktree removed");
}

test("repoPath lets a session outside the repository create, merge and remove its worktrees", async () => {
	await cycleThroughTools(registeredTools(), plainCtx(nonRepoCwd), "by-path", { repoPath: repo });
});

test("without repoPath the tools act on the session's working directory", async () => {
	await cycleThroughTools(registeredTools(), plainCtx(repo), "default");
});

test("the not-inside-a-work-tree refusal names the path it was given", async () => {
	const byName = registeredTools();
	const ctx = plainCtx(nonRepoCwd);
	const given = mkdtempSync(path.join(tmpdir(), "torus-wt-given-"));
	try {
		for (const name of LIFECYCLE_TOOLS) {
			const viaParam = await callTool(
				byName[name],
				{ branch: "feat/nowhere", repoPath: given },
				ctx,
			);
			assert.equal(
				viaParam.content[0].text,
				`error: ${given} is not inside a git work tree`,
				`${name} with repoPath names it, not the cwd`,
			);
			const viaDefault = await callTool(byName[name], { branch: "feat/nowhere" }, ctx);
			assert.equal(
				viaDefault.content[0].text,
				`error: ${nonRepoCwd} is not inside a git work tree`,
				`${name} without repoPath names the cwd`,
			);
		}
	} finally {
		rmSync(given, { recursive: true, force: true });
	}
});

test("a relative repoPath is refused before any git command runs", async () => {
	const byName = registeredTools();
	// A fake git first on PATH records every call (the gh shim convention of tests/auto.test.mjs).
	const binDir = mkdtempSync(path.join(tmpdir(), "torus-wt-gitbin-"));
	const marker = path.join(binDir, "git-calls.txt");
	writeFileSync(path.join(binDir, "git"), `#!/bin/sh\necho "$@" >> '${marker}'\nexit 1\n`);
	chmodSync(path.join(binDir, "git"), 0o755);
	const originalPath = process.env["PATH"];
	process.env["PATH"] = [binDir, originalPath].join(path.delimiter);
	try {
		for (const name of LIFECYCLE_TOOLS) {
			const refused = await callTool(
				byName[name],
				{ branch: "feat/relative", repoPath: "relative/to/the/engine" },
				plainCtx(repo),
			);
			assert.equal(refused.isError, true, `${name} must refuse`);
			assert.equal(
				refused.content[0].text,
				"error: repoPath must be an absolute path",
				`${name} refusal text`,
			);
		}
		assert.equal(existsSync(marker), false, "a relative repoPath ran git");
	} finally {
		process.env["PATH"] = originalPath;
		rmSync(binDir, { recursive: true, force: true });
	}
});

test("runGit scrubs ambient GIT_* env (pre-commit hooks export GIT_INDEX_FILE)", async () => {
	const polluted = gitEnv();
	for (const key of Object.keys(polluted)) {
		assert.ok(!key.startsWith("GIT_"), `GIT_ leaked through gitEnv: ${key}`);
	}
	process.env["GIT_INDEX_FILE"] = "/nonexistent/index";
	try {
		const status = await runGit(repo, ["status", "--porcelain"]);
		assert.equal(status.ok, true, `git failed under polluted env: ${status.stderr}`);
	} finally {
		delete process.env["GIT_INDEX_FILE"];
	}
});

test("worktree tools are parent-session only (TORUS_ENGINE_CHILD skips registration)", () => {
	const tools = [];
	const pi = { registerTool: (t) => tools.push(t) };

	process.env["TORUS_ENGINE_CHILD"] = "1";
	try {
		worktreesExtension(pi);
		assert.equal(tools.length, 0, "child sessions register no worktree tools");
	} finally {
		delete process.env["TORUS_ENGINE_CHILD"];
	}

	worktreesExtension(pi);
	assert.equal(tools.length, 3, "parent sessions register all three tools");
});

test("merge keeps the event loop alive (blocking spawns would freeze the TUI)", async () => {
	assert.equal((await performCreate(repo, "feat/nonblock")).ok, true);
	const wt = worktreePath(repo, "feat/nonblock");
	writeFileSync(path.join(wt, "nb.txt"), "nb\n");
	commitAll(wt, "nonblocking");

	const hook = path.join(repo, ".git", "hooks", "pre-commit");
	writeFileSync(hook, "#!/bin/sh\nsleep 1.5\n");
	chmodSync(hook, 0o755);
	sh(repo, ["config", "core.hooksPath", ".git/hooks"]);

	let ticks = 0;
	const ticker = setInterval(() => {
		ticks += 1;
	}, 25);
	try {
		const merge = await performMerge(repo, "feat/nonblock", {
			strategy: "squash",
			subject: "feat: nonblock",
		});
		assert.equal(merge.ok, true, JSON.stringify(merge));
	} finally {
		clearInterval(ticker);
		sh(repo, ["config", "--unset", "core.hooksPath"]);
		rmSync(hook, { force: true });
	}
	// sleep 1.5s hook runs during the squash commit: with async spawns the
	// interval fires ~60 times; with blocking spawns it fires 0 (loop frozen)
	assert.ok(ticks >= 10, `event loop starved during merge (only ${ticks} ticks in 1.5s+)`);
});

test("a failed squash commit resets the staged merge content, leaving the primary checkout clean", async () => {
	assert.equal((await performCreate(repo, "feat/hook-reject")).ok, true);
	const wt = worktreePath(repo, "feat/hook-reject");
	writeFileSync(path.join(wt, "hr.txt"), "hr\n");
	commitAll(wt, "hook reject marker");

	const hooksDir = mkdtempSync(path.join(tmpdir(), "torus-wt-hooks-"));
	const hook = path.join(hooksDir, "pre-commit");
	writeFileSync(hook, "#!/bin/sh\necho hook rejected >&2\nexit 1\n");
	chmodSync(hook, 0o755);
	sh(repo, ["config", "core.hooksPath", hooksDir]);

	try {
		const merge = await performMerge(repo, "feat/hook-reject", {
			strategy: "squash",
			subject: "feat: hook reject",
		});
		assert.equal(merge.ok, false, JSON.stringify(merge));
		assert.match(merge.error, /hook rejected/, "original commit stderr surfaced");
		assert.match(merge.error, /reset/);
		assert.match(merge.error, /clean/);
		assert.equal(
			sh(repo, ["status", "--porcelain"]).stdout,
			"",
			"staged merge content reset: index and tree clean",
		);
	} finally {
		sh(repo, ["config", "--unset", "core.hooksPath"]);
	}

	const retry = await performMerge(repo, "feat/hook-reject", {
		strategy: "squash",
		subject: "feat: hook reject",
	});
	assert.equal(retry.ok, true, JSON.stringify(retry));
	rmSync(hooksDir, { recursive: true, force: true });
});

test("merge teardownCommand runs inside the worktree before removal", async () => {
	assert.equal((await performCreate(repo, "feat/merge-teardown")).ok, true);
	const wt = worktreePath(repo, "feat/merge-teardown");
	writeFileSync(path.join(wt, "td.txt"), "td\n");
	commitAll(wt, "teardown marker");

	const marker = path.join(tmpdir(), `torus-merge-teardown-${process.pid}`);
	const merge = await performMerge(repo, "feat/merge-teardown", {
		subject: "feat: merge teardown",
		teardownCommand: `pwd > ${marker}`,
	});
	assert.equal(merge.ok, true, JSON.stringify(merge));
	assert.ok(!existsSync(wt), "worktree removed");
	assert.equal(readFileSync(marker, "utf8").trim(), wt, "teardown ran with the worktree as cwd");
	rmSync(marker, { force: true });
});

test("a failing merge teardownCommand never blocks the merge", async () => {
	assert.equal((await performCreate(repo, "feat/merge-teardown-fail")).ok, true);
	const wt = worktreePath(repo, "feat/merge-teardown-fail");
	writeFileSync(path.join(wt, "tdf.txt"), "tdf\n");
	commitAll(wt, "teardown failure marker");

	const merge = await performMerge(repo, "feat/merge-teardown-fail", {
		subject: "feat: teardown best-effort",
		teardownCommand: "exit 7",
	});
	assert.equal(merge.ok, true, JSON.stringify(merge));
	assert.ok(!existsSync(wt), "worktree removed despite teardown failure");
});
