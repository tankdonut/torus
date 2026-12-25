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
 * tree the report is the one line that says so. The writes belong to the
 * interactive flow alone, each behind the dialog option that names it.
 */

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadAutomodeRules } from "../automode-policy/config.ts";
import { type CheckResult, formatCheckReport } from "../checks.ts";
import { runChild } from "../child-run.ts";
import { loadConfigFile, writeSection } from "../config/loader.ts";
import { hasCode, hasSymlinkInPath, isInside } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { emitTorusCustom } from "../registry.ts";
import type { TrackerConfig } from "../tracker/config.ts";
import type { GhProbe, RunGhResult } from "../tracker/github.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	deps: [
		{ name: "git", required: false, note: "work tree check" },
		{ name: "gh", required: false, note: "GitHub backend" },
	],
};

const TRACKER_REFERENCE = "@docs/agents/tracker.md";

/**
 * The default pull request template `/setup` offers: the `git-ops` PR Mode
 * shape, so the repository's template and the agent's fallback body agree.
 */
export const PR_TEMPLATE_PATH = ".github/PULL_REQUEST_TEMPLATE.md";
export const PR_TEMPLATE_BODY = [
	"## Summary",
	"",
	"<the smallest view that makes the change clear: a call tree, a file tree, a diff sketch, or two sentences>",
	"",
	"## Evidence",
	"",
	"- Before: <what a reader saw, or which command failed and what it printed>",
	"- After: <the same command's output with the change applied>",
	"",
	"## Merge danger",
	"",
	"- Door: <one-way or two-way; destructive or hard to reverse is one-way>",
	"- Blast radius: <one phrase: what else this change can affect>",
	"",
].join("\n");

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

/** The scope bar as a first draft: the heading, a blank line, and the paragraph as the person gave it. */
export function scopeDraft(paragraph: string): string {
	return `# Scope\n\n${paragraph}`;
}

/** The checks of the session's `cwd`, in report order: one fresh collect, facts resolved for the call. */
export async function collectSetupChecks(cwd: string): Promise<CheckResult[]> {
	return (await openState(await workTreeRoot(cwd), cwd)).state.checks;
}

/**
 * The process facts behind the checks, resolved once per `/setup` run: the
 * tracker resolution, and for the github backend the gh probe. The dialog's
 * file writes cannot move them, so a re-collection after a write rebuilds
 * the checks from the cached facts instead of re-probing gh — only the
 * artifact-location write moves what the tracker resolution read, and it
 * refreshes that half in place.
 */
interface SetupFacts {
	tracker: {
		check: CheckResult;
		config: TrackerConfig | null;
		locationsAtDefaults: boolean;
	};
	/** Null when the backend is not github. */
	gh: GhProbe | null;
}

/** The state where no write has a root: the one `repository` fail, and no dialog options beyond Done. */
function refusedState(detail: string): SetupState {
	return {
		checks: [{ name: "repository", status: "fail", detail }],
		trackerOff: false,
		locationsAtDefaults: false,
	};
}

/** The refusal line for a resolved work-tree root that is not the session's writable checkout, else null. */
function refusalDetail(root: string, cwd: string): string | null {
	if (!sessionInside(root, cwd)) {
		return "work-tree root rejected: the session's directory is outside the work tree — /setup writes only inside the checkout";
	}
	if (!existsSync(path.join(root, ".git"))) {
		return "work-tree root rejected: no .git entry at the work-tree root — /setup writes only inside the checkout";
	}
	return null;
}

/** The first view of the session: the refusal state when the work tree is missing or not the session's, else the checks over freshly resolved facts. */
async function openState(
	root: string | null,
	cwd: string,
): Promise<{ facts: SetupFacts | null; state: SetupState }> {
	if (root === null) {
		return { facts: null, state: refusedState("not a git repository: /setup configures one") };
	}
	const refused = refusalDetail(root, cwd);
	if (refused !== null) return { facts: null, state: refusedState(refused) };
	const facts = await resolveSetupFacts(root);
	return { facts, state: await stateFromFacts(root, facts) };
}

