/**
 * torus — shared filesystem, formatting, and timing helpers.
 *
 * Every JSON read here is best-effort (missing or corrupt file → fallback);
 * every JSON write is atomic (tmp file + rename) with the parent directory
 * created on demand.
 */

import { spawnSync } from "node:child_process";
import type { Stats } from "node:fs";
import {
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { readdir as readdirAsync, rm as rmAsync, stat as statAsync } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isEngineChild } from "./platform.ts";

/**
 * Root of torus user state. `TORUS_HOME` overrides the default `~/.torus` —
 * the test suite points it at a temp sandbox so planted beacons, logs, and
 * memory fixtures never touch real user state.
 */
export function torusHome(): string {
	return process.env["TORUS_HOME"] ?? path.join(homedir(), ".torus");
}

/**
 * Canonical project identity for filesystem layout, mirroring pi's session
 * directory scheme (docs/session-format.md): absolute cwd with "/"→"-",
 * wrapped in "--". Memory's frontmatter `project:` values intentionally stay
 * on their own slug (stable stored data), so this key is the only
 * directory-level project identity.
 */
export function projectKey(cwd: string): string {
	return `--${cwd.replace(/^\/+/, "").replaceAll("/", "-")}--`;
}

/**
 * Canonical project key for any checkout: a linked-worktree cwd keys on its
 * MAIN checkout root, so paths derived from this key are identical from the
 * main checkout and from every worktree of the same repo. Tests and callers
 * computing expected state paths MUST use this (or projectStateDir), never a
 * key re-derived from raw cwd — the raw key diverges inside worktrees and
 * has repeatedly produced phantom look-alike state dirs.
 */
export function projectKeyFor(cwd: string): string {
	return projectKey(canonicalProjectDir(cwd));
}

// pi evaluates this module once per extension entry (one jiti instance each),
// and the answer is per-process: cache on globalThis so only the first pays.
const processGlobals = globalThis as typeof globalThis & {
	__torusCanonicalProjectCache?: Map<string, string>;
};
const canonicalProjectCache: Map<string, string> =
	processGlobals.__torusCanonicalProjectCache ?? new Map();
processGlobals.__torusCanonicalProjectCache = canonicalProjectCache;

function canonicalProjectDir(cwd: string): string {
	let dir = canonicalProjectCache.get(cwd);
	if (dir === undefined) {
		dir = linkedWorktreeMain(cwd) ?? cwd;
		canonicalProjectCache.set(cwd, dir);
	}
	return dir;
}

// --git-dir and --git-common-dir resolve to the same directory only in the
// main checkout; in a linked worktree the common dir is <main>/.git, whose
// parent is the main checkout root. A .git directory at cwd already proves the
// main checkout (linked worktrees carry a .git file), so git runs only where
// the answer is in doubt.
function linkedWorktreeMain(cwd: string): string | null {
	if (statSync(path.join(cwd, ".git"), { throwIfNoEntry: false })?.isDirectory()) return null;
	const result = spawnSync("git", ["-C", cwd, "rev-parse", "--git-dir", "--git-common-dir"], {
		encoding: "utf8",
	});
	if (result.status !== 0) return null;
	const lines = result.stdout.trim().split("\n");
	const raw = (i: number): string | undefined => lines[i]?.trim();
	const gitDirRaw = raw(0);
	const commonDirRaw = raw(1);
	if (gitDirRaw === undefined || commonDirRaw === undefined) return null;
	const resolve = (dir: string) => (path.isAbsolute(dir) ? dir : path.resolve(cwd, dir));
	const gitDir = resolve(gitDirRaw);
	const commonDir = resolve(commonDirRaw);
	if (gitDir === commonDir || !existsSync(commonDir)) return null;
	return path.dirname(commonDir);
}

/** True when `dir` is the torus home itself or lives underneath it. */
function isUnderHome(dir: string): boolean {
	const home = torusHome();
	return dir === home || dir.startsWith(`${home}${path.sep}`);
}

