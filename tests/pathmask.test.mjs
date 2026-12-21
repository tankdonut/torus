import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const HOME_SANDBOX = mkdtempSync(path.join(tmpdir(), "torus-mask-home-"));
const WT_ROOT = path.join(HOME_SANDBOX, "worktrees");
const repo = mkdtempSync(path.join(tmpdir(), "torus-mask-repo-"));

process.env["TORUS_HOME"] = HOME_SANDBOX;
process.env["TORUS_WORKTREES_ROOT"] = WT_ROOT;

const sh = (cwd, args) =>
	spawnSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
		encoding: "utf8",
	});

before(() => {
	writeFileSync(path.join(repo, "a.txt"), "x\n");
	assert.equal(sh(repo, ["init", "-q"]).status, 0);
	assert.equal(sh(repo, ["add", "."]).status, 0);
	assert.equal(sh(repo, ["commit", "-qm", "init"]).status, 0);
});

after(() => {
	rmSync(repo, { recursive: true, force: true });
	rmSync(HOME_SANDBOX, { recursive: true, force: true });
	delete process.env["TORUS_HOME"];
	delete process.env["TORUS_WORKTREES_ROOT"];
	delete process.env["TORUS_STATE_DIR"];
});

const { displayPath, maskPath, maskText, projectKey, projectStateDir } = await import(
	"../extensions/fsutil.ts"
);

// projectKeyFor() keys a linked worktree on its MAIN checkout, so the
// fixture is a real git worktree under the root built from repo's key.
const worktreeRoot = path.join(WT_ROOT, projectKey(repo));
const worktree = path.join(worktreeRoot, "feat", "mask");

before(() => {
	assert.equal(sh(repo, ["worktree", "add", "-q", "-b", "feat/mask", worktree]).status, 0);
	assert.ok(existsSync(path.join(worktree, "a.txt")));
});

const stateDir = projectStateDir();

test("maskPath collapses the state dir to $TORUS_STATE_DIR", () => {
	assert.equal(
		maskPath(path.join(stateDir, "work", "plan.md"), repo),
		`$TORUS_STATE_DIR${path.sep}work${path.sep}plan.md`,
	);
});

test("maskPath collapses the project worktree root to $TORUS_WORKTREE/<branch>", () => {
	assert.equal(
		maskPath(path.join(worktree, "src", "index.ts"), worktree),
		`$TORUS_WORKTREE${path.sep}feat${path.sep}mask${path.sep}src${path.sep}index.ts`,
	);
});

test("maskPath renders another project's worktree paths in the $TORUS_HOME form", () => {
	const other = path.join(WT_ROOT, "--some-other-repo--", "feat", "x", "src", "a.ts");
	assert.equal(
		maskPath(other, worktree),
		`$TORUS_HOME${path.sep}worktrees${path.sep}--some-other-repo--${path.sep}feat${path.sep}x${path.sep}src${path.sep}a.ts`,
	);
});

test("maskPath falls back to displayPath rules ($TORUS_HOME) for non-state torus paths", () => {
	assert.equal(
		maskPath(path.join(HOME_SANDBOX, "memory", "x.md"), repo),
		displayPath(path.join(HOME_SANDBOX, "memory", "x.md")),
	);
});

test("maskPath shortens other OS-home paths to ~/…", () => {
	const file = path.join(homedir(), "Development", "some-repo", "src", "a.ts");
	assert.equal(maskPath(file, repo), `~${path.sep}${path.relative(homedir(), file)}`);
});

test("maskPath passes unrelated and relative paths through unchanged", () => {
	assert.equal(maskPath("/etc/hosts", repo), "/etc/hosts");
	assert.equal(maskPath("src/a.ts", repo), "src/a.ts");
	assert.equal(maskPath("", repo), "");
});

test("maskText masks roots inside command strings", () => {
	const script = path.join(worktree, "scripts", "build.ts");
	const cmd = `cd "${stateDir}" && node ${script} --cache ${path.join(stateDir, "cache")}`;
	const masked = maskText(cmd, worktree);
	assert.ok(masked.includes(`cd "$TORUS_STATE_DIR"`), masked);
	assert.ok(
		masked.includes(
			`node $TORUS_WORKTREE${path.sep}feat${path.sep}mask${path.sep}scripts${path.sep}build.ts`,
		),
		masked,
	);
	assert.ok(masked.includes(`--cache $TORUS_STATE_DIR${path.sep}cache`), masked);
	assert.ok(!masked.includes(stateDir) && !masked.includes(worktree), masked);
});

test("maskText replaces bare roots and OS home, but keeps path-name boundaries", () => {
	assert.equal(maskText(`ls ${stateDir}`, worktree), "ls $TORUS_STATE_DIR");
	assert.equal(maskText(`cd ${homedir()}/Development/x`, worktree), "cd ~/Development/x");
	// A name that only shares the state root as a string prefix must not gain
	// the state alias (the boundary lookahead blocks the mid-name match).
	const twin = maskText(`ls ${stateDir}-twin${path.sep}x`, worktree);
	assert.ok(!twin.includes("$TORUS_STATE_DIR-"), twin);
	assert.equal(maskText("npm test", worktree), "npm test");
	assert.equal(maskText("", worktree), "");
});

test("displayPath keeps the copy-pasteable $TORUS_* env forms", () => {
	assert.equal(
		displayPath(path.join(stateDir, "logs", "x.log")),
		`$TORUS_STATE_DIR${path.sep}logs${path.sep}x.log`,
	);
	assert.equal(
		displayPath(path.join(worktree, "src", "index.ts")),
		`$TORUS_HOME${path.sep}worktrees${path.sep}${projectKey(repo)}${path.sep}feat${path.sep}mask${path.sep}src${path.sep}index.ts`,
	);
});