/** The facts of one run, paid for once: the tracker resolution, and for the github backend the gh probe through the async runner. */
async function resolveSetupFacts(root: string): Promise<SetupFacts> {
	const tracker = await trackerCheck(root);
	const gh = tracker.config?.kind === "github" ? await ghProbe() : null;
	return { tracker, gh };
}

/** The gh probe resolved on close: the engine event loop — the TUI, the streaming — never waits on gh. */
async function ghProbe(): Promise<GhProbe> {
	const { probeGhAsync } = await import("../tracker/github.ts");
	return probeGhAsync(runGhAsync);
}

/** The setup path's gh runner: the same result shape as the tracker's sync default, spawned through runChild. */
async function runGhAsync(args: string[]): Promise<RunGhResult> {
	const run = await runChild("gh", args);
	return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** The checks of one resolved work-tree root, from the run's facts: the file checks re-read, the tracker and gh results are reused. */
async function stateFromFacts(root: string, facts: SetupFacts): Promise<SetupState> {
	const checks: CheckResult[] = [
		{ name: "repository", status: "ok", detail: `work tree ${path.basename(root)} at ${root}` },
	];
	const { check: trackerLine, config: tracker, locationsAtDefaults } = facts.tracker;
	const off = tracker?.kind === "off";
	checks.push(trackerLine, pointerCheck(root, off));
	if (tracker?.kind === "github") checks.push(await ghCheck(facts.gh), prTemplateCheck(root));
	checks.push(
		agentsCheck(root, off),
		scopeBarCheck(root),
		projectFilesCheck(root),
		lspConfigCheck(root),
		automodeRulesCheck(),
	);
	return { checks, trackerOff: off, locationsAtDefaults };
}

/** Re-resolve the tracker half of the facts in place, after the artifact-location write moved the config paths the resolution reads: `locationsAtDefaults` and the detail line follow the config again. The gh probe is reused — a path write cannot move it. */
async function refreshTrackerFacts(root: string, facts: SetupFacts): Promise<void> {
	facts.tracker = await trackerCheck(root);
	facts.gh = facts.tracker.config?.kind === "github" ? (facts.gh ?? (await ghProbe())) : null;
}

/** What the dialog works from: the lines of the report, and the facts behind them that the options need. */
interface SetupState {
	checks: CheckResult[];
	/** True when `tracker.kind` is off and `tracker init` has nothing to do. False outside a work tree, where nothing is offered. */
	trackerOff: boolean;
	/** True while both location knobs resolve to their defaults, so the dialog still offers to set them. */
	locationsAtDefaults: boolean;
}

/**
 * True when the session's directory is the work-tree root or lies under it,
 * symlinks resolved. `isInside` answers for a file, probing its parent chain,
 * so the directory rides in as the parent of a child path: the probe need not
 * exist, the check resolves the directory itself.
 */
function sessionInside(root: string, cwd: string): boolean {
	return isInside(root, path.join(cwd, "torus"));
}

/**
 * The `tracker` line, and the backend it resolved to: the one `tracker init`
 * reads for the same root. The tracker modules load here and not at the top
 * of the file: every lead session loads this module, and the tracker stack
 * sits on no other startup path.
 */
async function trackerCheck(root: string): Promise<{
	check: CheckResult;
	config: TrackerConfig | null;
	locationsAtDefaults: boolean;
}> {
	const { DEFAULT_ISSUES_PATH, DEFAULT_INITIATIVES_PATH, resolveTrackerConfig } = await import(
		"../tracker/config.ts"
	);
	const warnings: string[] = [];
	let config: TrackerConfig;
	try {
		config = resolveTrackerConfig({ cwd: root, stderr: (line) => warnings.push(line) });
	} catch (error) {
		return { check: await trackerFailure(error), config: null, locationsAtDefaults: false };
	}
	const backend = backendDetail(config);
	const detail = warnings.length === 0 ? backend : `${backend}; ${warnings.join("; ")}`;
	return {
		check: { name: "tracker", status: "ok", detail },
		config,
		locationsAtDefaults:
			config.issuesPath === DEFAULT_ISSUES_PATH &&
			config.initiativesPath === DEFAULT_INITIATIVES_PATH,
	};
}

function backendDetail(config: TrackerConfig): string {
	if (config.kind === "local") return "local (no GitHub remote; tickets live under docs/issues/)";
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
async function trackerFailure(error: unknown): Promise<CheckResult> {
	const { TrackerError } = await import("../tracker/errors.ts");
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

/**
 * The `gh` line from the run's cached probe: the spawns already resolved, so
 * this only maps the result. A null probe reads as missing — the github
 * gate above excludes it, and a probe without a version parse is `old`
 * inside the probe itself. The constants ride the dynamic import: the
 * tracker stack stays off every session's startup path.
 */
async function ghCheck(probe: GhProbe | null): Promise<CheckResult> {
	const { GH_FLOOR, GH_AUTH_MESSAGE } = await import("../tracker/github.ts");
	if (probe === null) {
		return {
			name: "gh",
			status: "fail",
			detail: "gh is not on PATH",
			next: "install gh",
			owner: "you",
		};
	}
	// The version is null when gh's version line does not parse, which the probe reports as old.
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
				next: GH_AUTH_MESSAGE,
				owner: "you",
			};
		default:
			return { name: "gh", status: "ok", detail: `gh ${version}, authenticated` };
	}
}

/** The `pr template` line, github backend only: pull requests happen where the tracker's backend does. */
function prTemplateCheck(root: string): CheckResult {
	if (existsSync(path.join(root, PR_TEMPLATE_PATH))) {
		return { name: "pr template", status: "ok", detail: `${PR_TEMPLATE_PATH} present` };
	}
	return {
		name: "pr template",
		status: "warn",
		detail: "missing: pull request bodies fall back to the agent's shape",
		next: "create the default PR template",
		owner: "command",
	};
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

const SETUP_TITLE = "torus setup: choose what to do";
const INIT_WRITE = "run tracker init";
const REFERENCE_WRITE = `add ${TRACKER_REFERENCE} to AGENTS.md`;
const TEMPLATE_WRITE = "create the default PR template";
const DRAFT_SCOPE = "Draft docs/SCOPE.md";
const LOCATIONS = "Set the artifact locations";
const LOCATIONS_TITLE = "torus setup: the two artifact locations";
const CUSTOM_LOCATIONS = "Set custom paths";
const HAND_OFF = "Hand the rest to the session";
const DONE = "Done";

function checkNamed(checks: CheckResult[], name: string): CheckResult | undefined {
	return checks.find((check) => check.name === name);
}

/** True when the report carries the named check and the check is not ok. */
function notOk(checks: CheckResult[], name: string): boolean {
	const check = checkNamed(checks, name);
	return check !== undefined && check.status !== "ok";
}

/**
 * The writes `Apply` names, in the order it runs them: `tracker init`
 * whenever the tracker is not off (it is idempotent), and the AGENTS.md
 * reference while that check warns, whether or not the pointer exists yet,
 * so one confirmation covers both. None while every command-owned check is
 * ok, and with the tracker off and only the scope bar left there is nothing
 * to run either.
 */
function applyWrites(checks: CheckResult[], trackerOff: boolean): string[] {
	if (!checks.some((check) => check.owner === "command" && check.status !== "ok")) return [];
	const writes: string[] = [];
	if (!trackerOff) writes.push(INIT_WRITE);
	if (checkNamed(checks, "AGENTS.md")?.status === "warn") writes.push(REFERENCE_WRITE);
	if (checkNamed(checks, "pr template")?.status === "warn") writes.push(TEMPLATE_WRITE);
	return writes;
}

/** The options of the dialog, in order, each only while it applies. The artifact locations ride along whenever the tracker is not off. */
function setupOptions(
	checks: CheckResult[],
	writes: string[],
	trackerOff: boolean,
	locationsAtDefaults: boolean,
): string[] {
	const options: string[] = [];
	if (writes.length > 0) options.push(`Apply: ${writes.join(", ")}`);
	if (notOk(checks, "scope bar")) options.push(DRAFT_SCOPE);
	if (!trackerOff && locationsAtDefaults) options.push(LOCATIONS);
	if (checks.some((check) => check.owner === "session" && check.status !== "ok")) {
		options.push(HAND_OFF);
	}
	options.push(DONE);
	return options;
}

/** The report as one notification: a warning while a check fails, information otherwise. */
function notifyReport(ctx: ExtensionContext, subject: string, state: SetupState): void {
	const failed = state.checks.some((check) => check.status === "fail");
	ctx.ui.notify(formatCheckReport(subject, state.checks), failed ? "warning" : "info");
}

/**
 * `/setup`: the report, then in an interactive session one dialog at a
 * time until the person is done. A headless session gets the report and
 * the rerun hint, and nothing is written. Outside a work tree the report
 * is the one line that says so.
 */
export async function runSetupCommand(ctx: ExtensionContext): Promise<void> {
	const root = await workTreeRoot(ctx.cwd);
	const name = path.basename(root ?? ctx.cwd);
	const subject = `torus setup: ${name}`;
	const opened = await openState(root, ctx.cwd);
	const { facts } = opened;
	let state = opened.state;
	if (!ctx.hasUI) {
		ctx.ui.notify(
			`${formatCheckReport(subject, state.checks)}\nrerun in an interactive session to write`,
			"info",
		);
		return;
	}
	notifyReport(ctx, subject, state);
	// The facts are null exactly where the repository check fails: outside a
	// work tree, or where the root is not the session's earned work tree. The
	// null guard narrows the root for the writes below.
	if (root === null || facts === null) return;
	for (;;) {
		const writes = applyWrites(state.checks, state.trackerOff);
		const choice = await ctx.ui.select(
			SETUP_TITLE,
			setupOptions(state.checks, writes, state.trackerOff, state.locationsAtDefaults),
		);
		if (choice === undefined || choice === DONE) return;
		if (choice === HAND_OFF) {
			handOff(ctx, state.checks);
			return;
		}
		let written: boolean;
		if (choice === DRAFT_SCOPE) {
			written = await draftScope(ctx, root, name);
		} else if (choice === LOCATIONS) {
			written = await askLocations(ctx);
			// The location write moves what the tracker resolution read; the probe stays cached.
			if (written) await refreshTrackerFacts(root, facts);
		} else {
			// Anything else is the Apply option, which named exactly these writes.
			if (writes.includes(INIT_WRITE)) await runTrackerInit(ctx, root);
			if (writes.includes(REFERENCE_WRITE)) addReference(ctx, root, state.trackerOff);
			if (writes.includes(TEMPLATE_WRITE)) createPrTemplate(ctx, root);
			written = true;
		}
		if (!written) continue;
		state = await stateFromFacts(root, facts);
		notifyReport(ctx, subject, state);
	}
}

/**
 * `tracker init` for the work-tree root, in-process: the labels are ensured
 * and the pointer written where the repository lacks it. The lines it
 * prints come back as one notification. Exit 3 is a refusal (gh is unusable,
 * or the GitHub backend has no GitHub origin); a refusal and any other
 * failure come back as an error carrying what `init` said on stderr.
 */
async function runTrackerInit(ctx: ExtensionContext, root: string): Promise<void> {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const { main } = await import("../tracker/cli.ts");
	const status = await main(["init", "--cwd", root], {
		cwd: ctx.cwd,
		stdout: (line) => stdout.push(line),
		stderr: (line) => stderr.push(line),
	});
	if (status === 0) {
		const lines = stdout
			.join("")
			.split("\n")
			.filter((line) => line !== "");
		ctx.ui.notify(`tracker init: ${lines.join("; ")}`, "info");
	} else if (status === 3) {
		ctx.ui.notify(`tracker init refused (exit 3): ${stderr.join("").trimEnd()}`, "error");
	} else {
		ctx.ui.notify(`tracker init failed (${status}): ${stderr.join("").trimEnd()}`, "error");
	}
}

/** The errno when Node set one, else the message, else the value itself. */
function errorText(error: unknown): string {
	if (error instanceof Error) return "code" in error ? String(error.code) : error.message;
	return String(error);
}

/**
 * The AGENTS.md reference to the pointer, appended as `addTrackerReference`
 * spells it: existing content stays byte-identical and no blank line is
 * added. Without the pointer the reference would lead agents to a file
 * that is not there, so it is skipped. A symbolic link anywhere on the
 * destination, a destination outside the work tree, and a failed read or
 * append are refused at the dialog, and nothing is written.
 */
function addReference(ctx: ExtensionContext, root: string, trackerOff: boolean): void {
	if (pointerCheck(root, trackerOff).status !== "ok") {
		ctx.ui.notify("AGENTS.md: reference skipped, no tracker pointer", "warning");
		return;
	}
	const file = path.join(root, "AGENTS.md");
	if (hasSymlinkInPath(file)) {
		ctx.ui.notify("setup: AGENTS.md is a symbolic link — refused", "warning");
		return;
	}
	if (!isInside(root, file)) {
		ctx.ui.notify("setup: AGENTS.md could not be written: outside the work tree", "warning");
		return;
	}
	try {
		const bytes = addTrackerReference(readFileSync(file, "utf8"));
		if (bytes !== null) appendFileSync(file, bytes);
	} catch (error) {
		ctx.ui.notify(`setup: AGENTS.md could not be written: ${errorText(error)}`, "warning");
		return;
	}
	ctx.ui.notify("AGENTS.md: reference added", "info");
}

/**
 * The default pull request template, written under `wx` from
 * `PR_TEMPLATE_BODY`: an existing template stays byte-identical, since the
 * repository's own shape outranks the default. A symbolic link anywhere on
 * the destination and a destination outside the work tree are refused at
 * the dialog, and nothing is written.
 */
function createPrTemplate(ctx: ExtensionContext, root: string): void {
	const file = path.join(root, ".github", "PULL_REQUEST_TEMPLATE.md");
	if (hasSymlinkInPath(file)) {
		ctx.ui.notify(
			"setup: .github/PULL_REQUEST_TEMPLATE.md is a symbolic link — refused",
			"warning",
		);
		return;
	}
	if (!isInside(root, file)) {
		ctx.ui.notify(
			"setup: .github/PULL_REQUEST_TEMPLATE.md could not be written: outside the work tree",
			"warning",
		);
		return;
	}
	try {
		mkdirSync(path.dirname(file), { recursive: true });
	} catch (error) {
		// .github cannot become a directory (it is a regular file).
		if (!hasCode(error, "EEXIST")) {
			ctx.ui.notify(
				`setup: .github/PULL_REQUEST_TEMPLATE.md could not be written: ${errorText(error)}`,
				"warning",
			);
			return;
		}
	}
	try {
		writeFileSync(file, PR_TEMPLATE_BODY, { flag: "wx" });
	} catch (error) {
		// Only the template itself can already be there: the directory exists.
		if (!hasCode(error, "EEXIST")) {
			ctx.ui.notify(
				`setup: .github/PULL_REQUEST_TEMPLATE.md could not be written: ${errorText(error)}`,
				"warning",
			);
			return;
		}
		ctx.ui.notify(".github/PULL_REQUEST_TEMPLATE.md exists; left as it is", "info");
		return;
	}
	ctx.ui.notify(".github/PULL_REQUEST_TEMPLATE.md written", "info");
}

/**
 * `Draft docs/SCOPE.md`: one paragraph from the person, shown in the
 * editor as the draft it becomes, then the edited text is written once,
 * under the `wx` flag, so a file that is already there stays as it is.
 * A symbolic link anywhere on the destination, a destination outside the
 * work tree, and any write failure but an existing file are refused at
 * the dialog with nothing written. True when the file was written.
 */
async function draftScope(ctx: ExtensionContext, root: string, name: string): Promise<boolean> {
	const paragraph = await ctx.ui.input(
		`Scope: one paragraph on what ${name} does and does not accept`,
	);
	if (paragraph === undefined || paragraph.trim() === "") {
		ctx.ui.notify("nothing written", "info");
		return false;
	}
	const text = await ctx.ui.editor(
		"docs/SCOPE.md: edit before it is written",
		scopeDraft(paragraph),
	);
	if (text === undefined || text.trim() === "") {
		ctx.ui.notify("nothing written", "info");
		return false;
	}
	const file = path.join(root, "docs", "SCOPE.md");
	if (hasSymlinkInPath(file)) {
		ctx.ui.notify("setup: docs/SCOPE.md is a symbolic link — refused", "warning");
		return false;
	}
	if (!isInside(root, file)) {
		ctx.ui.notify("setup: docs/SCOPE.md could not be written: outside the work tree", "warning");
		return false;
	}
	try {
		mkdirSync(path.dirname(file), { recursive: true });
	} catch (error) {
		// docs cannot become a directory (it is a regular file).
		if (!hasCode(error, "EEXIST")) {
			ctx.ui.notify(`setup: docs/SCOPE.md could not be written: ${errorText(error)}`, "warning");
			return false;
		}
		ctx.ui.notify("nothing written", "info");
		return false;
	}
	try {
		writeFileSync(file, text, { flag: "wx" });
	} catch (error) {
		// Only the scope bar itself can already be there: the directory exists.
		// Any other write error (a full disk, a read-only tree) is reported at
		// the dialog, and the flow returns to it.
		if (!hasCode(error, "EEXIST")) {
			ctx.ui.notify(`setup: docs/SCOPE.md could not be written: ${errorText(error)}`, "warning");
			return false;
		}
		ctx.ui.notify("docs/SCOPE.md exists; left as it is", "info");
		return false;
	}
	ctx.ui.notify("docs/SCOPE.md written", "info");
	return true;
}

/**
 * `Set the artifact locations`: one select with the defaults first (the
 * keep-defaults option leads), then, for custom paths, one input per knob.
 * An empty answer keeps that knob's default, and a path the config layer
 * refuses (absolute, or a `..` component) is refused at the dialog before
 * either knob is written, so a bad second answer leaves nothing behind. The
 * answers persist as `tracker.issuesPath` and `initiatives.path` in the user
 * config, merged over the sections already there. True when a knob was
 * written.
 */
async function askLocations(ctx: ExtensionContext): Promise<boolean> {
	const {
		DEFAULT_ISSUES_PATH,
		DEFAULT_INITIATIVES_PATH,
		resolveStorePath,
		resolveInitiativesPath,
	} = await import("../tracker/config.ts");
	const choice = await ctx.ui.select(LOCATIONS_TITLE, [
		`Keep the defaults (store ${DEFAULT_ISSUES_PATH}, initiatives ${DEFAULT_INITIATIVES_PATH})`,
		CUSTOM_LOCATIONS,
	]);
	if (choice === undefined || choice !== CUSTOM_LOCATIONS) return false;
	const storeRaw = await ctx.ui.input(
		`Tracker store path, repository-relative (default ${DEFAULT_ISSUES_PATH})`,
	);
	const initiativesRaw = await ctx.ui.input(
		`Initiatives path, repository-relative (default ${DEFAULT_INITIATIVES_PATH})`,
	);
	let store: string | undefined;
	let initiatives: string | undefined;
	try {
		store =
			storeRaw === undefined || storeRaw.trim() === "" ? undefined : resolveStorePath(storeRaw);
		initiatives =
			initiativesRaw === undefined || initiativesRaw.trim() === ""
				? undefined
				: resolveInitiativesPath(initiativesRaw);
	} catch (error) {
		ctx.ui.notify(
			`setup: ${error instanceof Error ? error.message : String(error)}; nothing written`,
			"warning",
		);
		return false;
	}
	if (store === undefined && initiatives === undefined) {
		ctx.ui.notify("nothing written", "info");
		return false;
	}
	const named: string[] = [];
	const failures: string[] = [];
	let file: string | null = null;
	if (store !== undefined) {
		named.push(`store ${store} (tracker.issuesPath)`);
		const result = setConfigKnob("tracker", "issuesPath", store);
		if (result.ok) file = result.path;
		else failures.push(`tracker.issuesPath: ${result.error}`);
	}
	if (initiatives !== undefined) {
		named.push(`initiatives ${initiatives} (initiatives.path)`);
		const result = setConfigKnob("initiatives", "path", initiatives);
		if (result.ok) file = result.path;
		else failures.push(`initiatives.path: ${result.error}`);
	}
	if (failures.length > 0) {
		ctx.ui.notify(`setup: ${failures.join("; ")}`, "warning");
	}
	if (file === null) return false;
	ctx.ui.notify(`${named.join("; ")} written to ${file}`, "info");
	return true;
}

/**
 * Merge one knob into the unified config file: the section's other keys
 * survive (`tracker.labels` above all), a missing section is created, and a
 * file that exists but cannot be parsed is refused by `writeSection` with
 * nothing written. The write lands in the user config; a project file is
 * never touched from here.
 */
function setConfigKnob(
	section: string,
	key: string,
	value: string,
): { ok: true; path: string } | { ok: false; error: string } {
	const existing = loadConfigFile().config[section];
	const holder =
		typeof existing === "object" && existing !== null && !Array.isArray(existing)
			? (existing as Record<string, unknown>)
			: {};
	return writeSection(section, { ...holder, [key]: value });
}

/**
 * `Hand the rest to the session`: one follow-up for the session to act on,
 * naming every line the session owns as `<name>: <next>` in report order.
 * Lines the command or the person owns never enter it. Without a live
 * session to receive it the message is dropped and the notification says so.
 */
function handOff(ctx: ExtensionContext, checks: CheckResult[]): void {
	const lines = checks.flatMap((check) =>
		check.owner === "session" && check.status !== "ok" && check.next !== undefined
			? [`- ${check.name}: ${check.next}`]
			: [],
	);
	const text = [
		"torus setup: these lines need the session",
		...lines,
		"Run the named skill or command for each, then ask me to rerun /setup.",
	].join("\n");
	const emitted = emitTorusCustom(
		{ customType: "torus-setup", content: [{ type: "text", text }], display: true },
		{ triggerTurn: true, deliverAs: "followUp" },
	);
	if (emitted) ctx.ui.notify(`handed ${lines.length} lines to the session`, "info");
	else ctx.ui.notify("hand-off dropped: no live session", "warning");
}

export function registerSetup(pi: ExtensionAPI): void {
	pi.registerCommand("setup", {
		description:
			"Check repository readiness for the torus workflow: tracker, gh, PR template, AGENTS.md, scope bar, project files, LSP, automode",
		handler: async (_args, ctx) => runSetupCommand(ctx),
	});
}

export default function setupExtension(pi: ExtensionAPI): void {
	if (!gateExtension("setup", PLATFORM_SUPPORT)) return;
	registerSetup(pi);
}