/**
 * Per-project state root: ${TORUS_HOME:-~/.torus}/state/--<project>--/.
 *
 * Called without `cwd` this also mirrors the result into the environment as
 * TORUS_STATE_DIR (see TORUS_STATE_DIR_ENV) — the value prompts and shell
 * commands should use instead of hand-deriving the dashed project key.
 *
 * Resolution: engine children (TORUS_ENGINE_CHILD=1, set by engineChildEnv)
 * treat the inherited value as authoritative — the dispatching session pinned
 * them to its root, so `$TORUS_STATE_DIR/…` paths and ledger appends land in
 * the dispatching project even from a worktree cwd. The pin is honored only
 * while it sits under the CURRENT torusHome(): a value pinned under a
 * different home (a test sandbox overriding TORUS_HOME, a nested run) is
 * stale for this process and must not leak real state paths into it. Main
 * sessions recompute from cwd on every call (a stale value never survives).
 * Explicit-cwd calls (child-log keying, sandbox hosts) always compute fresh
 * and never touch the env.
 */
export function projectStateDir(cwd?: string): string {
	if (cwd === undefined && isEngineChild()) {
		const pinned = process.env[TORUS_STATE_DIR_ENV];
		if (pinned !== undefined && pinned.length > 0 && isUnderHome(pinned)) {
			return pinned;
		}
	}
	const dir = path.join(torusHome(), "state", projectKeyFor(cwd ?? process.cwd()));
	if (cwd === undefined) process.env[TORUS_STATE_DIR_ENV] = dir;
	return dir;
}

/**
 * Env var carrying this process's per-project state root. Exported in every
 * torus process — main session, delegated engine children, team members — so
 * tool descriptions, skills, and bash commands reference `$TORUS_STATE_DIR/…`
 * instead of `~/.torus/state/--<dashed-cwd>--/…` (long, and hand-deriving the
 * key has caused misfiled plans). Children inherit the parent's value through
 * `engineChildEnv()` and keep it (pinned — see projectStateDir), so a
 * `$TORUS_STATE_DIR` path in a dispatch text means the dispatching project's
 * root no matter which cwd the child runs in.
 */
export const TORUS_STATE_DIR_ENV = "TORUS_STATE_DIR";

/**
 * Session-storage root for delegated engine children:
 * `<state dir>/child-sessions`. Engine children spawned with this dir as their
 * PI_CODING_AGENT_SESSION_DIR write their transcripts here — flat, directly
 * under the root — instead of pi's default per-cwd dir, so `/resume` (which
 * lists the default dir) shows only interactive sessions. Readers that must
 * still find child transcripts (fleet live tails, session search) treat this
 * as an additional lookup root; a missing dir reads as empty everywhere.
 */
export function childSessionsRoot(): string {
	return path.join(projectStateDir(), "child-sessions");
}

/**
 * Env var carrying this process's canonical scratch dir (default
 * <state dir>/scratch) for throwaway working files that retention sweeps may
 * delete. An explicit export always wins; children inherit the parent's
 * value through `engineChildEnv()`'s env spread.
 */
export const TORUS_SCRATCH_DIR_ENV = "TORUS_SCRATCH_DIR";

/**
 * (Re)export TORUS_STATE_DIR and TORUS_SCRATCH_DIR from this process's cwd;
 * returns the state dir. An explicitly exported TORUS_SCRATCH_DIR is kept
 * verbatim (operator or parent override), never recomputed.
 */
export function ensureStateDirEnv(): string {
	const stateDir = projectStateDir();
	scratchDir();
	return stateDir;
}

/**
 * This process's canonical scratch dir: an explicit TORUS_SCRATCH_DIR export
 * wins; otherwise <state dir>/scratch, mirrored into the env so every later
 * call agrees with the module-load export and `$TORUS_SCRATCH_DIR/…` expands
 * in shell commands.
 */
