/**
 * torus — /setup.
 *
 * One command answering "is this repository ready for the torus workflow?":
 * the work tree, the tracker backend and the pointer agents read first, gh,
 * the AGENTS.md reference to that pointer, the scope bar, the project files,
 * the LSP config, and the automode rules. Each line that is not ok names the
 * act that fixes it and who owns it: the command itself, the running session,
 * or the person at the keyboard.
 *
 * The checks only read. Every file resolves against the work-tree root, so a
 * session opened in a subdirectory reports the repository; outside a work
 * tree the report is the one line that says so.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadAutomodeRules } from "../automode/config.ts";
import { type CheckResult, formatCheckReport } from "../checks.ts";
import { runChild } from "../child-run.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { resolveTrackerConfig, type TrackerConfig } from "../tracker/config.ts";
import { TrackerError } from "../tracker/errors.ts";
import { GH_FLOOR, probeGh } from "../tracker/github.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	deps: [
		{ name: "git", required: false, note: "work tree check" },
		{ name: "gh", required: false, note: "GitHub backend" },
	],
};

const TRACKER_REFERENCE = "@docs/agents/tracker.md";

/** Variables a git hook or a worktree session leaves behind that would redirect the lookup to another repository. */
const GIT_REDIRECTS = ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"] as const;

function gitEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const name of GIT_REDIRECTS) delete env[name];
	return env;
}

/**
 * The work-tree root of `cwd`, or null outside a work tree: git answers
 * `rev-parse --show-toplevel` with a non-zero status, no status at all, or
 * nothing.
 */
export async function workTreeRoot(cwd: string): Promise<string | null> {
	const run = await runChild("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
		env: gitEnv(),
	});
	const root = run.stdout.trim();
	return run.status === 0 && root !== "" ? root : null;
}

/**
 * The bytes that make `agentsText` reference the tracker pointer, or null
 * when the reference already stands on its own line. A mention inside a
 * sentence does not count. Nothing lands on the text's last line: a text
 * without a trailing newline gets one first, and a text that ends with one
 * gets no blank line.
 */
export function addTrackerReference(agentsText: string): string | null {
	if (agentsText.split("\n").includes(TRACKER_REFERENCE)) return null;
	return agentsText.endsWith("\n") ? `${TRACKER_REFERENCE}\n` : `\n${TRACKER_REFERENCE}\n`;
}

/** Every setup check for the session's `cwd`, in report order. */
export async function collectSetupChecks(cwd: string): Promise<CheckResult[]> {
	return setupChecks(await workTreeRoot(cwd));
}

/** The checks of one work-tree root; outside a work tree the `repository` fail is the only line. */
function setupChecks(root: string | null): CheckResult[] {
	if (root === null) {
		return [
			{ name: "repository", status: "fail", detail: "not a git repository: /setup configures one" },
		];
	}
	const checks: CheckResult[] = [
		{ name: "repository", status: "ok", detail: `work tree ${path.basename(root)} at ${root}` },
	];
	const { check: trackerLine, config: tracker } = trackerCheck(root);
	const off = tracker?.kind === "off";
	checks.push(trackerLine, pointerCheck(root, off));
	if (tracker?.kind === "github") checks.push(ghCheck());
	checks.push(
		agentsCheck(root, off),
		scopeBarCheck(root),
		projectFilesCheck(root),
		lspConfigCheck(root),
		automodeRulesCheck(),
	);
	return checks;
}

/** The `tracker` line, and the backend it resolved to: the one `tracker init` reads for the same root. */
function trackerCheck(root: string): { check: CheckResult; config: TrackerConfig | null } {
	const warnings: string[] = [];
	let config: TrackerConfig;
	try {
		config = resolveTrackerConfig({ cwd: root, stderr: (line) => warnings.push(line) });
	} catch (error) {
		return { check: trackerFailure(error), config: null };
	}
	const backend = backendDetail(config);
	const detail = warnings.length === 0 ? backend : `${backend}; ${warnings.join("; ")}`;
	return { check: { name: "tracker", status: "ok", detail }, config };
}

function backendDetail(config: TrackerConfig): string {
	if (config.kind === "local") return "local (no GitHub remote; tickets live under .torus/issues/)";
	if (config.kind === "off") return "off (tracker.kind is off)";
	// resolveKind pairs github with a repository or refuses, so the bare kind never prints.
	return config.repo === null ? "github" : `github (${config.repo})`;
}

/** The kind `TrackerError` quotes when it refuses an unknown `tracker.kind`: `unknown tracker kind "<raw>": ...`. */
const UNKNOWN_KIND = /^unknown tracker kind "([^"]*)"/;

/**
 * The `tracker` fail for a configuration `tracker init` would refuse too:
 * exit 3 (github forced without a GitHub origin) and exit 2 (an unknown
 * kind) each keep their own next step. Both refuse a setting, so the person
 * at the keyboard owns the fix.
 */
function trackerFailure(error: unknown): CheckResult {
	if (!(error instanceof TrackerError)) throw error;
	if (error.exitCode === 3) {
		return {
			name: "tracker",
			status: "fail",
			detail: "tracker.kind is github but origin is not GitHub",
			next: "point origin at GitHub or set tracker.kind to local",
			owner: "you",
		};
	}
	const kind = UNKNOWN_KIND.exec(error.message);
	if (error.exitCode !== 2 || kind === null) throw error;
	return {
		name: "tracker",
		status: "fail",
		detail: `tracker.kind ${kind[1]} is not github, local, or off`,
		next: "set tracker.kind to github, local, or off",
		owner: "you",
	};
}

