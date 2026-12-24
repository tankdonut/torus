import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(path.join(tmpdir(), "torus-fsutil-project-"));
process.env["TORUS_HOME"] = home;
delete process.env["TORUS_ENGINE_CHILD"];
delete process.env["TORUS_STATE_DIR"];
delete process.env["TORUS_SCRATCH_DIR"];

const fsutil = await import("../extensions/fsutil.ts");

after(() => {
	rmSync(home, { recursive: true, force: true });
});

const DAY_MS = 24 * 60 * 60 * 1000;

function aged(file, days) {
	writeFileSync(file, "{}", "utf8");
	const stamp = new Date(Date.now() - days * DAY_MS);
	utimesSync(file, stamp, stamp);
}

// Dir mtimes count toward a tree's newest mtime, so aged trees need their
// directories stamped too (aged() writes a file, which only works on files).
function agedDir(dir, days) {
	const stamp = new Date(Date.now() - days * DAY_MS);
	utimesSync(dir, stamp, stamp);
}

test("projectKey mirrors pi's session directory scheme", () => {
	assert.equal(fsutil.projectKey("/var/home/x/y.tld/repo"), "--var-home-x-y.tld-repo--");
	assert.equal(fsutil.projectKey("/"), "----");
});

test("projectStateDir honors TORUS_HOME and defaults to process cwd", () => {
	assert.equal(fsutil.projectStateDir("/a/b"), path.join(home, "state", "--a-b--"));
	assert.equal(fsutil.projectStateDir(), fsutil.projectStateDir(process.cwd()));
});

// GIT_* leaks from git hooks (husky sets GIT_INDEX_FILE for pre-commit) and
// redirects index operations in the throwaway repos; scrub for identical
// behavior in and out of hooks (same contract as gitEnv in extensions/worktrees).
function cleanGitEnv() {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_")) delete env[key];
	}
	return env;
}

function git(cwd, ...args) {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: cleanGitEnv() });
	assert.equal(result.status, 0, `git ${args.join(" ")} in ${cwd}: ${result.stderr}`);
}

function tempRepo(prefix) {
	const root = mkdtempSync(path.join(tmpdir(), prefix));
	const main = path.join(root, "main");
	git(root, "init", "-q", main);
	git(
		main,
		"-c",
		"user.email=t@torus.test",
		"-c",
		"user.name=torus",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		"x",
	);
	return { root, main };
}