export function scratchDir(): string {
	const override = process.env[TORUS_SCRATCH_DIR_ENV];
	if (override !== undefined && override.length > 0) return override;
	const dir = path.join(projectStateDir(), "scratch");
	process.env[TORUS_SCRATCH_DIR_ENV] = dir;
	return dir;
}

/**
 * Display form of a torus-owned path for tool output and prompts: this
 * process's scratch root renders as `$TORUS_SCRATCH_DIR/…` (checked first —
 * the default scratch root sits inside the state root, and the longer
 * prefix must win), its state root as `$TORUS_STATE_DIR/…` (copy-pasteable —
 * both vars are exported, so they expand in shell commands), any other
 * TORUS_HOME path as `$TORUS_HOME/…`, anything else unchanged. Never affects
 * paths on disk.
 */
export function displayPath(file: string): string {
	const scratch = scratchDir();
	if (file === scratch || file.startsWith(`${scratch}${path.sep}`)) {
		return file.replace(scratch, () => `$${TORUS_SCRATCH_DIR_ENV}`);
	}
	const state = projectStateDir();
	if (file === state || file.startsWith(`${state}${path.sep}`)) {
		return file.replace(state, () => `$${TORUS_STATE_DIR_ENV}`);
	}
	const home = torusHome();
	if (file === home || file.startsWith(`${home}${path.sep}`)) {
		return file.replace(home, () => "$TORUS_HOME");
	}
	return file;
}

/**
 * The worktree root maskPath/maskText render: TORUS_WORKTREES_ROOT (or the
 * default <TORUS_HOME>/worktrees) plus the canonical project key, mirroring
 * the worktrees extension's layout without importing it (it imports this
 * module).
 */
function projectWorktreeRoot(cwd: string): string {
	const base = process.env["TORUS_WORKTREES_ROOT"] ?? path.join(torusHome(), "worktrees");
	return path.join(base, projectKeyFor(cwd));
}

/**
 * Ordered display roots for masking, longest/most-specific first: the scratch
 * root sits inside the state root, the state and worktree roots sit inside
 * TORUS_HOME, and TORUS_HOME sits inside the OS home. Aliases are the
 * exported env names (copy-pasteable) except $TORUS_WORKTREE, a display
 * pseudo-var, and ~.
 */
function displayRoots(cwd: string): Array<[string, string]> {
	return [
		[scratchDir(), `$${TORUS_SCRATCH_DIR_ENV}`],
		[projectStateDir(), `$${TORUS_STATE_DIR_ENV}`],
		[projectWorktreeRoot(cwd), "$TORUS_WORKTREE"],
		[torusHome(), "$TORUS_HOME"],
		[homedir(), "~"],
	];
}

/**
 * Display-only masking for one file path (hashline_edit's header): this
 * project's worktree root renders as `$TORUS_WORKTREE/<branch>` (the
 * dashed project key is pure filesystem layout — the branch is the only
 * human-meaningful part), then displayPath's rules ($TORUS_SCRATCH_DIR,
 * $TORUS_STATE_DIR, $TORUS_HOME — all exported, so they stay
 * copy-pasteable), and any other path under the OS home shortens to `~/…`.
 * Unlike displayPath this may emit a pseudo-var that is not exported
 * ($TORUS_WORKTREE), so it is for display surfaces only, never
 * model-facing text. Never affects paths on disk.
 */
export function maskPath(file: string, cwd: string = process.cwd()): string {
	if (typeof file !== "string" || file.length === 0) return file;
	for (const [root, alias] of displayRoots(cwd)) {
		if (file === root) return alias;
		if (file.startsWith(`${root}${path.sep}`)) {
			return `${alias}${file.slice(root.length)}`;
		}
	}
	return file;
}

