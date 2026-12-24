/**
 * torus — toolchain extension.
 *
 * One knob, off by default, puts the toolchains a repository's .tool-versions
 * declares on the bash tool's PATH for the session and points the package-
 * manager caches at the torus home. The bash tool itself is registered through
 * the shared bash-spawn module (in the pinned manifest order pathmask has
 * already registered it; the hook consults the shared slot live, so this
 * entry's contributor is honored regardless of load order), the resolution
 * starts at session_start as a memoized promise, and a resolution with missing
 * toolchains reaches the session once as a single warning. The cache variables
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
import { knobBoolean, parseZeroDisables } from "../config/knobs.ts";
import { torusHome } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import type { Toolchain } from "./resolve.ts";
import { cacheEnv, findToolVersions, resolveToolchain, toolchainSpawnEnv } from "./resolve.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin"],
	deps: [{ name: "asdf", required: false, note: "seed installs under ~/.asdf when present" }],
	note: "puts .tool-versions toolchains on the bash PATH",
};

interface Resolution {
	tools: Toolchain[];
	missing: Toolchain[];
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
	const ensureResolution = (): Promise<Resolution> => {
		resolution ??= Promise.resolve().then(() => {
			const result = resolveToolchain({
				toolVersionsPath: findToolVersions(process.cwd(), torusHome()),
				dataDir: process.env["ASDF_DATA_DIR"] ?? path.join(torusHome(), "asdf"),
				seedDir: path.join(os.homedir(), ".asdf"),
				nodeVersion: process.versions.node,
				runHook,
			});
			tools.push(...result.tools);
			return {
				tools: result.tools,
				missing: result.tools.filter((tool) => tool.state === "missing"),
			};
		});
		return resolution;
	};

	const warnMissing = (ctx: ExtensionContext, resolved: Resolution): void => {
		if (warned || resolved.missing.length === 0) return;
		warned = true;
		const named = resolved.missing.map((tool) => `${tool.plugin} ${tool.version}`).join(", ");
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
