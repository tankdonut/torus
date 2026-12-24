/**
 * torus — toolchain installer.
 *
 * The pure half of the install pass: linking the seed's pinned plugin sources
 * into the data dir, and running one `asdf install` per missing toolchain
 * whose plugin has a source. Nothing here spawns a process — the `run` seam
 * carries the spawn, so tests hand back recorded calls and the extension's
 * wiring builds the real runner on `runChild`.
 *
 * The `run` seam's result is `{ status, output }` where `output` is defined
 * (for both the seam and the real `runChild` adapter) as stderr when it
 * carries any non-empty line, else stdout — callers hand back one merged
 * string per that rule.
 *
 * The install environment: the caller's ambient env rides in through
 * `input.env` (the wiring passes `{ ...process.env }`) and merges INSIDE
 * `ensureInstalled`, under three keys that always win: `ASDF_DATA_DIR` (the
 * data dir), `GIT_TERMINAL_PROMPT=0`, and `CI=1`. A run that rejects or never
 * resolves is cut off at `timeoutMs` and resolves (never rejects) with a
 * timeout reason; a run resolving a null or non-zero status resolves with the
 * last non-empty line of `output` as the reason.
 */

import { lstatSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import type { Toolchain } from "./resolve.ts";

export interface EnsureInstalledInput {
	tool: Toolchain;
	dataDir: string;
	timeoutMs: number;
	run: (argv: string[], env: Record<string, string>) => Promise<{ status: number; output: string }>;
	/** The caller's ambient environment, merged under the fixed install keys. */
	env?: Record<string, string | undefined>;
}

/**
 * Create one symlink `<dataDir>/plugins/<plugin>` for every plugin directory
 * under `<seedDir>/plugins/`, leaving every existing entry (link, real
 * directory, or other) alone, and return the count of links created. A seed
 * with no plugins dir or no plugin directories creates none and returns 0.
 */
export function linkSeedPlugins(dataDir: string, seedDir: string): number {
	const readPlugins = (dir: string) => {
		try {
			return readdirSync(dir, { withFileTypes: true });
		} catch {
			return undefined;
		}
	};
	const entries = readPlugins(path.join(seedDir, "plugins"));
	if (entries === undefined) return 0;
	const seedPlugins = path.join(seedDir, "plugins");
	const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	if (names.length === 0) return 0;
	const dataPlugins = path.join(dataDir, "plugins");
	mkdirSync(dataPlugins, { recursive: true });
	let created = 0;
	for (const name of names) {
		const linkPath = path.join(dataPlugins, name);
		try {
			lstatSync(linkPath);
			continue;
		} catch {
			// absent: create the link
		}
		symlinkSync(path.join(seedPlugins, name), linkPath);
		created++;
	}
	return created;
}

const lastNonEmptyLine = (output: string): string => {
	const lines = output.split("\n").map((line) => line.trim());
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index] ?? "";
		if (line !== "") return line;
	}
	return "";
};

const timeoutAfter = (timeoutMs: number): { promise: Promise<"timeout">; cancel: () => void } => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const promise = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), timeoutMs);
		timer.unref();
	});
	return {
		promise,
		cancel: () => {
			if (timer !== undefined) clearTimeout(timer);
		},
	};
};

/**
 * Install one missing toolchain. A tool whose asdf plugin has no source
 * directory under `<dataDir>/plugins/<plugin>` — which after the link pass
 * means a plugin the image does not pin — resolves
 * `{ installed: false, reason: <plugin> }` without calling `run`; nothing is
 * fetched. Otherwise `run` receives `["asdf", "install", <plugin>, <version>]`
 * with the merged environment and the outcome decides the result: status 0
 * installs, any other status (including a null status from a spawn failure)
 * fails with the last non-empty line of `output` as the reason, and a run
 * that rejects or never resolves is cut off at `timeoutMs` with a timeout
 * reason — the returned promise never rejects.
 */
export async function ensureInstalled(input: EnsureInstalledInput): Promise<{
	installed: boolean;
	reason?: string;
}> {
	// A .tool-versions token reaches both a path join and the asdf argv, so an
	// unsafe name is reported without ever touching the filesystem or spawning:
	// a traversal token must not satisfy the no-source guard with a planted
	// directory and then run as an install.
	if (
		!/^[a-z0-9-]+$/.test(input.tool.plugin) ||
		/[\\/]/.test(input.tool.version) ||
		input.tool.version.includes("..")
	) {
		return { installed: false, reason: `unsafe name ${input.tool.plugin} ${input.tool.version}` };
	}
	const pluginSource = path.join(input.dataDir, "plugins", input.tool.plugin);
	try {
		lstatSync(pluginSource);
	} catch {
		return { installed: false, reason: input.tool.plugin };
	}
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(input.env ?? {})) {
		if (value !== undefined) env[key] = value;
	}
	env["ASDF_DATA_DIR"] = input.dataDir;
	env["GIT_TERMINAL_PROMPT"] = "0";
	env["CI"] = "1";

	const argv = ["asdf", "install", input.tool.plugin, input.tool.version];
	const { promise: timer, cancel } = timeoutAfter(input.timeoutMs);
	const attempt = input.run(argv, env).then(
		(result): { kind: "result"; result: { status: number; output: string } } => ({
			kind: "result",
			result,
		}),
		(): { kind: "rejected" } => ({ kind: "rejected" }),
	);
	const winner = await Promise.race([attempt, timer]);
	cancel();
	if (winner === "timeout" || winner.kind === "rejected") {
		return { installed: false, reason: `timeout after ${input.timeoutMs}ms` };
	}
	if (winner.result.status === 0) return { installed: true };
	return { installed: false, reason: lastNonEmptyLine(winner.result.output) };
}
