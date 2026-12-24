/**
 * torus — toolchain extension.
 *
 * One knob, off by default, puts the toolchains a repository's .tool-versions
 * declares on the bash tool's PATH for the session and points the package-
 * manager caches at the torus home, links the image seed's plugin sources
 * into the data dir, and installs each toolchain still missing after the
 * first resolution (one `asdf install` pass per session, bounded per tool).
 * The bash tool itself is registered through
 * the shared bash-spawn module (in the pinned manifest order pathmask has
 * already registered it; the hook consults the shared slot live, so this
 * entry's contributor is honored regardless of load order), the resolution
 * starts at session_start as a memoized promise — resolve, seed links, the
 * install pass, a fresh resolve — and a resolution with toolchains still
 * missing after the pass reaches the session once as a single warning. The cache variables
 * go on process.env only where unset, so delegated children inherit them
 * through the engine-child env spread; the contributor's PATH change reaches
 * only bash spawn contexts.
 *
 * Knob semantics (parseZeroDisables, default off): TORUS_TOOLCHAIN unset with
 * no config is off; `TORUS_TOOLCHAIN=0` disables; any other set value
 * (including `1` and `""`) enables; `toolchain.enabled: true` in the user
 * config is the config spelling.
 */

import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerBashTool, setBashSpawnContributor } from "../bash-spawn.ts";
import { runChild } from "../child-run.ts";
import { knobBoolean, parseZeroDisables } from "../config/knobs.ts";
import { torusHome } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { ensureInstalled, linkSeedPlugins } from "./install.ts";
import type { Toolchain } from "./resolve.ts";
import { cacheEnv, findToolVersions, resolveToolchain, toolchainSpawnEnv } from "./resolve.ts";

/** How long one `asdf install` may take before the pass gives up on it. */
const INSTALL_TIMEOUT_MS = 15 * 60_000;

/**
 * Adapt a runChild result to the installer's seam shape: the seam's `output`
 * is defined as stderr when it carries any non-empty line, else stdout — the
 * doctor reads failures the same way — and a spawn failure that left both
 * streams empty falls back to runChild's error message so the reason is
 * never empty. A killed child's null status becomes any non-zero, which the
 * installer reads as a failure.
 */
const runInstall = async (
	argv: string[],
	env: Record<string, string>,
): Promise<{ status: number; output: string }> => {
	const result = await runChild(argv[0] ?? "", argv.slice(1), {
		timeoutMs: INSTALL_TIMEOUT_MS,
		env,
	});
	const output = result.stderr.split("\n").some((line) => line.trim() !== "")
		? result.stderr
		: result.stdout;
	return {
		status: result.status ?? 1,
		output: output.split("\n").some((line) => line.trim() !== "") ? output : (result.error ?? ""),
	};
};

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin"],
	deps: [{ name: "asdf", required: false, note: "seed installs under ~/.asdf when present" }],
	note: "puts .tool-versions toolchains on the bash PATH",
};

interface Resolution {
	tools: Toolchain[];
	missing: Toolchain[];
	reasons: Record<string, string>;
}

/**
 * The hook script the resolver may consult runs through a real spawn here:
 * this file is the extension, not the pure resolver, so it owns the one
 * side-effecting piece.
 */
function runHook(argv: string[], env: Record<string, string>): { status: number; stdout: string } {
	const result = spawnSync(argv[0] ?? "", argv.slice(1), {
		env: { ...process.env, ...env },
		encoding: "utf8",
	});
	return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

/** Add each cache variable cacheEnv would add to process.env, only where unset. */
function applyCacheEnv(): void {
	const cached = cacheEnv(torusHome(), process.env);
	for (const [key, value] of Object.entries(cached)) {
		if (value !== undefined && process.env[key] === undefined) process.env[key] = value;
	}
}

export function registerToolchain(pi: ExtensionAPI): void {
	if (!knobBoolean("TORUS_TOOLCHAIN", "toolchain", "enabled", false, parseZeroDisables)) return;
	applyCacheEnv();

	// The spawn hook is synchronous, so the contributor reads the resolution's
	// result from this array; the tool_call handler awaits the memoized promise
	// before the first bash call, so the array is filled before any spawn.
	const tools: Toolchain[] = [];
	setBashSpawnContributor((env) => toolchainSpawnEnv(tools, cacheEnv(torusHome(), env)));
	registerBashTool(pi, process.cwd());

	let resolution: Promise<Resolution> | undefined;
	let warned = false;
	// The whole chain lives inside the memoized promise, so the install pass
	// runs once per session: a second await never re-runs it. The chain is
	// resolve → link the seed's plugin sources into the data dir → one install
	// pass over the tools still missing → a fresh resolve on the same input
	// (installed versions now exist under the data dir). The single warning
	// reads the post-pass missing set, so `seed` and already-installed
	// toolchains are satisfied with no pass and a plugin the image does not
	// pin is reported by name without anything being fetched.
	const ensureResolution = (): Promise<Resolution> => {
		resolution ??= (async () => {
			const input = {
				toolVersionsPath: findToolVersions(process.cwd(), torusHome()),
				dataDir: process.env["ASDF_DATA_DIR"] ?? path.join(torusHome(), "asdf"),
				seedDir: path.join(os.homedir(), ".asdf"),
				nodeVersion: process.versions.node,
				runHook,
			};
			const first = resolveToolchain(input);
			tools.push(...first.tools);
			linkSeedPlugins(input.dataDir, input.seedDir);
			const reasons: Record<string, string> = {};
			for (const tool of first.tools) {
				if (tool.state !== "missing") continue;
				const result = await ensureInstalled({
					tool,
					dataDir: input.dataDir,
					timeoutMs: INSTALL_TIMEOUT_MS,
					env: { ...process.env },
					run: runInstall,
				});
				if (!result.installed) reasons[tool.plugin] = result.reason ?? tool.plugin;
			}
			const settled = resolveToolchain(input);
			tools.length = 0;
			tools.push(...settled.tools);
			return {
				tools: settled.tools,
				missing: settled.tools.filter((tool) => tool.state === "missing"),
				reasons,
			};
		})();
		return resolution;
	};

	const warnMissing = (ctx: ExtensionContext, resolved: Resolution): void => {
		if (warned || resolved.missing.length === 0) return;
		warned = true;
		const named = resolved.missing
			.map((tool) => {
				const reason = resolved.reasons[tool.plugin];
				return reason && reason !== tool.plugin
					? `${tool.plugin} ${tool.version} (${reason})`
					: `${tool.plugin} ${tool.version}`;
			})
			.join(", ");
		ctx.ui.notify(`toolchain: missing ${named} (declared in .tool-versions)`, "warning");
	};

	pi.on("session_start", (_event, ctx) => {
		void ensureResolution().then((resolved) => warnMissing(ctx, resolved));
	});

	pi.on("tool_call", async (_event, ctx) => {
		const resolved = await ensureResolution();
		warnMissing(ctx, resolved);
	});
}

export default function toolchainExtension(pi: ExtensionAPI): void {
	if (!gateExtension("toolchain", PLATFORM_SUPPORT)) return;
	registerToolchain(pi);
}