/**
 * Display-only masking for already-rendered tool-header text (every
 * pathmask header, bash/powershell command lines included): each display
 * root is replaced wherever it appears as a path prefix (followed by a
 * separator, a shell boundary, or end of string), in its absolute form or in
 * the `~`-shortened form the engine's headers print for paths under the OS
 * home, so `cd <state>/work && ...` reads `cd $TORUS_STATE_DIR/work && ...`
 * and both `/var/home/<user>/Development/repo` and `~/Development/repo` read
 * `~/Development/repo`. A root that is merely a substring of a longer name
 * does not match (the boundary lookahead), and model-facing tool output must
 * never pass through here.
 */
export function maskText(text: string, cwd: string = process.cwd()): string {
	if (typeof text !== "string" || text.length === 0) return text;
	const home = homedir();
	let out = text;
	for (const [root, alias] of displayRoots(cwd)) {
		const forms = [root];
		if (root !== home && root.startsWith(`${home}${path.sep}`)) {
			forms.push(`~${root.slice(home.length)}`);
		}
		for (const form of forms) {
			const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			out = out.replace(new RegExp(`${escaped}(?=/|["'\\s,;)]|$)`, "g"), alias);
		}
	}
	return out;
}
// Exported at module load so every torus process — main session, delegated
// children, team members (all load extensions that import this module) —
// carries $TORUS_STATE_DIR and $TORUS_SCRATCH_DIR from its first turn; later
// projectStateDir() calls keep the state dir fresh.
ensureStateDirEnv();

/** Parse `file` as JSON; any read/parse failure yields `fallback`. */
export function readJson<T>(file: string, fallback: T): T {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return fallback;
	}
}

/**
 * Creation-only write for predictable paths that never follows a symbolic
 * link. `existsSync` reports a dangling symlink as absent, so an
 * `if (!existsSync(target)) writeFileSync(target, …)` init follows a planted
 * link and writes wherever it points — an arbitrary-file write. Here any
 * occupied name (regular file or symlink, dangling included) counts as
 * present, and the `wx` flag fails closed on a link planted between the
 * lstat and the write.
 */
export function writeFileIfAbsent(
	target: string,
	data: string,
	options?: BufferEncoding | { encoding?: BufferEncoding; mode?: number },
): { wrote: boolean } {
	const opts = typeof options === "string" ? { encoding: options } : (options ?? {});
	if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) return { wrote: false };
	mkdirSync(path.dirname(target), { recursive: true });
	try {
		writeFileSync(target, data, {
			encoding: opts.encoding,
			mode: opts.mode,
			flag: "wx",
		});
		return { wrote: true };
	} catch (error) {
		if (!hasCode(error, "EEXIST")) throw error;
		return { wrote: false };
	}
}

/** Atomically write `data` as pretty-printed JSON, creating parent dirs. */
export function writeJson(file: string, data: unknown): void {
	mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
	renameSync(tmp, file);
}

/**
 * Orphan-only GC for session-keyed `<sessionId>.json` state files: delete only
 * when `exists` reports `false` (session file gone) AND the file is older than
 * `minAgeMs` (misconfiguration guard — age is never the primary rule).
 * `true` (session live) and `null` (sessions root unreadable) both keep
 * everything; best-effort, returns the number of files removed.
 */
export function pruneOrphanSessionFiles(
	dir: string,
	exists: (sessionId: string) => boolean | null,
	minAgeMs: number,
	now: number = Date.now(),
): number {
	let removed = 0;
	try {
		for (const entry of readdirSync(dir)) {
			if (!entry.endsWith(".json")) continue;
			const file = path.join(dir, entry);
			try {
				if (now - statSync(file).mtimeMs <= minAgeMs) continue;
				if (exists(entry.slice(0, -".json".length)) !== false) continue;
				unlinkSync(file);
				removed += 1;
			} catch {}
		}
	} catch {}
	return removed;
}

/** Minimum gap between two retention sweeps of one scratch root. */
export const SCRATCH_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Records the last completed sweep's `now` inside the scratch root; never treated as an entry. */
const SWEEP_STAMP = ".prune-stamp.json";

