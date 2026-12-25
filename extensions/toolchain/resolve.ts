/**
 * torus — toolchain resolver.
 *
 * Pure helpers that turn an asdf `.tool-versions` file into the environment a
 * spawned toolchain needs: the nearest file from a start directory, each
 * plugin's first version with the PATH directories its `list-bin-paths` hook
 * reports, and the cache variables asdf's tool layout expects. Nothing here
 * spawns a process — the hook runs through the injected `runHook`, so callers
 * decide how (and whether) the real asdf tree is consulted.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type ToolVersionsLine =
	{ plugin: string; versions: string[]; line: number } | { error: string; line: number };

export type ToolchainState = "image" | "installed" | "seed" | "missing";

export interface Toolchain {
	plugin: string;
	version: string;
	pathEntries: string[];
	state: ToolchainState;
}

export interface ResolveToolchainInput {
	toolVersionsPath: string | undefined;
	dataDir: string;
	seedDir: string | undefined;
	nodeVersion: string;
	runHook: (argv: string[], env: Record<string, string>) => { status: number; stdout: string };
}

/** Parse `.tool-versions` text the way asdf does, keeping every version and the one-based line number. */
export function parseToolVersions(text: string): ToolVersionsLine[] {
	const lines: ToolVersionsLine[] = [];
	for (const [index, raw] of text.split("\n").entries()) {
		const line = raw.replace(/\r$/, "").trim();
		if (line.length === 0 || line.startsWith("#")) continue;
		const tokens = line.split(/\s+/);
		const plugin = tokens[0];
		if (plugin === undefined || tokens.length < 2) {
			lines.push({
				error: `malformed .tool-versions line: "${plugin ?? ""}" names a plugin with no version`,
				line: index + 1,
			});
			continue;
		}
		lines.push({ plugin, versions: tokens.slice(1), line: index + 1 });
	}
	return lines;
}

/** Return the nearest `.tool-versions` from startDir upward, then homeDir's own, or undefined. */
export function findToolVersions(startDir: string, homeDir: string): string | undefined {
	let dir = path.resolve(startDir);
	for (;;) {
		const candidate = path.join(dir, ".tool-versions");
		if (existsSync(candidate)) return candidate;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	const homeCandidate = path.join(homeDir, ".tool-versions");
	return existsSync(homeCandidate) ? homeCandidate : undefined;
}

const installDirFor = (baseDir: string, plugin: string, version: string): string =>
	path.join(baseDir, "installs", plugin, version);

const hookPathFor = (baseDir: string, plugin: string): string =>
	path.join(baseDir, "plugins", plugin, "bin", "list-bin-paths");

const hookDirectories = (
	plugin: string,
	version: string,
	installDir: string,
	dataDir: string,
	seedDir: string | undefined,
	runHook: ResolveToolchainInput["runHook"],
): string[] => {
	let hookPath: string | undefined = hookPathFor(dataDir, plugin);
	if (!existsSync(hookPath)) {
		hookPath = seedDir === undefined ? undefined : hookPathFor(seedDir, plugin);
		if (hookPath !== undefined && !existsSync(hookPath)) hookPath = undefined;
	}
	if (hookPath === undefined) return [path.join(installDir, "bin")];
	const { status, stdout } = runHook([hookPath], {
		ASDF_INSTALL_PATH: installDir,
		ASDF_INSTALL_VERSION: version,
	});
	if (status !== 0) return [path.join(installDir, "bin")];
	return stdout
		.split(/\s+/)
		.filter((entry) => entry.length > 0)
		.map((entry) => (path.isAbsolute(entry) ? entry : path.join(installDir, entry)));
};

/** Map each parsed `.tool-versions` line to a toolchain with its state and PATH directories. */
export function resolveToolchain(input: ResolveToolchainInput): {
	tools: Toolchain[];
	errors: Array<{ error: string; line: number }>;
} {
	if (input.toolVersionsPath === undefined) return { tools: [], errors: [] };
	const parsed = parseToolVersions(readFileSync(input.toolVersionsPath, "utf8"));
	const tools: Toolchain[] = [];
	const errors: Array<{ error: string; line: number }> = [];
	for (const line of parsed) {
		if ("error" in line) {
			errors.push(line);
			continue;
		}
		const version = line.versions[0];
		if (version === undefined) {
			errors.push({
				error: `malformed .tool-versions line: no version for "${line.plugin}"`,
				line: line.line,
			});
			continue;
		}
		// A .tool-versions token reaches both a path join and the hook argv, so
		// an unsafe name is reported without resolving or hooking: a traversal
		// token must not reach a planted hook through the lookup.
		if (!/^[a-z0-9-]+$/.test(line.plugin) || /[\\/]/.test(version) || version.includes("..")) {
			errors.push({
				error: `unsafe name ${line.plugin} ${version}`,
				line: line.line,
			});
			continue;
		}
		const dataInstall = installDirFor(input.dataDir, line.plugin, version);
		const seedInstall =
			input.seedDir === undefined ? undefined : installDirFor(input.seedDir, line.plugin, version);
		const state: ToolchainState =
			line.plugin === "nodejs" && version === input.nodeVersion
				? "image"
				: existsSync(dataInstall)
					? "installed"
					: seedInstall !== undefined && existsSync(seedInstall)
						? "seed"
						: "missing";
		const installDir = state === "seed" && seedInstall !== undefined ? seedInstall : dataInstall;
		const pathEntries = hookDirectories(
			line.plugin,
			version,
			installDir,
			input.dataDir,
			input.seedDir,
			input.runHook,
		).filter((entry) => existsSync(entry));
		tools.push({ plugin: line.plugin, version, pathEntries, state });
	}
	return { tools, errors };
}

/** Return a new environment whose PATH leads with the toolchain directories in file order. */
export function toolchainSpawnEnv(
	tools: Toolchain[],
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const leading = tools.flatMap((tool) => tool.pathEntries);
	const inherited = env["PATH"];
	const joined = inherited === undefined ? leading : [...leading, inherited];
	return { ...env, PATH: joined.join(path.delimiter) };
}

const CACHE_DEFAULTS: Array<[key: string, subpath: string]> = [
	["ASDF_DATA_DIR", "asdf"],
	["GOPATH", "go"],
	["GOMODCACHE", path.join("go", "pkg", "mod")],
	["GOCACHE", "go-build"],
	["npm_config_cache", "npm-cache"],
];

/** Return a new environment where each cache variable is added only when the inherited env leaves it unset. */
export function cacheEnv(
	home: string,
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const next = { ...env };
	for (const [key, subpath] of CACHE_DEFAULTS) {
		if (next[key] === undefined) next[key] = path.join(home, subpath);
	}
	return next;
}
