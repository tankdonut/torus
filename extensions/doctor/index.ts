/**
 * torus — /doctor.
 *
 * One command answering "is anything broken?": torus version, engine pin drift,
 * provider auth, MCP wiring, LSP binary, tmux, git identity, GitHub readiness,
 * and torus state-dir writability, each with a concrete ok/warn/fail line.
 */

import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type CheckResult, formatCheckReport, runProbe, which } from "../checks.ts";
import { runChild } from "../child-run.ts";
import { torusHome } from "../fsutil.ts";
import { BUILTIN_PROVIDER_ENV_KEYS } from "../models/index.ts";
import { gateExtension, type PlatformSupport, platformDecisions } from "../platform.ts";
import { SANDBOX_SLOT } from "../shared-state.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	deps: [
		{ name: "git", required: false, note: "identity check" },
		{ name: "tmux", required: false, note: "pane check" },
		{ name: "asdf", required: false, note: "toolchain installs" },
	],
};

/** The doctor's report: the shared check report under the `torus doctor` subject. */
export function formatDoctorReport(checks: CheckResult[]): string {
	return formatCheckReport("torus doctor", checks);
}

type SandboxShared = { state: { mode: "off" | "ro" | "full"; active: boolean } };

export function sandboxCheck(): CheckResult {
	const slot = (globalThis as Record<symbol, SandboxShared | undefined>)[SANDBOX_SLOT];
	if (!slot) {
		return { name: "sandbox", status: "warn", detail: "extension not loaded" };
	}
	const { mode, active } = slot.state;
	if (mode === "off") {
		return { name: "sandbox", status: "ok", detail: "off (opt-in: TORUS_SANDBOX=full|ro)" };
	}
	if (active) {
		const detail =
			mode === "ro"
				? "ro — writes confined to tmp+scratch, network denied"
				: "full — writes confined, curated network allowlist";
		return { name: "sandbox", status: "ok", detail };
	}
	const deps =
		which("bwrap") && which("socat") ? "bwrap/socat present — init failed" : "bwrap/socat missing";
	return {
		name: "sandbox",
		status: "warn",
		detail: `requested ${mode} but running unsandboxed (${deps})`,
	};
}

/**
 * Report on the recorded platform gate decisions: how many extensions loaded,
 * which skipped on this platform, and whether any loaded extension is missing
 * a required dep binary. Read-only; never throws — a doctor crash is worse
 * than a missing check.
 */
export function platformCheck(): CheckResult {
	try {
		const decisions = platformDecisions();
		if (decisions.length === 0) {
			return { name: "platform", status: "ok", detail: "no gate decisions recorded" };
		}
		const skipped = decisions.filter((decision) => decision.loaded === false);
		const loaded = decisions.length - skipped.length;
		const platform = decisions[0]?.platform ?? "unknown";
		const missing: string[] = [];
		for (const decision of decisions) {
			if (!decision.loaded) continue;
			for (const dep of decision.support?.deps ?? []) {
				if (dep?.required !== true || typeof dep.name !== "string") continue;
				if (!which(dep.name)) missing.push(`${dep.name} (${decision.name})`);
			}
		}
		let detail = `${loaded} loaded`;
		if (skipped.length > 0) {
			const names = skipped.map((decision) => decision.name).join(", ");
			detail += `, ${skipped.length} skipped on ${platform}: ${names}`;
		} else if (missing.length === 0) {
			detail += `, 0 skipped (${platform})`;
		}
		if (missing.length > 0) {
			const noun = missing.length === 1 ? "dep" : "deps";
			detail += `; ${missing.length} required ${noun} missing: ${missing.join(", ")}`;
		}
		const status: CheckResult["status"] = skipped.length > 0 || missing.length > 0 ? "warn" : "ok";
		return { name: "platform", status, detail };
	} catch (err) {
		return { name: "platform", status: "warn", detail: `scan failed: ${String(err)}` };
	}
}

export function torusVersionCheck(pinnedVersion: string): CheckResult {
	const root = process.env["TORUS_ROOT"];
	try {
		if (!root) {
			throw new Error("TORUS_ROOT unset");
		}
		const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
			version?: string;
		};
		if (!pkg.version) {
			throw new Error("package.json has no version");
		}
		return { name: "torus", status: "ok", detail: `torus ${pkg.version} (pi@${pinnedVersion})` };
	} catch {
		return {
			name: "torus",
			status: "ok",
			detail: "torus version unknown (no TORUS_ROOT package.json)",
		};
	}
}

