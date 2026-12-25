/**
 * torus tracker — backend selection: GitHub through `gh`, or local markdown
 * under the configured store root (`<repo>/docs/issues/` by default).
 *
 * `tracker.kind` (env `TORUS_TRACKER` over user config over project config)
 * selects the backend, and an empty value detects it from the `origin`
 * remote. The module reads config and runs one read-only `git remote
 * get-url`; it imports no engine APIs, never exits the process, and sends
 * diagnostics through the injected stderr sink.
 */

import path from "node:path";
import { runChild } from "../child-run.ts";
import { knobString } from "../config/knobs.ts";
import { loadConfigFile, loadProjectConfig } from "../config/loader.ts";
import { TrackerError } from "./errors.ts";
import type { ResolvedLabels } from "./labels.ts";
import { resolveLabels } from "./labels.ts";

export interface TrackerConfig {
	kind: "github" | "local" | "off";
	/** `owner/repo` behind the GitHub `origin`; null for local and off. */
	repo: string | null;
	/** Store root of the local backend, repository-relative (`docs/issues` by default). */
	issuesPath: string;
	/** Repository-relative directory the initiative files live in (`docs/initiatives` by default). */
	initiativesPath: string;
	labels: ResolvedLabels;
}

export interface ResolveTrackerConfigInput {
	/** Working directory whose project config and git remote are read. */
	cwd: string;
	/** Diagnostic sink for config-load warnings and label fallbacks; each message is one unprefixed line. */
	stderr: (s: string) => void;
}

/**
 * `owner/repo` out of a GitHub origin URL. The authority is matched first
 * and must be GitHub's own host (case-insensitive); `owner/repo` is then read
 * from exactly what follows it. Two spellings:
 *
 *   URL:      <scheme>://[userinfo@]<host>[:<port>]/owner/repo
 *             The host is github.com or ssh.github.com (GitHub's port-443
 *             SSH endpoint). The userinfo may carry `@` (a password), so the
 *             last `@` before the host ends it.
 *   scp-like: [user@]github.com:owner/repo
 *             The user has no `/` or `:` (git splits this spelling at the
 *             first colon), and the host is github.com only.
 *
 * `owner` and `repo` contain none of `/`, `:`, `@`; the remainder carries an
 * optional `.git` suffix and trailing slash, and `repo` itself never ends in
 * `.git`. Anything else is not GitHub: github.com as a path segment on
 * another forge (`git@gitlab.com:mirror/github.com/acme/widgets.git`), a
 * look-alike host (`notgithub.com`, `github.com.evil.example`,
 * `hub.github.com`), extra path segments, or a missing repo.
 */
const GITHUB_ORIGIN =
	/^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?(?:github\.com|ssh\.github\.com)(?::\d+)?\/|(?:[^/:]*@)?github\.com:)([^/:@]+)\/([^/:@]+?)(?<!\.git)(?:\.git)?\/?$/i;

/** The local backend's store root when `tracker.issuesPath` is unset or empty. */
export const DEFAULT_ISSUES_PATH = "docs/issues";

/** The initiative directory when `initiatives.path` is unset or empty. */
export const DEFAULT_INITIATIVES_PATH = "docs/initiatives";

/**
 * A repository-relative store path out of one of the location knobs: empty
 * (or whitespace) keeps the default, and an absolute path or one with a `..`
 * component is refused with exit 2, as an unknown `tracker.kind` is — the
 * value would otherwise point the store outside the repository. Everything
 * else is taken verbatim, so `docs/issues` and `state/tickets` both hold.
 */
export function resolveRelativePath(
	defaultPath: string,
	knob: string,
	raw: string | undefined,
): string {
	const trimmed = (raw ?? "").trim();
	if (trimmed === "") return defaultPath;
	const refuse = (): TrackerError =>
		new TrackerError(
			`unknown ${knob} value ${JSON.stringify(raw)}: expected a repository-relative path without ".." components, or empty for the default ${defaultPath}`,
			2,
		);
	if (path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed)) throw refuse();
	if (trimmed.split(/[\\/]+/).includes("..")) throw refuse();
	return trimmed;
}

/** The store root out of a `tracker.issuesPath` value. */
export function resolveStorePath(raw: string | undefined): string {
	return resolveRelativePath(DEFAULT_ISSUES_PATH, "tracker.issuesPath", raw);
}

/** The initiative directory out of an `initiatives.path` value. */
export function resolveInitiativesPath(raw: string | undefined): string {
	return resolveRelativePath(DEFAULT_INITIATIVES_PATH, "initiatives.path", raw);
}

/** Variables a git hook or a worktree session leaves behind that would redirect the lookup to another repository. */
const GIT_REDIRECTS = ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"] as const;

function githubRepo(url: string): string | null {
	const match = GITHUB_ORIGIN.exec(url.trim());
	const [, owner, repo] = match ?? [];
	if (owner === undefined || repo === undefined) return null;
	return `${owner}/${repo}`;
}

function gitEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const name of GIT_REDIRECTS) delete env[name];
	return env;
}

/** The `origin` URL in `cwd`, or null when git cannot answer: no repo, no origin, no git binary, or no such directory. */
async function originUrl(cwd: string): Promise<string | null> {
	const run = await runChild("git", ["remote", "get-url", "origin"], { cwd, env: gitEnv() });
	if (run.error !== undefined || run.status !== 0) return null;
	return run.stdout.trim();
}

/** The kind and repo behind a `tracker.kind` value: empty detects from the `origin` remote. */
async function resolveKind(
	raw: string,
	cwd: string,
): Promise<Pick<TrackerConfig, "kind" | "repo">> {
	if (raw === "local" || raw === "off") return { kind: raw, repo: null };
	if (raw !== "" && raw !== "github") {
		throw new TrackerError(
			`unknown tracker kind "${raw}": expected github, local, or off, or empty to detect from the origin remote`,
			2,
		);
	}
	const origin = await originUrl(cwd);
	const repo = origin === null ? null : githubRepo(origin);
	if (repo !== null) return { kind: "github", repo };
	if (raw === "github") {
		throw new TrackerError(
			"kind is github but origin is not a GitHub remote; point origin at GitHub or set kind local",
			3,
		);
	}
	return { kind: "local", repo: null };
}

/**
 * Resolve the tracker backend for `cwd`: user and project config each load
 * once and feed both the kind knob and the label resolution, so their
 * warnings reach `stderr` before any refusal throws.
 */
export async function resolveTrackerConfig(
	input: ResolveTrackerConfigInput,
): Promise<TrackerConfig> {
	const user = loadConfigFile();
	const project = loadProjectConfig(input.cwd);
	for (const warning of [user.warning, project.warning]) {
		if (warning !== undefined) input.stderr(warning);
	}
	const raw = knobString("TORUS_TRACKER", "tracker", "kind", "", user.config, project.config);
	const { kind, repo } = await resolveKind(raw, input.cwd);
	// Both location knobs are config-only: an empty env name reads no
	// environment variable, so the resolution is user config over project
	// config over the default.
	const issuesPath = resolveStorePath(
		knobString("", "tracker", "issuesPath", "", user.config, project.config),
	);
	const initiativesPath = resolveInitiativesPath(
		knobString("", "initiatives", "path", "", user.config, project.config),
	);
	const labels = resolveLabels({ user: user.config, project: project.config, warn: input.stderr });
	return { kind, repo, issuesPath, initiativesPath, labels };
}
