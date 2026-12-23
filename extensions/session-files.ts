/**
 * torus — session-file lookup shared by the entries that read session state.
 *
 * Transcript resolution and the memoized per-root existence index live here so
 * the goal, todo, prompts, and roster entries never import the sessions entry
 * (sessions/index.ts imports this module back for its own tool).
 */

import { type Dirent, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { childSessionsRoot } from "./fsutil.ts";

export const DEFAULT_ROOT = process.env["PI_CODING_AGENT_DIR"]
	? path.join(process.env["PI_CODING_AGENT_DIR"], "sessions")
	: path.join(homedir(), ".pi", "agent", "sessions");

/**
 * Roots an id lookup covers when the caller names none: the torus
 * child-sessions root first (running delegations write there, so live-tail
 * and keep-forever checks resolve them without scanning pi's default tree),
 * then pi's default root. Callers that pass an explicit root (tests, custom
 * layouts) keep single-root behavior. Missing roots read as empty.
 */
export function sessionLookupRoots(): string[] {
	return [childSessionsRoot(), DEFAULT_ROOT];
}

/**
 * Locate the transcript file for a session id (uuid-suffix match). An explicit
 * `root` scans only that root; without one, every lookup root is tried in
 * order — the child-sessions root first, then pi's default. Root-level files
 * (the child-sessions layout) match alongside per-project subdirs.
 */
export function findSessionFile(sessionId: string, root?: string): string | null {
	const suffix = `_${sessionId}.jsonl`;
	const bare = `${sessionId}.jsonl`;
	const roots = root === undefined ? sessionLookupRoots() : [root];
	for (const lookupRoot of roots) {
		try {
			for (const entry of readdirSync(lookupRoot, { withFileTypes: true })) {
				if (entry.isDirectory()) {
					const dir = path.join(lookupRoot, entry.name);
					try {
						const hit = readdirSync(dir).find((file) => file.endsWith(suffix) || file === bare);
						if (hit) return path.join(dir, hit);
					} catch {}
				} else if (entry.name.endsWith(suffix) || entry.name === bare) {
					return path.join(lookupRoot, entry.name);
				}
			}
		} catch {}
	}
	return null;
}

/**
 * Memoized one-level listing of a sessions root: every session id a file
 * there can answer (`<ts>_<sessionId>.jsonl` in root or a project subdir,
 * plus the bare `<sessionId>.jsonl` stem). Keyed by the root's mtime so new
 * project dirs invalidate it; a TTL caps staleness for roots whose mtime
 * never changes (new transcripts inside an existing project dir).
 */
type SessionIndexEntry = { mtimeMs: number; builtAtMs: number; ids: Set<string> };

const SESSION_INDEX_TTL_MS = 30_000;
const SESSION_INDEX_MAX_ROOTS = 32;
const sessionIndexCache = new Map<string, SessionIndexEntry>();

/** Directory listings the memo has performed since process start (test-only). */
let sessionDirListings = 0;

/** Test-only: listing counter, for asserting the memo absorbs repeat lookups. */
export function _sessionsStats(): { dirListings: number } {
	return { dirListings: sessionDirListings };
}

/** Record every id `file` can answer: `_<id>.jsonl` suffixes plus the bare stem. */
function indexSessionFile(ids: Set<string>, file: string): void {
	if (!file.endsWith(".jsonl")) return;
	const stem = file.slice(0, -".jsonl".length);
	ids.add(stem);
	for (let i = stem.indexOf("_"); i !== -1; i = stem.indexOf("_", i + 1)) {
		ids.add(stem.slice(i + 1));
	}
}

function buildSessionIndex(root: string, mtimeMs: number): SessionIndexEntry | null {
	let entries: Dirent[];
	try {
		entries = readdirSync(root, { withFileTypes: true });
		sessionDirListings += 1;
	} catch {
		return null;
	}
	const ids = new Set<string>();
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			indexSessionFile(ids, entry.name);
			continue;
		}
		try {
			for (const name of readdirSync(path.join(root, entry.name))) {
				indexSessionFile(ids, name);
			}
			sessionDirListings += 1;
		} catch {}
	}
	return { mtimeMs, builtAtMs: Date.now(), ids };
}

function sessionIndexFor(root: string): SessionIndexEntry | null {
	let mtimeMs: number;
	try {
		mtimeMs = statSync(root).mtimeMs;
	} catch {
		sessionIndexCache.delete(root);
		return null;
	}
	const cached = sessionIndexCache.get(root);
	if (
		cached &&
		cached.mtimeMs === mtimeMs &&
		Date.now() - cached.builtAtMs < SESSION_INDEX_TTL_MS
	) {
		return cached;
	}
	const entry = buildSessionIndex(root, mtimeMs);
	if (!entry) return null;
	if (!sessionIndexCache.has(root) && sessionIndexCache.size >= SESSION_INDEX_MAX_ROOTS) {
		const oldest = sessionIndexCache.keys().next().value;
		if (oldest !== undefined) sessionIndexCache.delete(oldest);
	}
	sessionIndexCache.set(root, entry);
	return entry;
}

/**
 * Does any session file for `sessionId` exist under `root`? Without an
 * explicit root every lookup root is checked (child-sessions first, then pi's
 * default — child transcripts moved out of the default tree must still read
 * as resumable). `null` means the root is unreadable — callers must prune
 * nothing in that case. Sessions are resumable indefinitely, so `true` must
 * keep a session's satellite state forever. Lookups are served from the
 * memoized root index.
 */
export function sessionFileExists(sessionId: string, root?: string): boolean | null {
	if (root !== undefined) {
		const index = sessionIndexFor(root);
		return index ? index.ids.has(sessionId) : null;
	}
	let anyRootReadable = false;
	for (const lookupRoot of sessionLookupRoots()) {
		const index = sessionIndexFor(lookupRoot);
		if (!index) continue;
		anyRootReadable = true;
		if (index.ids.has(sessionId)) return true;
	}
	return anyRootReadable ? false : null;
}
