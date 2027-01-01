/**
 * Boot-time content materialization for one deployed agent.
 *
 * `seedContent` copies the spec's seed content into the agent data root at
 * every boot under the ownership policy:
 *
 * - Workspace (`{data}/workspace`): seeded wholesale on first boot — a
 *   missing or empty destination. On later boots the seed never overwrites:
 *   files missing from the live workspace are re-synced from the seed source,
 *   files present are left alone, and agent-owned persona files (AGENTS.md
 *   and the other prompt-context files in `AGENT_OWNED_FILES`) whose seed
 *   source now differs are reported in `conflicts` — reported, never an
 *   error; the agent's content always wins.
 * - Skills (`{data}/skills`) and docs (`{data}/docs`): replaced every boot.
 *   The destination is cleared and recopied, so stale files a previous seed
 *   left behind are removed (replace, not merge). Seed wins by policy; no
 *   conflicts arise here.
 *
 * Seed sources come from `spec.seed`. When the spec declares no seed
 * section, the spec directory's `workspace/`, `skills/`, and `docs/`
 * siblings are the sources; pass `specDir` to enable that default and to
 * resolve relative seed paths, which resolve against the spec file's
 * directory. Paths the loader produced are used as given — no token
 * re-resolution here.
 *
 * Fail-closed: every configured seed source directory must exist, and every
 * write into the data root must succeed, or the boot aborts with a
 * `SeedError` naming the offending path. A deployment pointing seed at
 * nothing is a boot error, not a silent skip. The returned report feeds the
 * boot summary log.
 */

import type { Stats } from "node:fs";
import {
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import path from "node:path";
import { hasCode } from "../fsutil.ts";
import type { AgentSpec } from "./spec.ts";

/** Raised for every seed failure; the message starts with the offending path. */
export class SeedError extends Error {
	path: string;

	constructor(path: string, message: string) {
		super(`${path}: ${message}`);
		this.name = "SeedError";
		this.path = path;
	}
}

/**
 * Workspace files injected into the prompt (persona and system context) —
 * the agent owns them after first boot: the seed never overwrites one, and
 * a seed source that would change it is reported as a conflict. Root-level
 * workspace files only.
 */
export const AGENT_OWNED_FILES: readonly string[] = [
	"AGENTS.md",
	"AGENTS.override.md",
	"SOUL.md",
	"MEMORY.md",
	"USER.md",
];

/** One agent-owned workspace file the seed source would change. */
export interface SeedConflict {
	/** Destination path of the file the agent owns. */
	path: string;
	/** What happened: why the seed copy was withheld. */
	detail: string;
}

/** The seed outcome one boot reports to the boot summary log. */
export interface SeedReport {
	/** Destination directories materialized wholesale on first boot (workspace seed); empty on later boots. */
	seeded: string[];
	/** Destination directories replaced this boot (skills, docs). */
	replaced: string[];
	/** Agent-owned workspace files whose seed source differs; informational. */
	conflicts: SeedConflict[];
}

export interface SeedContentOptions {
	/** The agent data root (`{data}`). */
	data: string;
	/** The loaded agent spec; seed sources come from `spec.seed`. */
	spec: AgentSpec;
	/**
	 * Directory holding the spec file. Relative seed paths resolve against
	 * it, and when the spec declares no `seed` section the seed defaults to
	 * its `workspace/`, `skills/`, and `docs/` siblings.
	 */
	specDir?: string;
}

/** The effective seed sources one boot materializes. */
interface SeedSources {
	workspace?: string;
	skills: string[];
	docs: string[];
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function joinRel(root: string, rel: string): string {
	return path.join(root, ...rel.split("/"));
}

/**
 * Resolve the effective seed sources. A `seed` section present in the spec
 * is explicit configuration (an omitted field means "not seeded"); an
 * absent section falls back to the spec directory siblings.
 */
function resolveSeedSources(spec: AgentSpec, specDir: string | undefined): SeedSources {
	const resolve = (raw: string, field: string): string => {
		if (path.isAbsolute(raw)) return raw;
		if (specDir === undefined) {
			throw new SeedError(raw, `relative ${field} path requires the spec directory (specDir)`);
		}
		return path.join(specDir, raw);
	};
	const seed = spec.seed;
	if (seed !== undefined) {
		return {
			workspace:
				seed.workspace === undefined ? undefined : resolve(seed.workspace, "seed.workspace"),
			skills: seed.skills.map((item) => resolve(item, "seed.skills")),
			docs: seed.docs.map((item) => resolve(item, "seed.docs")),
		};
	}
	if (specDir === undefined) return { skills: [], docs: [] };
	return {
		workspace: path.join(specDir, "workspace"),
		skills: [path.join(specDir, "skills")],
		docs: [path.join(specDir, "docs")],
	};
}

function requireSourceDir(source: string, role: string): void {
	let stats: Stats;
	try {
		stats = statSync(source);
	} catch (err) {
		if (hasCode(err, "ENOENT")) {
			throw new SeedError(source, `${role} seed source directory does not exist`);
		}
		throw new SeedError(
			source,
			`${role} seed source directory cannot be read (${errorMessage(err)})`,
		);
	}
	if (!stats.isDirectory()) {
		throw new SeedError(source, `${role} seed source is not a directory`);
	}
}

/** Run one filesystem mutation, failing closed with the destination named. */
function mutate(dest: string, action: string, step: () => void): void {
	try {
		step();
	} catch (err) {
		if (err instanceof SeedError) throw err;
		throw new SeedError(dest, `${action} failed (${errorMessage(err)})`);
	}
}

/** Workspace files under the seed source, as "/"-relative paths. */
function listFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string, prefix: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
			else if (entry.isFile()) out.push(rel);
		}
	};
	walk(root, "");
	return out.sort();
}