/**
 * Retention sweep for the top-level entries of a scratch root: an entry is
 * removed only when the newest mtime anywhere in its tree is older than
 * `retentionDays` — one fresh file deep inside keeps the whole entry.
 * `retentionDays <= 0` disables removal entirely. Best-effort like
 * pruneOrphanSessionFiles: a missing root yields an empty result, and
 * per-entry failures are swallowed (a failed removal stays in place).
 *
 * The walk is asynchronous and yields between stats, so a sweep never blocks
 * the event loop, and it stops at the first file newer than the cutoff
 * (newest directories first, so a freshly used entry is kept after a few
 * stats rather than a walk of its whole tree). A root is swept at most once
 * per SCRATCH_SWEEP_INTERVAL_MS: the stamp records the last completed sweep,
 * and a call inside that window returns `swept: false` without touching
 * the tree.
 */
export async function pruneScratch(
	root: string,
	retentionDays: number,
	now: number = Date.now(),
): Promise<{ removed: string[]; swept: boolean }> {
	const skipped = { removed: [] as string[], swept: false };
	if (retentionDays <= 0) return skipped;
	let entries: string[];
	try {
		entries = await readdirAsync(root);
	} catch {
		return skipped;
	}
	const stampFile = path.join(root, SWEEP_STAMP);
	const last = readJson<{ at: number }>(stampFile, { at: 0 }).at;
	if (now - last < SCRATCH_SWEEP_INTERVAL_MS) return skipped;
	const cutoff = now - retentionDays * 86400000;
	const removed: string[] = [];
	for (const entry of entries) {
		if (entry === SWEEP_STAMP) continue;
		const target = path.join(root, entry);
		try {
			if (!(await hasFreshEntry(target, cutoff))) {
				await rmAsync(target, { recursive: true, force: true });
				removed.push(entry);
			}
		} catch {}
	}
	try {
		writeJson(stampFile, { at: now });
	} catch {
		// an unwritable root still reports its sweep
	}
	return { removed, swept: true };
}

/**
 * Whether `target` or anything under it was modified at or after `cutoff`.
 * An unreadable path counts as fresh, so pruneScratch keeps the entry.
 */
async function hasFreshEntry(target: string, cutoff: number): Promise<boolean> {
	const stat = await statAsync(target).catch(() => null);
	return stat === null ? true : hasFreshUnder(target, stat, cutoff);
}

async function hasFreshUnder(target: string, stat: Stats, cutoff: number): Promise<boolean> {
	if (stat.mtimeMs >= cutoff) return true;
	if (!stat.isDirectory()) return false;
	const children = await readdirAsync(target);
	const stats = await Promise.all(
		children.map((child) => statAsync(path.join(target, child)).catch(() => null)),
	);
	const order = children
		.map((name, index) => ({ name, stat: stats[index] ?? null }))
		.sort((a, b) => (b.stat?.mtimeMs ?? -Infinity) - (a.stat?.mtimeMs ?? -Infinity));
	for (const { name, stat: child } of order) {
		if (child === null) return true;
		if (await hasFreshUnder(path.join(target, name), child, cutoff)) return true;
	}
	return false;
}

/**
 * First `bytes` of `file` as utf8 text (shorter when the file is); null when
 * unreadable. Lets scanners probe a log's head without a full-file read.
 */
