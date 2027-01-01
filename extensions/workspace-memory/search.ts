/**
 * torus — workspace docs/journal keyword search (search seam for the
 * workspace-memory entry).
 *
 * The seam walks the configured roots recursively for markdown files and
 * ranks each file's text with the shared memory scorer (`scoreEntries`).
 * File hits are adapted into `MemoryEntry` shapes so the scorer runs
 * unchanged: topic is the first H1 heading, falling back to the
 * root-relative path, body is the full file text, and `file` is the
 * root-relative path (it drives the newest-first tie-break on
 * date-stamped journal names).
 *
 * Containment runs on two layers. The config reader (index.ts) rejects a
 * root that escapes the agent data dir, fail-closed, at read time. Here,
 * every candidate file is re-checked with the shared `isInside` against
 * its own root before it reaches the scorer, and a file whose realpath
 * escapes (a symlink planted into the tree) is dropped.
 */

import { type Dirent, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isInside } from "../fsutil.ts";
import { type MemoryEntry, scoreEntries } from "../memory-context.ts";
import { flattenPreview } from "../theme-kit.ts";

/** Preview length cap, matching the memory recall renderer. */
export const PREVIEW_CHARS = 220;

/** Result cap when the caller passes no limit. */
export const DEFAULT_LIMIT = 8;

export type WorkspaceHit = {
	path: string;
	preview: string;
	score: number;
};

export interface WorkspaceSearchInput {
	roots: string[];
	query: string;
	limit?: number;
}

interface CollectedFile {
	abs: string;
	root: string;
}

/**
 * Collect regular markdown files under one root. A missing or unreadable
 * root contributes nothing (a fresh agent before its first journal write
 * still searches its other roots). Symlinked directories are not followed,
 * so the walk cannot cycle.
 */
function collectMarkdownFiles(root: string): CollectedFile[] {
	const out: CollectedFile[] = [];
	const walk = (dir: string): void => {
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".md")) out.push({ abs: full, root });
		}
	};
	walk(root);
	return out;
}

/** The file's first markdown H1 heading, when it carries one. */
function headingOf(text: string): string | undefined {
	const match = text.match(/^#\s+(.+)$/m);
	return match?.[1]?.trim();
}

/** One hit per matching file: the 220-char preview plus the score. */
export function searchWorkspace({
	roots,
	query,
	limit = DEFAULT_LIMIT,
}: WorkspaceSearchInput): WorkspaceHit[] {
	const entries: MemoryEntry[] = [];
	const absByEntry = new Map<MemoryEntry, string>();
	for (const root of roots) {
		for (const file of collectMarkdownFiles(root)) {
			// A file whose realpath escapes its root never reaches the scorer.
			if (!isInside(file.root, file.abs)) continue;
			let text: string;
			try {
				text = readFileSync(file.abs, "utf8");
			} catch {
				continue; // unreadable file: skip it, the rest of the tree still searches
			}
			const rel = path.relative(file.root, file.abs).split(path.sep).join("/");
			const entry: MemoryEntry = {
				file: rel,
				topic: headingOf(text) ?? rel,
				tags: [],
				project: "global",
				body: text,
				created: "",
				pinned: false,
				session: "",
			};
			entries.push(entry);
			absByEntry.set(entry, file.abs);
		}
	}
	// An absent limit rides the default; a non-finite or negative one clamps
	// to an honest empty result instead of silently widening.
	const cap =
		limit === undefined || !Number.isFinite(limit) ? DEFAULT_LIMIT : Math.max(0, Math.floor(limit));
	return scoreEntries(query, entries)
		.slice(0, cap)
		.map((scored) => ({
			path: absByEntry.get(scored.entry) ?? scored.entry.file,
			preview: flattenPreview(scored.entry.body, PREVIEW_CHARS),
			score: scored.score,
		}));
}
