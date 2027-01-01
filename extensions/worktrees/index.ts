/**
 * torus — worktree lifecycle tools.
 *
 * Isolated feature workspaces via git worktrees under ONE canonical root
 * outside the repo: ${TORUS_HOME:-~/.torus}/worktrees/--<repo>--/<branch>
 * (override with TORUS_WORKTREES_ROOT), where --<repo>-- is the canonical
 * project key of the repo root. Living outside the repo means no
 * accidental commits and no gitignore guard; `git worktree list` in the
 * main checkout still enumerates them wherever they live.
 *
 * Safety model ported from the managing-worktrees scripts: merge is
 * rebase → squash (one commit; ff opt-in) → tree-identity proof → only
 * then branch delete. Remove NEVER deletes the branch. Conflicts abort
 * cleanly with a structured error (never a mid-flight rebase) — the
 * branch is always left untouched for a retry.
 *
 * All child processes are spawned ASYNC: the TUI shares this event loop,
 * and a merge drives git rebase/commit (husky gates: typecheck+lint+test)
 * for tens of seconds — blocking spawns froze rendering and input for the
 * whole sequence, reading as a hung TUI. The tool's AbortSignal is
 * threaded through so a stuck git child is cancellable.
 *
 * A "torus:worktree" statusline chip counts THIS session's live worktrees as
 * "wt:N" (create increments; merge without keep, and remove, decrement).
 * Session-scoped by design: other sessions' worktrees never count, and a
 * restart starts the count over. Pure visibility: pi has no session-wide cwd
 * switch, so the chip carries no enter/exit semantics — work in the worktree
 * via absolute paths or torus_delegate's cwd param.
 *
 * Parent sessions only: registration is skipped when TORUS_ENGINE_CHILD is
 * set (delegation and team-member children spawn with it) — workers execute
 * inside an assigned worktree via cwd; they never drive the lifecycle.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runChild } from "../child-run.ts";
import { projectKey, torusHome } from "../fsutil.ts";
import { gitEnv } from "../git-env.ts";
import { gateExtension, isEngineChild, type PlatformSupport } from "../platform.ts";
import { setTorusChip } from "../statusline-chip.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	deps: [{ name: "git", required: true }],
};

const STATUS_KEY = "torus:worktree";
/** Live worktree branches created by this session; the chip counts them. */
const sessionBranches = new Set<string>();

function refreshWorktreeChip(ctx: ExtensionContext): void {
	const count = sessionBranches.size;
	setTorusChip(STATUS_KEY, count > 0 ? ctx.ui.theme.fg("warning", `wt:${count}`) : undefined);
}

/** Branches become filesystem path segments and git arguments — allowlist strictly. */
export const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export function validateBranch(branch: string): string | null {
	if (typeof branch !== "string" || branch.length === 0) return "branch is required";
	if (branch.includes("..")) return "branch must not contain '..'";
	if (!BRANCH_RE.test(branch)) {
		return "branch must match [A-Za-z0-9][A-Za-z0-9._/-]* (alphanumeric first char; no spaces or shell metacharacters)";
	}
	return null;
}

function worktreesBase(): string {
	return process.env["TORUS_WORKTREES_ROOT"] ?? path.join(torusHome(), "worktrees");
}

export function worktreeRoot(repoRoot: string): string {
	return path.join(worktreesBase(), projectKey(repoRoot));
}

export function worktreePath(repoRoot: string, branch: string): string {
	return path.join(worktreeRoot(repoRoot), branch);
}

export interface GitResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

/**
 * Async child runner: never blocks the event loop (the TUI renders on it),
 * stdin is closed so a child prompting for input sees EOF instead of
 * hanging forever, and an AbortSignal kills the child (SIGTERM, then
 * SIGKILL after 2s) so users can cancel a stuck git operation.
 */