function isAgentOwned(rel: string): boolean {
	return !rel.includes("/") && AGENT_OWNED_FILES.includes(rel);
}

/**
 * Late-boot workspace reconcile: the seed never overwrites. Missing files
 * re-sync from the source; agent-owned files whose source differs are
 * reported, never touched.
 */
function reconcileWorkspace(source: string, dest: string, conflicts: SeedConflict[]): void {
	for (const rel of listFiles(source)) {
		const sourceFile = joinRel(source, rel);
		const target = joinRel(dest, rel);
		const planted = lstatSync(target, { throwIfNoEntry: false });
		if (planted !== undefined && !planted.isFile()) {
			conflicts.push({
				path: target,
				detail: `workspace file ${rel} is not a regular file; seed skipped`,
			});
			continue;
		}
		if (!existsSync(target)) {
			mutate(target, "workspace re-sync", () => {
				mkdirSync(path.dirname(target), { recursive: true });
				copyFileSync(sourceFile, target);
			});
			continue;
		}
		if (!isAgentOwned(rel)) continue;
		mutate(target, "workspace conflict check", () => {
			const seeded = readFileSync(sourceFile);
			const live = readFileSync(target);
			if (!seeded.equals(live)) {
				conflicts.push({
					path: target,
					detail: `agent-owned workspace file ${rel} kept; seed source differs`,
				});
			}
		});
	}
}

/** Copy a seed source directory into `dest`, wholesale. */
function copyInto(source: string, dest: string): void {
	mkdirSync(dest, { recursive: true });
	cpSync(source, dest, { recursive: true });
}

/**
 * Replace the destination with the given sources: cleared first (stale
 * files a previous seed left behind are removed), then each source copied
 * in order. Nothing runs without at least one source.
 */
function replaceDest(role: string, sources: string[], dest: string): string[] {
	if (sources.length === 0) return [];
	mutate(dest, `replace ${role}`, () => {
		if (existsSync(dest)) rmSync(dest, { force: true, recursive: true });
		for (const source of sources) copyInto(source, dest);
	});
	return [dest];
}

/**
 * Materialize the spec's seed content into the data root for one boot and
 * return the report for the boot summary log.
 */
export function seedContent(options: SeedContentOptions): SeedReport {
	const { data, spec } = options;
	const sources = resolveSeedSources(spec, options.specDir);

	// Pre-flight: every configured source must exist before any mutation, so
	// a misconfigured deployment aborts without a partial seed.
	if (sources.workspace !== undefined) requireSourceDir(sources.workspace, "workspace");
	for (const source of sources.skills) requireSourceDir(source, "skills");
	for (const source of sources.docs) requireSourceDir(source, "docs");

	const seeded: string[] = [];
	const conflicts: SeedConflict[] = [];

	if (sources.workspace !== undefined) {
		const dest = path.join(data, "workspace");
		const source = sources.workspace;
		mutate(dest, "seed workspace", () => {
			const firstBoot = !existsSync(dest) || readdirSync(dest).length === 0;
			if (firstBoot) {
				copyInto(source, dest);
				seeded.push(dest);
			} else {
				reconcileWorkspace(source, dest, conflicts);
			}
		});
	}

	const replaced = [
		...replaceDest("skills", sources.skills, path.join(data, "skills")),
		...replaceDest("docs", sources.docs, path.join(data, "docs")),
	];

	return { seeded, replaced, conflicts };
}