test("projectStateDir keys a linked worktree on the main checkout", () => {
	const { root, main } = tempRepo("torus-wt-key-");
	try {
		const wt = path.join(root, "wt");
		git(main, "worktree", "add", wt, "-b", "topic");
		const plain = path.join(root, "plain");
		mkdirSync(plain);

		const mainDir = fsutil.projectStateDir(main);
		assert.equal(fsutil.projectStateDir(wt), mainDir);
		assert.equal(mainDir, path.join(home, "state", fsutil.projectKey(main)));

		const plainDir = fsutil.projectStateDir(plain);
		assert.notEqual(plainDir, mainDir);
		assert.equal(
			plainDir,
			path.join(home, "state", `--${plain.replace(/^\/+/, "").replaceAll("/", "-")}--`),
		);
		assert.equal(fsutil.projectStateDir(plain), plainDir);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("projectStateDir keeps the raw key for cwds in the main checkout", () => {
	const { root, main } = tempRepo("torus-wt-sub-");
	try {
		const sub = path.join(main, "sub");
		mkdirSync(sub);
		assert.equal(fsutil.projectStateDir(sub), path.join(home, "state", fsutil.projectKey(sub)));
		assert.equal(fsutil.projectStateDir(main), path.join(home, "state", fsutil.projectKey(main)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("worktree canonical lookup runs once per cwd (later calls stay canonical)", () => {
	const { root, main } = tempRepo("torus-wt-cache-");
	try {
		const wt = path.join(root, "wt");
		git(main, "worktree", "add", wt, "-b", "topic");
		const first = fsutil.projectStateDir(wt);
		rmSync(path.join(wt, ".git"), { force: true });
		assert.equal(fsutil.projectStateDir(wt), first, "second call must not re-run git");
		assert.equal(first, fsutil.projectStateDir(main));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("module load exports TORUS_SCRATCH_DIR as the state dir's scratch child", () => {
	assert.equal(
		process.env["TORUS_SCRATCH_DIR"],
		path.join(process.env["TORUS_STATE_DIR"], "scratch"),
	);
	assert.equal(fsutil.scratchDir(), process.env["TORUS_SCRATCH_DIR"]);
});

test("scratchDir honors an explicit TORUS_SCRATCH_DIR and treats empty as unset", () => {
	const prev = process.env["TORUS_SCRATCH_DIR"];
	try {
		process.env["TORUS_SCRATCH_DIR"] = "/custom/x";
		assert.equal(fsutil.scratchDir(), "/custom/x");
		assert.equal(fsutil.ensureStateDirEnv(), process.env["TORUS_STATE_DIR"]);
		assert.equal(process.env["TORUS_SCRATCH_DIR"], "/custom/x", "override is kept verbatim");
		assert.equal(fsutil.displayPath("/custom/x/y"), "$TORUS_SCRATCH_DIR/y");

		process.env["TORUS_SCRATCH_DIR"] = "";
		assert.equal(
			fsutil.scratchDir(),
			path.join(process.env["TORUS_STATE_DIR"], "scratch"),
			"empty string falls back to the default",
		);
	} finally {
		if (prev === undefined) delete process.env["TORUS_SCRATCH_DIR"];
		else process.env["TORUS_SCRATCH_DIR"] = prev;
	}
});

test("displayPath renders scratch paths as $TORUS_SCRATCH_DIR before $TORUS_STATE_DIR", () => {
	const scratch = fsutil.scratchDir();
	assert.equal(fsutil.displayPath(scratch), "$TORUS_SCRATCH_DIR");
	assert.equal(
		fsutil.displayPath(path.join(scratch, "librarian", "x")),
		"$TORUS_SCRATCH_DIR/librarian/x",
		"the longer scratch prefix must beat the nested state prefix",
	);
	const state = fsutil.projectStateDir();
	assert.equal(
		fsutil.displayPath(path.join(state, "work", "plan.ledger.jsonl")),
		"$TORUS_STATE_DIR/work/plan.ledger.jsonl",
	);
	assert.equal(fsutil.displayPath(path.join(home, "other")), "$TORUS_HOME/other");
	assert.equal(fsutil.displayPath("/tmp/elsewhere"), "/tmp/elsewhere");
});

test("pruneOrphanSessionFiles: only orphan+old goes; live, unknown, and fresh stay", () => {
	const dir = mkdtempSync(path.join(home, "orphan-"));
	aged(path.join(dir, "gone-old.json"), 40);
	aged(path.join(dir, "live-old.json"), 40);
	aged(path.join(dir, "unknown-old.json"), 40);
	writeFileSync(path.join(dir, "gone-fresh.json"), "{}", "utf8");
	writeFileSync(path.join(dir, "not-session.txt"), "", "utf8");

	const exists = (id) => (id === "live-old" ? true : id === "unknown-old" ? null : false);

	assert.equal(fsutil.pruneOrphanSessionFiles(dir, exists, 30 * DAY_MS), 1);
	assert.ok(!existsSync(path.join(dir, "gone-old.json")));
	for (const kept of ["live-old.json", "unknown-old.json", "gone-fresh.json", "not-session.txt"]) {
		assert.ok(existsSync(path.join(dir, kept)), `${kept} must survive`);
	}
});

test("pruneScratch: whole-tree age decides; a fresh deep file keeps an otherwise-old entry", async () => {
	const root = mkdtempSync(path.join(home, "scratch-age-"));
	const old = path.join(root, "old");
	mkdirSync(path.join(old, "sub"), { recursive: true });
	aged(path.join(old, "stale.txt"), 40);
	aged(path.join(old, "sub", "deep.txt"), 40);
	agedDir(path.join(old, "sub"), 40);
	agedDir(old, 40);

	const mixed = path.join(root, "mixed");
	mkdirSync(path.join(mixed, "sub"), { recursive: true });
	aged(path.join(mixed, "old.txt"), 40);
	aged(path.join(mixed, "sub", "older.txt"), 60);
	writeFileSync(path.join(mixed, "sub", "new.txt"), "", "utf8");

	const fresh = path.join(root, "fresh");
	mkdirSync(fresh);
	writeFileSync(path.join(fresh, "new.txt"), "", "utf8");

	const result = await fsutil.pruneScratch(root, 30, Date.now());
	assert.deepEqual(result.removed, ["old"]);
	assert.equal(result.swept, true);
	assert.ok(!existsSync(old), "fully aged tree is removed");
	assert.ok(existsSync(path.join(mixed, "sub", "new.txt")), "one fresh deep file keeps the entry");
	assert.ok(existsSync(fresh));
});

test("pruneScratch: retentionDays <= 0 disables removal", async () => {
	const root = mkdtempSync(path.join(home, "scratch-off-"));
	const ancient = path.join(root, "ancient");
	mkdirSync(ancient);
	aged(path.join(ancient, "dust.txt"), 3650);
	agedDir(ancient, 3650);
	for (const days of [0, -1]) {
		assert.deepEqual(await fsutil.pruneScratch(root, days, Date.now()), {
			removed: [],
			swept: false,
		});
	}
	assert.ok(existsSync(ancient));
});

test("pruneScratch: missing root is an empty no-op", async () => {
	assert.deepEqual(await fsutil.pruneScratch(path.join(home, "no-such-scratch"), 30), {
		removed: [],
		swept: false,
	});
});

test("pruneScratch: per-entry removal failure is swallowed and the entry stays", {
	skip: (process.getuid?.() ?? 0) === 0 && "chmod 0o500 cannot block root",
}, async () => {
	const root = mkdtempSync(path.join(home, "scratch-rmfail-"));
	const stuck = path.join(root, "stuck");
	mkdirSync(stuck);
	aged(path.join(stuck, "x.txt"), 40);
	agedDir(stuck, 40);
	chmodSync(root, 0o500);
	try {
		assert.deepEqual(await fsutil.pruneScratch(root, 30, Date.now()), { removed: [], swept: true });
		assert.ok(existsSync(stuck));
	} finally {
		chmodSync(root, 0o700);
	}
});

test("pruneScratch: a root is swept at most once per interval, and the stamp is never an entry", async () => {
	const root = mkdtempSync(path.join(home, "scratch-interval-"));
	const plantAged = (name) => {
		const dir = path.join(root, name);
		mkdirSync(dir);
		aged(path.join(dir, "dust.txt"), 40);
		agedDir(dir, 40);
	};
	const stamp = path.join(root, ".prune-stamp.json");
	const t0 = Date.now();
	plantAged("old-1");
	assert.deepEqual(await fsutil.pruneScratch(root, 30, t0), { removed: ["old-1"], swept: true });
	assert.ok(existsSync(stamp), "a completed sweep stamps the root");

	plantAged("old-2");
	assert.deepEqual(await fsutil.pruneScratch(root, 30, t0 + 60_000), {
		removed: [],
		swept: false,
	});
	assert.ok(existsSync(path.join(root, "old-2")), "inside the window nothing is touched");

	assert.deepEqual(await fsutil.pruneScratch(root, 30, t0 + fsutil.SCRATCH_SWEEP_INTERVAL_MS + 1), {
		removed: ["old-2"],
		swept: true,
	});
	assert.ok(existsSync(stamp), "the stamp survives sweeps");
});

test("readFileCached: hit on unchanged stat, invalidated by rewrite, LRU-bounded, null on missing", () => {
	const dir = mkdtempSync(path.join(home, "read-cache-"));
	const file = path.join(dir, "a.txt");
	writeFileSync(file, "one\ntwo\n", "utf8");

	assert.equal(
		fsutil.readFileCached(path.join(dir, "missing.txt")),
		null,
		"missing file: null, nothing cached",
	);
	const before = fsutil._readCacheStats();
	assert.equal(fsutil.readFileCached(file), "one\ntwo\n");
	assert.equal(fsutil.readFileCached(file), "one\ntwo\n");
	const after = fsutil._readCacheStats();
	assert.equal(after.misses, before.misses + 1, "one read for two calls");
	assert.equal(after.hits, before.hits + 1, "second call is a hit");

	writeFileSync(file, "one\ntwo\nthree\n", "utf8");
	assert.equal(
		fsutil.readFileCached(file),
		"one\ntwo\nthree\n",
		"changed stat invalidates the entry",
	);

	for (let i = 0; i < 40; i++) {
		const bulk = path.join(dir, `bulk-${i}.txt`);
		writeFileSync(bulk, `bulk ${i}\n`, "utf8");
		fsutil.readFileCached(bulk);
	}
	assert.ok(fsutil._readCacheStats().size <= 32, "cache holds at most 32 entries");
	const missesAfterBulk = fsutil._readCacheStats().misses;
	assert.equal(fsutil.readFileCached(file), "one\ntwo\nthree\n");
	assert.equal(
		fsutil._readCacheStats().misses,
		missesAfterBulk + 1,
		"LRU-evicted entry is re-read, not resurrected",
	);
});

// fsutil.ts binds child_process.spawnSync by name: patch the builtin and sync
// so the module under test sees the counter.
function gitSpawnsDuring(run) {
	const real = childProcess.spawnSync;
	let count = 0;
	childProcess.spawnSync = function (command, ...rest) {
		if (command === "git") count += 1;
		return real.call(this, command, ...rest);
	};
	syncBuiltinESMExports();
	try {
		run();
	} finally {
		childProcess.spawnSync = real;
		syncBuiltinESMExports();
	}
	return count;
}

test("main checkout: the canonical lookup answers from .git without spawning git", () => {
	const { root, main } = tempRepo("torus-main-nospawn-");
	try {
		const spawns = gitSpawnsDuring(() => fsutil.projectKeyFor(main));
		assert.equal(spawns, 0, "a .git directory at cwd is a main checkout: no git process needed");
		assert.equal(fsutil.projectKeyFor(main), fsutil.projectKey(main));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("worktree canonical lookup is shared across module instances", async () => {
	const { root, main } = tempRepo("torus-wt-shared-");
	// A second evaluation of the same source, the way jiti's per-extension
	// instances re-evaluate shared modules inside the engine.
	const hooks = registerHooks({
		load(url, context, nextLoad) {
			if (!url.endsWith(".ts?instance=2")) return nextLoad(url, context);
			return {
				format: "module-typescript",
				source: readFileSync(fileURLToPath(url), "utf8"),
				shortCircuit: true,
			};
		},
	});
	try {
		const wt = path.join(root, "wt");
		git(main, "worktree", "add", wt, "-b", "topic");
		const fsutil2 = await import("../extensions/fsutil.ts?instance=2");
		assert.notEqual(fsutil2, fsutil);
		assert.equal(
			gitSpawnsDuring(() => fsutil.projectKeyFor(wt)),
			1,
			"first instance resolves once",
		);
		assert.equal(
			gitSpawnsDuring(() => fsutil2.projectKeyFor(wt)),
			0,
			"second instance reuses the process-wide cache",
		);
		assert.equal(fsutil2.projectKeyFor(wt), fsutil.projectKey(main));
	} finally {
		hooks.deregister();
		rmSync(root, { recursive: true, force: true });
	}
});

test("isInside: realpath failures are false, dotted names and siblings judged precisely", () => {
	const root = mkdtempSync(path.join(tmpdir(), "torus-isinside-"));
	try {
		const dotted = path.join(root, "..foo");
		mkdirSync(dotted);
		assert.equal(
			fsutil.isInside(root, path.join(dotted, "child")),
			true,
			"a target beneath a directory literally named ..foo is inside the root",
		);
		assert.equal(
			fsutil.isInside(root, dotted),
			true,
			"the ..foo directory itself is inside the root",
		);
		const sibling = mkdtempSync(path.join(tmpdir(), "torus-isinside-out-"));
		assert.equal(fsutil.isInside(root, path.join(sibling, "x")), false, "a sibling is outside");
		const dangling = path.join(root, "dangling-link");
		symlinkSync(path.join(root, "missing-target"), dangling);
		assert.equal(
			fsutil.isInside(dangling, path.join(dangling, "child")),
			false,
			"a dangling symlink root fails closed",
		);
		const loop = path.join(root, "loop-link");
		symlinkSync(loop, loop);
		assert.equal(
			fsutil.isInside(loop, path.join(loop, "child")),
			false,
			"a self-referential symlink root fails closed",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("splitList: whitespace-only entries are dropped, not kept as empty strings", () => {
	assert.deepEqual(fsutil.splitList("a, ,b"), ["a", "b"]);
	assert.deepEqual(fsutil.splitList(" a , , b ,"), ["a", "b"]);
	assert.deepEqual(fsutil.splitList("   "), []);
	assert.deepEqual(fsutil.splitList(",,"), []);
	assert.deepEqual(fsutil.splitList("a"), ["a"]);
	assert.deepEqual(fsutil.splitList(undefined), []);
});