async function runProcess(
	cmd: string,
	args: string[],
	opts: { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<GitResult> {
	const run = await runChild(cmd, args, { cwd: opts.cwd, env: opts.env, signal: opts.signal });
	return {
		ok: run.status === 0,
		stdout: run.stdout.trim(),
		stderr: run.stderr.trim() || (run.error ?? ""),
	};
}

export function runGit(cwd: string, args: string[], signal?: AbortSignal): Promise<GitResult> {
	return runProcess("git", args, { cwd, env: gitEnv(), signal });
}

/** Resolve the MAIN checkout root from any checkout (worktree or main) of the repo. */
export async function mainRoot(from: string): Promise<string | null> {
	const res = await runGit(from, ["rev-parse", "--git-common-dir"]);
	if (!res.ok) return null;
	const commonDir = path.isAbsolute(res.stdout) ? res.stdout : path.resolve(from, res.stdout);
	return realpathSync(path.dirname(commonDir));
}

/**
 * The repository a tool acts on: `repoPath` when the caller names a primary
 * checkout by absolute path (a session can sit outside the repository it
 * manages worktrees in), else the session's cwd. A relative `repoPath` is
 * refused before any git runs: git resolves a relative spawn cwd against the
 * engine process's cwd, which is not necessarily the session's.
 */
async function resolveRepo(
	repoPath: string | undefined,
	cwd: string,
): Promise<{ ok: true; root: string } | { ok: false; error: string }> {
	if (repoPath !== undefined && !path.isAbsolute(repoPath)) {
		return { ok: false, error: "repoPath must be an absolute path" };
	}
	const from = repoPath ?? cwd;
	const root = await mainRoot(from);
	if (!root) return { ok: false, error: `${from} is not inside a git work tree` };
	return { ok: true, root };
}

/** Clean = no changes to tracked files, staged or unstaged; untracked files
 * never count as dirty (remove refuses on "uncommitted (tracked) changes"). */
async function isClean(repoDir: string): Promise<boolean> {
	const status = await runGit(repoDir, ["status", "--porcelain", "--untracked-files=no"]);
	return status.ok && status.stdout.length === 0;
}

async function currentBranch(repoDir: string): Promise<string> {
	return (await runGit(repoDir, ["branch", "--show-current"])).stdout;
}

async function conflictsIn(repoDir: string): Promise<string[]> {
	return (await runGit(repoDir, ["status", "--porcelain"])).stdout
		.split("\n")
		.filter((line) => line.includes("UU") || line.startsWith("AA") || line.startsWith("DD"))
		.map((line) => line.slice(3).trim())
		.filter((line) => line.length > 0);
}

export type WorktreeResult = { ok: true; message: string } | { ok: false; error: string };

function toolOutput(result: WorktreeResult) {
	return {
		content: [
			{ type: "text" as const, text: result.ok ? result.message : `error: ${result.error}` },
		],
		details: result.ok ? { ok: true } : { ok: false, error: result.error },
		isError: !result.ok,
	};
}

export interface SetupOutcome {
	label: string;
	ok: boolean;
}

/** Run one setup step, turning a failure into a label that says so (exit
 * codes and stderr tail included) — a silent "npm ci" on a broken install
 * has sent agents into worktrees with no node_modules. */
async function runSetupStep(
	cmd: string,
	args: string[],
	cwd: string,
	signal: AbortSignal | undefined,
	label: string,
): Promise<SetupOutcome> {
	const res = await runProcess(cmd, args, { cwd, signal });
	if (res.ok) return { label, ok: true };
	const tail = res.stderr
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0)
		.slice(-3)
		.join(" | ");
	return { label: `${label} failed (${tail.length > 0 ? tail : "no stderr output"})`, ok: false };
}

/** Dependency setup in a freshly created worktree: explicit override wins, else detect. */
async function setupDependencies(
	wtPath: string,
	setupCommand?: string,
	signal?: AbortSignal,
): Promise<SetupOutcome> {
	if (setupCommand !== undefined && setupCommand.length > 0) {
		return runSetupStep("bash", ["-c", setupCommand], wtPath, signal, "setup command");
	}
	const exists = (f: string) => existsSync(path.join(wtPath, f));
	if (exists("go.mod")) {
		return runSetupStep("go", ["mod", "download"], wtPath, signal, "go mod download");
	}
	if (exists("package.json")) {
		const args = exists("package-lock.json") ? ["ci"] : ["install"];
		return runSetupStep("npm", args, wtPath, signal, `npm ${args[0]}`);
	}
	if (exists("Cargo.toml")) {
		return runSetupStep("cargo", ["fetch"], wtPath, signal, "cargo fetch");
	}
	if (exists("uv.lock") || exists("pyproject.toml")) {
		return runSetupStep("uv", ["sync"], wtPath, signal, "uv sync");
	}
	if (exists("requirements.txt")) {
		return runSetupStep(
			"pip",
			["install", "-r", "requirements.txt"],
			wtPath,
			signal,
			"pip install -r requirements.txt",
		);
	}
	return { label: "no recognized dependency manifest — skipped setup", ok: true };
}

export async function performCreate(
	repoRoot: string,
	branch: string,
	opts?: { base?: string; setupCommand?: string; signal?: AbortSignal },
): Promise<WorktreeResult> {
	const invalid = validateBranch(branch);
	if (invalid) return { ok: false, error: invalid };
	const wtPath = worktreePath(repoRoot, branch);
	if (existsSync(wtPath)) {
		return { ok: false, error: `worktree already exists: ${wtPath}` };
	}
	const base = opts?.base ?? "HEAD";
	const add = await runGit(repoRoot, ["worktree", "add", wtPath, "-b", branch, base]);
	if (!add.ok) return { ok: false, error: `git worktree add failed: ${add.stderr}` };
	const setup = await setupDependencies(wtPath, opts?.setupCommand, opts?.signal);
	if (!setup.ok) {
		return {
			ok: true,
			message: `worktree created at ${wtPath} (branch ${branch}, base ${base}) but DEPENDENCY SETUP FAILED: ${setup.label}. Fix setup and re-run it before the baseline test suite — tests cannot run without dependencies.`,
		};
	}
	return {
		ok: true,
		message: `worktree ready: ${wtPath} (branch ${branch}, base ${base}; setup: ${setup.label}). Run the baseline test suite before starting work — a dirty baseline makes every later failure ambiguous.`,
	};
}

export async function performRemove(
	repoRoot: string,
	branch: string,
	opts?: { force?: boolean; teardownCommand?: string; signal?: AbortSignal },
): Promise<WorktreeResult> {
	const invalid = validateBranch(branch);
	if (invalid) return { ok: false, error: invalid };
	const wtPath = worktreePath(repoRoot, branch);
	if (!statSync(wtPath, { throwIfNoEntry: false })?.isDirectory()) {
		return { ok: false, error: `no worktree at ${wtPath}` };
	}
	if (!opts?.force && !(await isClean(wtPath))) {
		return {
			ok: false,
			error:
				"worktree has uncommitted (tracked) changes — commit or stash them, or re-run with force",
		};
	}
	if (opts?.teardownCommand) {
		await runProcess("bash", ["-c", opts.teardownCommand], {
			cwd: wtPath,
			signal: opts.signal,
		}); // best-effort
	}
	const remove = opts?.force
		? await runGit(repoRoot, ["worktree", "remove", "--force", wtPath], opts?.signal)
		: await runGit(repoRoot, ["worktree", "remove", wtPath], opts?.signal);
	if (!remove.ok) {
		return {
			ok: false,
			error: `git worktree remove failed (untracked files?) — re-run with force. Branch '${branch}' is left intact.`,
		};
	}
	return {
		ok: true,
		message: `removed worktree: ${wtPath} (branch '${branch}' left intact — delete it manually only when certain)`,
	};
}

/** Commit-message args for a one-commit squash: the original message verbatim; an explicit subject replaces only the subject line. */
async function singleSquashArgs(
	repoRoot: string,
	branch: string,
	explicitSubject: string | undefined,
	fallbackSubject: string,
	signal?: AbortSignal,
): Promise<string[]> {
	const original = (
		await runGit(repoRoot, ["log", "--format=%B", "-n", "1", branch], signal)
	).stdout.trim();
	if (explicitSubject === undefined) {
		return ["-m", original.length > 0 ? original : fallbackSubject];
	}
	const cut = original.indexOf("\n\n");
	const body = cut === -1 ? "" : original.slice(cut + 2).trim();
	return body.length > 0 ? ["-m", explicitSubject, "-m", body] : ["-m", explicitSubject];
}

export async function performMerge(
	repoRoot: string,
	branch: string,
	opts?: {
		subject?: string;
		strategy?: "squash" | "ff";
		keep?: boolean;
		integrationBranch?: string;
		teardownCommand?: string;
		signal?: AbortSignal;
	},
): Promise<WorktreeResult> {
	const invalid = validateBranch(branch);
	if (invalid) return { ok: false, error: invalid };
	// "auto" (the default): ff when possible, else squash; explicit strategies opt out.
	const strategy = opts?.strategy ?? "auto";
	const integrationBranch = opts?.integrationBranch ?? "main";
	const signal = opts?.signal;
	const wtPath = worktreePath(repoRoot, branch);

	if (!statSync(wtPath, { throwIfNoEntry: false })?.isDirectory()) {
		return { ok: false, error: `no worktree at ${wtPath}` };
	}
	const wtBranch = await currentBranch(wtPath);
	if (wtBranch !== branch) {
		return {
			ok: false,
			error: `worktree at ${wtPath} is on '${wtBranch}', not '${branch}'`,
		};
	}
	if ((await currentBranch(repoRoot)) !== integrationBranch) {
		return { ok: false, error: `primary checkout is not on branch ${integrationBranch}` };
	}
	if (!(await isClean(wtPath)))
		return { ok: false, error: "worktree has uncommitted changes — commit or stash them first" };
	if (!(await isClean(repoRoot))) {
		return {
			ok: false,
			error:
				"main checkout has uncommitted changes — the squash commit would capture unrelated state",
		};
	}
	const commitCount = Number.parseInt(
		(await runGit(repoRoot, ["rev-list", "--count", `${integrationBranch}..${branch}`])).stdout,
		10,
	);
	if (!(commitCount > 0)) {
		return { ok: false, error: `${branch} has no commits beyond ${integrationBranch}` };
	}

	const rebase = await runGit(wtPath, ["rebase", integrationBranch], signal);
	if (!rebase.ok) {
		const files = await conflictsIn(wtPath);
		await runGit(wtPath, ["rebase", "--abort"]); // branch untouched; never leave a mid-flight rebase
		return {
			ok: false,
			error: `rebase onto ${integrationBranch} hit conflicts (${files.join(", ") || "see git output"}) — aborted cleanly, branch '${branch}' untouched. Resolve the divergence manually in the worktree (git -C ${wtPath} rebase ${integrationBranch}), then re-call worktree_merge. Underlying git error: ${rebase.stderr.split("\n").slice(-3).join(" ")}`,
		};
	}

	let landed: "ff" | "squash" = "squash";
	if (strategy !== "squash") {
		const ff = await runGit(repoRoot, ["merge", "--ff-only", branch], signal);
		if (ff.ok) {
			landed = "ff";
		} else if (strategy === "ff") {
			return {
				ok: false,
				error: `fast-forward refused (${integrationBranch} is not an ancestor — it moved during the rebase) — re-call worktree_merge to re-rebase`,
			};
		}
	}

	if (landed === "squash") {
		let subject = opts?.subject ?? "";
		if (subject.length === 0) {
			const head = branch.includes("/") ? branch.slice(branch.indexOf("/") + 1) : branch;
			subject = `${branch.includes("/") ? branch.slice(0, branch.indexOf("/")) : "worktree"}: ${head.replaceAll("-", " ")}`;
		}
		const squash = await runGit(repoRoot, ["merge", "--squash", branch], signal);
		if (!squash.ok) {
			await runGit(repoRoot, ["merge", "--abort"]);
			await runGit(repoRoot, ["reset", "--hard", "HEAD"]);
			return {
				ok: false,
				error: `squash merge conflicted (${integrationBranch} moved during the rebase) — aborted cleanly, re-call worktree_merge`,
			};
		}
		const series = (
			await runGit(repoRoot, ["log", "--oneline", `${integrationBranch}..${branch}`])
		).stdout
			.trim()
			.split("\n")
			.filter((l) => l.length > 0);
		const commitArgs =
			series.length === 1
				? await singleSquashArgs(repoRoot, branch, opts?.subject, subject, signal)
				: [
						"-m",
						subject,
						"-m",
						`Squash of ${branch} (${series.length} commits):\n\n${series
							.map((l) => `  ${l}`)
							.join("\n")}`,
					];
		const commit = await runGit(repoRoot, ["commit", ...commitArgs], signal);
		if (!commit.ok) {
			await runGit(repoRoot, ["reset", "--hard", "HEAD"]);
			return {
				ok: false,
				error: `squash commit failed: ${commit.stderr} — staged merge content was reset (--hard HEAD), the primary checkout is clean again; fix the hook and re-call worktree_merge`,
			};
		}
	}

	// Tree-identity proof: the branch provably exists verbatim on main.
	if ((await runGit(repoRoot, ["diff", integrationBranch, branch])).stdout.length > 0) {
		return {
			ok: false,
			error: `tree differs from ${branch} after merge — keeping worktree and branch; inspect: git -C ${repoRoot} diff ${integrationBranch} ${branch}`,
		};
	}

	if (opts?.keep) {
		return {
			ok: true,
			message: `merged ${branch} into ${integrationBranch} (${landed}); worktree and branch kept (keep=true)`,
		};
	}

	const remove = await performRemove(repoRoot, branch, {
		signal,
		teardownCommand: opts?.teardownCommand,
	});
	if (!remove.ok) {
		return {
			ok: false,
			error: `merge landed on ${integrationBranch} and the tree proof passed, but teardown failed: ${remove.error}. Finish with worktree_remove (force) then git branch -D ${branch}`,
		};
	}
	const del = await runGit(repoRoot, ["branch", "-D", branch], signal);
	if (!del.ok)
		return { ok: false, error: `branch delete failed after successful merge: ${del.stderr}` };
	return {
		ok: true,
		message: `merged ${branch} into ${integrationBranch} (${landed}); worktree and branch removed`,
	};
}

export default function worktreesExtension(pi: ExtensionAPI): void {
	if (!gateExtension("worktrees", PLATFORM_SUPPORT)) return;
	if (isEngineChild()) return;

	pi.registerTool(
		defineTool({
			name: "worktree_create",
			label: "Worktree Create",
			description:
				"Create an isolated git worktree for multi-step feature work (2+ commits, new files, refactors) at $TORUS_HOME/worktrees/--<repo>--/<branch> — outside the repo, so no pollution and no gitignore changes. Run the baseline test suite in the new worktree before starting. Skip for single-file fixes. Branch naming: <type>/<short-description>.",
			parameters: Type.Object({
				branch: Type.String({ description: "New branch name, e.g. feat/streaming-import" }),
				base: Type.Optional(
					Type.String({ description: "Start point (default: HEAD of the main checkout)" }),
				),
				setupCommand: Type.Optional(
					Type.String({
						description:
							"Shell snippet run inside the new worktree instead of the auto-detected dependency setup (detected: go mod download / npm ci|install / cargo fetch / uv sync / pip install)",
					}),
				),
				repoPath: Type.Optional(
					Type.String({
						description:
							"the primary checkout of the repository to act on, as an absolute path; defaults to the session's working directory",
					}),
				),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const repo = await resolveRepo(params.repoPath, ctx.cwd);
				if (!repo.ok) return toolOutput(repo);
				const result = await performCreate(repo.root, params.branch, { ...params, signal });
				if (result.ok) {
					sessionBranches.add(params.branch);
					refreshWorktreeChip(ctx);
				}
				return toolOutput(result);
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "worktree_merge",
			label: "Worktree Merge",
			description:
				"Land a worktree branch into local main: rebase onto main, then fast-forward when possible (preserving the commit series) — squash to ONE commit only when ff is impossible or strategy 'squash' is explicit (a single-commit squash keeps the original commit message; a multi-commit squash body lists the series; pass an imperative subject). Tears down the worktree and deletes the branch ONLY after a tree-identity proof (git diff main <branch> empty). Conflicts abort cleanly with the branch untouched — resolve manually in the worktree, then re-call.",
			parameters: Type.Object({
				branch: Type.String({ description: "Worktree branch to land" }),
				subject: Type.Optional(
					Type.String({
						description:
							"Squash commit subject (imperative); derived from the branch name when omitted. Only used when a squash commit is created — a fast-forward keeps the original commit messages.",
					}),
				),
				strategy: Type.Optional(
					Type.Union([Type.Literal("squash"), Type.Literal("ff")], {
						description:
							"'ff' fast-forwards only (refuses when impossible); 'squash' always squashes; default: ff when possible, else squash",
					}),
				),
				keep: Type.Optional(
					Type.Boolean({ description: "Keep worktree and branch after merging (default: false)" }),
				),
				integrationBranch: Type.Optional(
					Type.String({ description: "Integration branch (default: main)" }),
				),
				teardownCommand: Type.Optional(
					Type.String({
						description:
							"Best-effort shell snippet run inside the worktree before its removal after a successful merge (skipped with keep=true)",
					}),
				),
				repoPath: Type.Optional(
					Type.String({
						description:
							"the primary checkout of the repository to act on, as an absolute path; defaults to the session's working directory",
					}),
				),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const repo = await resolveRepo(params.repoPath, ctx.cwd);
				if (!repo.ok) return toolOutput(repo);
				const result = await performMerge(repo.root, params.branch, { ...params, signal });
				if (result.ok) {
					if (!params.keep) sessionBranches.delete(params.branch);
					refreshWorktreeChip(ctx);
				}
				return toolOutput(result);
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "worktree_remove",
			label: "Worktree Remove",
			description:
				"Tear down a worktree WITHOUT deleting its branch (a removed worktree's branch may hold unmerged work — branch deletion is worktree_merge's job, post-proof). Refuses on uncommitted tracked changes unless force. Use teardownCommand for state the worktree owns (compose stacks, volumes) — best-effort, never blocks removal.",
			parameters: Type.Object({
				branch: Type.String({ description: "Worktree branch to remove" }),
				force: Type.Optional(
					Type.Boolean({ description: "Remove despite dirty/untracked state (default: false)" }),
				),
				teardownCommand: Type.Optional(
					Type.String({
						description: "Best-effort shell snippet run inside the worktree before removal",
					}),
				),
				repoPath: Type.Optional(
					Type.String({
						description:
							"the primary checkout of the repository to act on, as an absolute path; defaults to the session's working directory",
					}),
				),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const repo = await resolveRepo(params.repoPath, ctx.cwd);
				if (!repo.ok) return toolOutput(repo);
				const result = await performRemove(repo.root, params.branch, { ...params, signal });
				if (result.ok) {
					sessionBranches.delete(params.branch);
					refreshWorktreeChip(ctx);
				}
				return toolOutput(result);
			},
		}),
	);
}
