/**
 * torus — session search (tool form).
 *
 * pi's /resume lists sessions per cwd; this greps INSIDE session files so
 * "which session fixed the mailbox cursors" is answerable directly.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { childSessionsRoot, displayPath } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { DEFAULT_ROOT } from "../session-files.ts";
import { escapeRegExp } from "../text.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

const SCAN_LIMIT = 300;
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

/** Which sessions a `torus_sessions` search covers. */
export type SessionScope = "all" | "torus" | "interactive";

/**
 * Roots a tool search scans for a scope, in scan order. `all` walks pi's
 * default root first, child transcripts second: recency ordering only holds
 * within a root, and a user's own sessions are the likelier target. `torus`
 * covers only engine-spawned children (delegations, team members, RPC/ACP
 * children, idle reflection), everything `engineChildEnv()` sends to the
 * child-sessions root; `interactive` only pi's default tree.
 */
export function sessionSearchRoots(
	scope: SessionScope,
): Array<{ root: string; rootFiles: boolean }> {
	switch (scope) {
		case "torus":
			return [{ root: childSessionsRoot(), rootFiles: true }];
		case "interactive":
			return [{ root: DEFAULT_ROOT, rootFiles: false }];
		default:
			return [
				{ root: DEFAULT_ROOT, rootFiles: false },
				{ root: childSessionsRoot(), rootFiles: true },
			];
	}
}

export interface SessionHit {
	file: string;
	sessionId: string;
	when: string;
	project: string;
	snippet: string;
}

/** Scan bookkeeping for callers that surface it (the tool's result note). */
export interface SessionScanStats {
	skippedOversized: number;
}

/**
 * Snippet for the first line that matches `needle`, or null when nothing in
 * `raw` matches. One case-insensitive scan of the whole text gates the file;
 * only then are line boundaries resolved around the first in-line match. A
 * query that only matches across newlines yields an empty snippet (legacy
 * `split("\n").find` behavior — the hit still counts).
 */
function snippetFor(needle: RegExp, raw: string): string | null {
	needle.lastIndex = 0;
	if (!needle.test(raw)) {
		return null;
	}
	needle.lastIndex = 0;
	for (let match = needle.exec(raw); match !== null; match = needle.exec(raw)) {
		if (match[0].includes("\n")) continue;
		const lineStart = raw.lastIndexOf("\n", match.index) + 1;
		const lineEnd = raw.indexOf("\n", match.index);
		const line = raw.slice(lineStart, lineEnd === -1 ? raw.length : lineEnd);
		const indexInLine = match.index - lineStart;
		needle.lastIndex = 0;
		return line.slice(Math.max(0, indexInLine - 60), 220).replace(/\s+/g, " ");
	}
	needle.lastIndex = 0;
	return "";
}

export function searchSessions(
	query: string,
	root: string,
	limit: number,
	stats?: SessionScanStats,
	opts?: { rootFiles?: boolean },
): SessionHit[] {
	const needle = new RegExp(escapeRegExp(query), "gi");
	const dirs: Array<{ dir: string; mtimeMs: number }> = [];
	try {
		if (opts?.rootFiles) {
			// Flat roots (the child-sessions tree stores transcripts directly at
			// the root) scan the root itself as one project dir.
			try {
				dirs.push({ dir: root, mtimeMs: statSync(root).mtimeMs });
			} catch {}
		}
		for (const entry of readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const dir = path.join(root, entry.name);
			try {
				dirs.push({ dir, mtimeMs: statSync(dir).mtimeMs });
			} catch {}
		}
	} catch {
		return [];
	}
	dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);

	const hits: SessionHit[] = [];
	for (const { dir } of dirs.slice(0, SCAN_LIMIT)) {
		let files: string[];
		try {
			files = readdirSync(dir).filter((file) => file.endsWith(".jsonl"));
		} catch {
			continue;
		}
		for (const file of files) {
			const full = path.join(dir, file);
			try {
				if (statSync(full).size > MAX_TRANSCRIPT_BYTES) {
					if (stats) stats.skippedOversized += 1;
					continue;
				}
				const raw = readFileSync(full, "utf8");
				const snippet = snippetFor(needle, raw);
				if (snippet === null) continue;
				hits.push({
					file: full,
					sessionId: /_([0-9a-f-]{36})\.jsonl$/.exec(file)?.[1] ?? file,
					when: /^\d{4}-\d{2}-\d{2}T[\d-]+/.exec(file)?.[0] ?? "unknown",
					project: path.basename(dir),
					snippet,
				});
				if (hits.length >= limit) return hits;
			} catch {}
		}
	}
	return hits;
}

export const sessionsTool = defineTool({
	name: "torus_sessions",
	label: "Torus Sessions",
	description:
		"Search past pi sessions by content (inside the transcripts, not just filenames). Returns session id, date, project dir, and a matching snippet for each hit — resume with pi's /resume or `pi --session-id <id>`.",
	parameters: Type.Object({
		query: Type.String({ description: "Text to find inside session transcripts" }),
		limit: Type.Optional(
			Type.Number({ minimum: 1, maximum: 20, description: "Max hits (default 8)" }),
		),
		scope: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("torus"), Type.Literal("interactive")], {
				description:
					"Sessions to search: torus scans only engine-spawned children (delegations, team members, RPC/ACP children, reflector runs), interactive only pi's default tree, all (default) both",
			}),
		),
	}),
	async execute(_toolCallId, params) {
		const stats: SessionScanStats = { skippedOversized: 0 };
		const limit = params.limit ?? 8;
		const scope = params.scope ?? "all";
		let hits: SessionHit[] = [];
		for (const { root, rootFiles } of sessionSearchRoots(scope)) {
			if (hits.length >= limit) break;
			hits = hits.concat(
				searchSessions(params.query, root, limit - hits.length, stats, { rootFiles }),
			);
		}
		const details: { hits: number; note?: string; scope: SessionScope } = {
			hits: hits.length,
			scope,
		};
		if (stats.skippedOversized > 0) {
			details.note = `skipped ${stats.skippedOversized} oversized transcripts`;
		}
		if (hits.length === 0) {
			return {
				content: [{ type: "text", text: `no sessions match "${params.query}"` }],
				details,
			};
		}
		const text = hits
			.map((hit) => {
				// Hits outside pi's default root carry their location: child-root
				// transcripts resume only with an explicit --session-dir.
				const where = hit.file.startsWith(DEFAULT_ROOT) ? hit.project : displayPath(hit.file);
				return `${hit.when} · ${where} · ${hit.sessionId}\n  ${hit.snippet}`;
			})
			.join("\n\n");
		return { content: [{ type: "text", text }], details };
	},
});

export function registerSessions(pi: ExtensionAPI): void {
	pi.registerTool(sessionsTool);
}

export default function sessionsExtension(pi: ExtensionAPI): void {
	if (!gateExtension("sessions", PLATFORM_SUPPORT)) return;
	registerSessions(pi);
}