function pointerCheck(root: string, off: boolean): CheckResult {
	if (off) return { name: "tracker pointer", status: "ok", detail: "off: no pointer needed" };
	if (existsSync(path.join(root, "docs", "agents", "tracker.md"))) {
		return { name: "tracker pointer", status: "ok", detail: "docs/agents/tracker.md present" };
	}
	return {
		name: "tracker pointer",
		status: "fail",
		detail: "missing: agents find no backend or vocabulary",
		next: "run tracker init",
		owner: "command",
	};
}

function ghCheck(): CheckResult {
	const probe = probeGh();
	// The version is null when gh's version line does not parse, which probeGh reports as old.
	const version = probe.version ?? "unknown";
	switch (probe.state) {
		case "missing":
			return {
				name: "gh",
				status: "fail",
				detail: "gh is not on PATH",
				next: "install gh",
				owner: "you",
			};
		case "old":
			return {
				name: "gh",
				status: "fail",
				detail: `gh ${version} is older than ${GH_FLOOR}`,
				next: "upgrade gh",
				owner: "you",
			};
		case "unauthenticated":
			return {
				name: "gh",
				status: "fail",
				detail: "gh is not authenticated",
				next: "run gh auth login",
				owner: "you",
			};
		default:
			return { name: "gh", status: "ok", detail: `gh ${version}, authenticated` };
	}
}

function agentsCheck(root: string, off: boolean): CheckResult {
	if (off) return { name: "AGENTS.md", status: "ok", detail: "off: nothing to reference" };
	const file = path.join(root, "AGENTS.md");
	if (!existsSync(file)) {
		return {
			name: "AGENTS.md",
			status: "fail",
			detail: "missing: sessions load no repository instructions",
			next: "create AGENTS.md with the agents-md skill",
			owner: "session",
		};
	}
	if (addTrackerReference(readFileSync(file, "utf8")) === null) {
		return { name: "AGENTS.md", status: "ok", detail: `references ${TRACKER_REFERENCE}` };
	}
	return {
		name: "AGENTS.md",
		status: "warn",
		detail: `present, without the ${TRACKER_REFERENCE} reference`,
		next: `append ${TRACKER_REFERENCE} to AGENTS.md`,
		owner: "command",
	};
}

function scopeBarCheck(root: string): CheckResult {
	if (existsSync(path.join(root, "docs", "SCOPE.md"))) {
		return { name: "scope bar", status: "ok", detail: "docs/SCOPE.md present" };
	}
	return {
		name: "scope bar",
		status: "warn",
		detail: "missing: issue triage falls back to the README's scope",
		next: "draft docs/SCOPE.md",
		owner: "command",
	};
}

/** The regular files directly under `docs/adr/`; 0 when the directory is absent. */
function adrCount(root: string): number {
	try {
		return readdirSync(path.join(root, "docs", "adr"), { withFileTypes: true }).filter((entry) =>
			entry.isFile(),
		).length;
	} catch {
		return 0;
	}
}

/** Always ok: a repository that carries none of the three is in a valid state, and the line says which are there. */
function projectFilesCheck(root: string): CheckResult {
	const present = (file: string) => existsSync(path.join(root, file));
	const detail = [
		present("GLOSSARY.md") ? "GLOSSARY.md present" : "GLOSSARY.md absent",
		`${adrCount(root)} ADRs`,
		present(path.join(".torus", "config.json"))
			? ".torus/config.json present"
			: ".torus/config.json absent",
	].join(", ");
	return { name: "project files", status: "ok", detail };
}

function lspConfigCheck(root: string): CheckResult {
	if (existsSync(path.join(root, ".pi", "lsp-client.json"))) {
		return { name: "lsp config", status: "ok", detail: ".pi/lsp-client.json present" };
	}
	return {
		name: "lsp config",
		status: "warn",
		detail: "absent",
		next: "run torus-lsp-setup",
		owner: "session",
	};
}

function automodeRulesCheck(): CheckResult {
	const { rules, warnings, source } = loadAutomodeRules();
	const [first] = warnings;
	if (first !== undefined) {
		return {
			name: "automode rules",
			status: "warn",
			detail: first,
			next: "fix the user config",
			owner: "you",
		};
	}
	if (source === "default") {
		return {
			name: "automode rules",
			status: "warn",
			detail: "no automode rules",
			next: "run /automode setup",
			owner: "session",
		};
	}
	const count = Object.values(rules).reduce(
		(total, value) => total + (Array.isArray(value) ? value.length : 0),
		0,
	);
	return { name: "automode rules", status: "ok", detail: `${count} rules in the user config` };
}

export function registerSetup(pi: ExtensionAPI): void {
	pi.registerCommand("setup", {
		description:
			"Check repository readiness for the torus workflow: tracker, gh, AGENTS.md, scope bar, project files, LSP, automode",
		handler: async (_args, ctx) => {
			const root = await workTreeRoot(ctx.cwd);
			const report = formatCheckReport(
				`torus setup: ${path.basename(root ?? ctx.cwd)}`,
				setupChecks(root),
			);
			ctx.ui.notify(
				ctx.hasUI ? report : `${report}\nrerun in an interactive session to write`,
				"info",
			);
		},
	});
}

export default function setupExtension(pi: ExtensionAPI): void {
	if (!gateExtension("setup", PLATFORM_SUPPORT)) return;
	registerSetup(pi);
}