async function engineCheck(engineBin: string, pinnedVersion: string): Promise<CheckResult> {
	const version = await runProbe(engineBin, ["--version"], 15_000);
	const actual = version.stdout.trim();
	if (version.status !== 0 || actual.length === 0) {
		return { name: "engine", status: "fail", detail: `could not run ${engineBin} --version` };
	}
	if (pinnedVersion && !actual.includes(pinnedVersion)) {
		return {
			name: "engine",
			status: "warn",
			detail: `running ${actual}, package.json pins ${pinnedVersion}`,
		};
	}
	return { name: "engine", status: "ok", detail: actual };
}

function providerAuthCheck(agentDir: string): CheckResult {
	const present = existsSync(path.join(agentDir, "auth.json"));
	const logins = Object.keys(BUILTIN_PROVIDER_ENV_KEYS)
		.map((id) => `/login ${id}`)
		.join(" or ");
	return {
		name: "provider auth",
		status: present ? "ok" : "fail",
		detail: present ? "auth.json present" : `auth.json missing — run ${logins}`,
	};
}

function defaultProviderCheck(agentDir: string): CheckResult {
	try {
		const settings = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8")) as {
			defaultProvider?: string;
		};
		return {
			name: "default provider",
			status: settings.defaultProvider ? "ok" : "warn",
			detail: settings.defaultProvider ?? "not set (model picker every session)",
		};
	} catch {
		return { name: "default provider", status: "warn", detail: "settings.json unreadable" };
	}
}

function mcpCheck(repoRoot: string): CheckResult {
	const present = existsSync(path.join(repoRoot, "extensions", "mcp", "index.ts"));
	return {
		name: "mcp servers",
		status: present ? "ok" : "fail",
		detail: present ? "context7 + grep_app registered in-session" : "extensions/mcp missing",
	};
}

function lspCheck(): CheckResult {
	const present = which("typescript-language-server");
	return {
		name: "lsp",
		status: present ? "ok" : "warn",
		detail: present
			? "typescript-language-server on PATH"
			: "typescript-language-server absent — LSP tools will not start for TS",
	};
}

function astGrepCheck(): CheckResult {
	const present = which("sg");
	return {
		name: "ast-grep",
		status: present ? "ok" : "warn",
		detail: present ? "sg on PATH" : "sg absent — torus_astgrep disabled",
	};
}

/** The effective toolchain data dir: the env value, else the torus home's asdf dir. */
function toolchainDataDir(): string {
	return process.env["ASDF_DATA_DIR"] ?? path.join(torusHome(), "asdf");
}

function toolchainCheck(): CheckResult {
	const present = which("asdf");
	return present
		? { name: "toolchain", status: "ok", detail: toolchainDataDir() }
		: {
				name: "toolchain",
				status: "warn",
				detail: "asdf absent — .tool-versions toolchains will not install",
			};
}

function tmuxCheck(): CheckResult {
	const present = which("tmux");
	const inSession = Boolean(process.env["TMUX"]);
	return {
		name: "tmux",
		status: present ? (inSession ? "ok" : "warn") : "warn",
		detail: present
			? inSession
				? "running inside tmux (panes active)"
				: "installed but not in a tmux session (no live panes)"
			: "not installed (no delegation panes)",
	};
}

const NO_COMMIT_IDENTITY =
	"no commit identity: set user.name and user.email, or GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL";

/**
 * The identity a commit from this repository would carry, by git's own
 * resolution: `GIT_AUTHOR_IDENT` reads the environment first, then the
 * configuration, and `user.useConfigOnly=true` turns git's guess from the
 * account and host names into exit 128. So one probe reports either the
 * identity or that none is given.
 */
async function gitIdentityCheck(repoRoot: string): Promise<CheckResult> {
	const ident = await runProbe("git", [
		"-C",
		repoRoot,
		"-c",
		"user.useConfigOnly=true",
		"var",
		"GIT_AUTHOR_IDENT",
	]);
	if (ident.status !== 0) {
		return { name: "git identity", status: "warn", detail: NO_COMMIT_IDENTITY };
	}
	// `Name <email> <timestamp> <zone>`: the identity ends at its closing `>`.
	const value = ident.stdout.trim();
	const close = value.indexOf(">");
	return {
		name: "git identity",
		status: "ok",
		detail: close === -1 ? value : value.slice(0, close + 1),
	};
}

/** How long each `gh` probe may take: `gh auth status` contacts the API, and the report waits on it. */
const GH_TIMEOUT_MS = 10_000;

/** A line holding nothing but a host name: `gh auth status` prints the host above each account's status. */
const BARE_HOSTNAME_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

/**
 * The line of stderr worth repeating: the first trimmed non-empty line that
 * is not a bare host name, or the first non-empty line when every line is
 * one. Empty when stderr says nothing.
 */