export function readHead(file: string, bytes: number): string | null {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const buffer = Buffer.alloc(bytes);
		const bytesRead = readSync(fd, buffer, 0, bytes, 0);
		return buffer.subarray(0, bytesRead).toString("utf8");
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

/**
 * Cached whole-file text read for write-tool guards: the write guard and the
 * comment checker both inspect the same target within one write call, so the
 * disk is read at most once per unchanged file. Entries are keyed by absolute
 * path and validated against {mtimeMs, size}; a mismatch re-reads. Any stat
 * or read failure yields null and caches nothing (callers treat that as
 * "not found / unreadable" and proceed). Bounded to the most recent 32 files.
 */
export function readFileCached(file: string): string | null {
	let mtimeMs: number;
	let size: number;
	try {
		const stat = statSync(file);
		mtimeMs = stat.mtimeMs;
		size = stat.size;
	} catch {
		return null;
	}
	const cached = readCache.get(file);
	if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) {
		readCache.delete(file);
		readCache.set(file, cached);
		readCounters.hits += 1;
		return cached.content;
	}
	readCache.delete(file);
	let content: string;
	try {
		content = readFileSync(file, "utf8");
	} catch {
		return null;
	}
	readCache.set(file, { mtimeMs, size, content });
	readCounters.misses += 1;
	while (readCache.size > READ_CACHE_LIMIT) {
		const oldest = readCache.keys().next().value;
		if (oldest === undefined) break;
		readCache.delete(oldest);
	}
	return content;
}

interface CachedRead {
	mtimeMs: number;
	size: number;
	content: string;
}

const READ_CACHE_LIMIT = 32;
const readCache = new Map<string, CachedRead>();
const readCounters = { hits: 0, misses: 0 };

/**
 * Cumulative read-cache counters (hit/miss totals plus live entry count) for
 * tests asserting single-read behavior; production code never calls this.
 */
export function _readCacheStats(): { hits: number; misses: number; size: number } {
	return { hits: readCounters.hits, misses: readCounters.misses, size: readCache.size };
}

/** Promise-based sleep. */
export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Split a comma-separated list, trimming and dropping empty entries. */
export function splitList(raw: string | undefined): string[] {
	if (!raw) return [];
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/** True when a filesystem error carries the given code (Node sets `code` on every E-constant it throws). */
export function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

/**
 * True when any existing component of the target path (from the root down) is
 * a symbolic link, so a write/read "inside" it lands wherever the link points.
 * Trailing components that do not exist yet are skipped — the write may be
 * what creates them.
 */
export function hasSymlinkInPath(target: string): boolean {
	const absolute = path.resolve(target);
	const root = path.parse(absolute).root;
	const parts = absolute
		.slice(root.length)
		.split(path.sep)
		.filter((part) => part.length > 0);
	let current = root;
	for (const part of parts) {
		current = path.join(current, part);
		try {
			if (lstatSync(current).isSymbolicLink()) return true;
		} catch {
			return false;
		}
	}
	return false;
}

/**
 * True when the target lies under the root once symlinks are resolved: the
 * realpath of the target's existing parent chain must resolve under the
 * root's realpath, the prefix compared on separated paths (`path.relative`
 * must not be "..", must not start with "../", and must not be absolute).
 * Any realpath failure — a missing root, a chain that climbs past the
 * filesystem root — is false.
 */
export function isInside(root: string, target: string): boolean {
	try {
		const rootReal = realpathSync(root);
		let candidate = path.resolve(path.dirname(target));
		for (;;) {
			let resolved: string;
			try {
				resolved = realpathSync(candidate);
			} catch {
				const up = path.dirname(candidate);
				if (up === candidate) return false;
				candidate = up;
				continue;
			}
			const relative = path.relative(rootReal, resolved);
			return (
				relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
			);
		}
	} catch {
		return false;
	}
}

/**
 * Format an engine-computed dollar cost for delegation surfaces.
 *
 * - Absent or non-finite cost → "" (no cost data; the surface renders nothing)
 * - Negative cost → "" (not a price signal; engine totals are ≥ 0, defensive)
 * - Exactly 0 with tokens spent → "$0" (the run happened but the model has
 *   no catalog price; an explicit zero beats an ambiguous blank)
 * - Exactly 0 with no tokens → "" (nothing measurable happened)
 * - 3 decimal places at every magnitude, matching the engine footer chip
 */
export function formatCost(cost: number | undefined, tokensSpent: boolean): string {
	if (typeof cost !== "number" || !Number.isFinite(cost)) return "";
	if (cost < 0) return "";
	if (cost === 0) return tokensSpent ? "$0" : "";
	return `$${cost.toFixed(3)}`;
}