function firstComplaint(stderr: string): string {
	const lines = stderr
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	return lines.find((line) => !BARE_HOSTNAME_RE.test(line)) ?? lines[0] ?? "";
}

/**
 * GitHub readiness as the tracker's GitHub backend needs it: `gh` answers
 * `--version`, at or above the tracker's floor, then `gh auth status` exits
 * 0. Both probes are bounded, because `gh auth status` contacts the API. The
 * tracker module loads here and not at the top of the file: every session
 * loads the doctor, and the tracker stack sits on no other startup path.
 * The backend is optional, so every fault is a warn.
 */
async function githubCheck(): Promise<CheckResult> {
	const { UPGRADE_MESSAGE, belowFloor, ghVersion, GH_AUTH_MESSAGE, GH_NOT_FOUND_MESSAGE } =
		await import("../tracker/github.ts");
	const version = await runChild("gh", ["--version"], { timeoutMs: GH_TIMEOUT_MS });
	// A killed child leaves no error behind; a child that never started does.
	if (version.status === null) {
		const detail =
			version.error === undefined
				? `gh did not answer within ${GH_TIMEOUT_MS / 1000} s`
				: GH_NOT_FOUND_MESSAGE;
		return { name: "github", status: "warn", detail };
	}
	if (belowFloor(version.stdout)) {
		return {
			name: "github",
			status: "warn",
			detail: `gh ${ghVersion(version.stdout) || "unknown"}: ${UPGRADE_MESSAGE}`,
		};
	}
	const auth = await runChild("gh", ["auth", "status"], { timeoutMs: GH_TIMEOUT_MS });
	if (auth.status === 0) {
		return {
			name: "github",
			status: "ok",
			detail: `gh ${ghVersion(version.stdout)}, authenticated`,
		};
	}
	const complaint = firstComplaint(auth.stderr);
	return {
		name: "github",
		status: "warn",
		detail:
			complaint === ""
				? `not authenticated: set GH_TOKEN or ${GH_AUTH_MESSAGE}`
				: `not authenticated: set GH_TOKEN or ${GH_AUTH_MESSAGE}; gh: ${complaint}`,
	};
}

function torusStateCheck(): CheckResult {
	const probe = path.join(torusHome(), ".doctor-probe");
	try {
		appendFileSync(probe, "x\n");
		rmSync(probe);
		return { name: "torus state", status: "ok", detail: `${torusHome()} writable` };
	} catch (err) {
		return {
			name: "torus state",
			status: "fail",
			detail: `${torusHome()} not writable: ${String(err)}`,
		};
	}
}

/**
 * Run every health check. The computations are independent, so they run
 * concurrently (the child spawns overlap via runProbe and runChild); results
 * are assembled in the same order the synchronous version produced them,
 * keeping the report byte-identical.
 */
export async function runDoctorChecks(
	repoRoot: string,
	engineBin: string,
	pinnedVersion: string,
): Promise<CheckResult[]> {
	const agentDir = process.env["PI_CODING_AGENT_DIR"] ?? path.join(homedir(), ".pi", "agent");
	const checks = await Promise.all([
		torusVersionCheck(pinnedVersion),
		engineCheck(engineBin, pinnedVersion),
		providerAuthCheck(agentDir),
		defaultProviderCheck(agentDir),
		mcpCheck(repoRoot),
		lspCheck(),
		astGrepCheck(),
		toolchainCheck(),
		tmuxCheck(),
		gitIdentityCheck(repoRoot),
		githubCheck(),
		torusStateCheck(),
		sandboxCheck(),
		platformCheck(),
	]);
	return checks;
}

export function registerDoctor(pi: ExtensionAPI): void {
	pi.registerCommand("doctor", {
		description:
			"Health-check torus: engine pin, auth, MCP, LSP, ast-grep, toolchain, tmux, git, GitHub, state dirs",
		handler: async (_args, ctx) => {
			const { resolveEngineBin } = await import("../engine-child.ts");
			const { repoRoot } = await import("../registry.ts");
			const pkg = JSON.parse(readFileSync(path.join(repoRoot(), "package.json"), "utf8")) as {
				dependencies?: Record<string, string>;
				devDependencies?: Record<string, string>;
			};
			const pinned =
				pkg.dependencies?.["@earendil-works/pi-coding-agent"] ??
				pkg.devDependencies?.["@earendil-works/pi-coding-agent"] ??
				"";
			const report = formatDoctorReport(
				await runDoctorChecks(repoRoot(), resolveEngineBin(), pinned),
			);
			ctx.ui.notify(report, "info");
		},
	});
}

export default function doctorExtension(pi: ExtensionAPI): void {
	if (!gateExtension("doctor", PLATFORM_SUPPORT)) return;
	registerDoctor(pi);
}
