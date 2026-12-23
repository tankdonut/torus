/**
 * torus — plan-execution work state.
 *
 * Binds an active torus-plan plan file to the session so execution survives
 * compaction and restarts: progress is parsed live from the plan's column-zero
 * checkboxes (the plan stays the single source of truth). Decision record:
 * docs/adr/0007-keep-the-plan-file-the-source-of-truth.md. A per-session cache
 * holds the binding between mutations, an append-only JSONL ledger records
 * evidence, and an active-work context block is injected into every turn until
 * work_complete succeeds.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { displayPath, projectStateDir, torusHome } from "../fsutil.ts";
import { TORUS_MARKER } from "../markers.ts";
import { lintPlan } from "../plangrammar.ts";
import { gateExtension, isEngineChild, type PlatformSupport } from "../platform.ts";
import { currentSessionId } from "../registry.ts";
import {
	activeWorkCache,
	activeWorkFor,
	formatElapsed,
	frontierLines,
	frontierTasks,
	type LedgerEntry,
	ledgerFile,
	listWorkStates,
	parsePlanTasks,
	readLedger,
	readWorkState,
	safeReaddir,
	type WorkState,
	workContextBlock,
	workDir,
	writeWorkState,
} from "../work-state.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

/** Plans live under the per-project state dir. */
function plansDir(): string {
	return path.join(projectStateDir(), "plans");
}

/**
 * Column-zero approval marker: plain text by design, so it can never be
 * mistaken for (or collide with) a task checkbox row.
 */
const APPROVAL_RE = /^Approval: (.+)$/;

/**
 * Resolve a user-supplied plan reference: an absolute file path, or a stem
 * (full or unique prefix) under the project's plans dir. Errors carry
 * candidates so the caller can surface a selection instead of guessing.
 */
export function resolvePlan(ref: string): { planPath: string; slug: string } | { error: string } {
	const trimmed = ref.trim();
	if (trimmed.length === 0) return { error: "no plan reference given" };
	if (path.isAbsolute(trimmed)) {
		if (!fileExists(trimmed)) return { error: `plan file not found: ${trimmed}` };
		const misfiled = misfiledPlanError(trimmed);
		if (misfiled !== null) return { error: misfiled };
		return { planPath: trimmed, slug: slugFor(trimmed) };
	}
	const dir = plansDir();
	const stems = safeReaddir(dir)
		.filter((file) => file.endsWith(".md"))
		.sort()
		.map((file) => file.replace(/\.md$/, ""));
	if (stems.length === 0) {
		return {
			error:
				misfiledTwinError(trimmed) ??
				`no plans under ${displayPath(dir)} — pass an absolute plan path`,
		};
	}
	const exact = stems.filter((stem) => stem === trimmed);
	if (exact.length === 1) return planResult(dir, exact[0] ?? trimmed);
	const prefix = stems.filter((stem) => stem.startsWith(trimmed));
	if (prefix.length === 1) return planResult(dir, prefix[0] ?? trimmed);
	if (prefix.length > 1) {
		return { error: `ambiguous plan "${trimmed}" — candidates: ${prefix.join(", ")}` };
	}
	return {
		error:
			misfiledTwinError(trimmed) ??
			`no plan matches "${trimmed}" — available: ${stems.slice(-8).join(", ") || "(none)"}`,
	};
}

/**
 * Guard against hand-derived project keys: a plan sitting under a DIFFERENT
 * state key than this project's is almost certainly misfiled (the classic
 * slip converts dots in the key — github.com → github-com — creating a
 * phantom twin of the real state dir). Binding it would split state: the
 * work json and ledger land under this project's key while the plan lives
 * under the phantom. Refuse and name the canonical location instead.
 */
function misfiledPlanError(file: string): string | null {
	const stateRoot = path.join(torusHome(), "state");
	if (!file.startsWith(`${stateRoot}${path.sep}`)) return null;
	const canonical = plansDir();
	if (file.startsWith(`${canonical}${path.sep}`)) return null;
	return `plan is filed under a different project state key: ${displayPath(file)} — this project's plans dir is ${displayPath(canonical)}. Hand-derived keys misfile plans; move the file (or pass its stem) instead. $TORUS_STATE_DIR expands to the correct root.`;
}

/**
 * Stem resolution misses plans stranded in the classic hand-derived twin of
 * this project's state dir (dots dashed: github.com → github-com) — the twin
 * is invisible to every tool, so the stem looks lost. When the requested stem
 * sits there, name the file and the canonical dir instead of a plain miss so
 * the caller can move it and retry.
 */
function misfiledTwinError(stem: string): string | null {
	const twinPlans = plansDir().replaceAll(".", "-");
	const hits = safeReaddir(twinPlans)
		.filter((file) => file.endsWith(".md"))
		.map((file) => file.replace(/\.md$/, ""))
		.filter((twin) => twin === stem || twin.startsWith(stem))
		.sort();
	if (hits.length === 0) return null;
	const listed = hits.map((hit) => `${hit}.md`).join(", ");
	return `${listed} sits in a phantom twin state dir: ${displayPath(twinPlans)} — move the file under ${displayPath(plansDir())} and retry by stem. Hand-derived keys misfile plans; $TORUS_STATE_DIR expands to the correct root.`;
}

function planResult(project: string, stem: string): { planPath: string; slug: string } {
	return { planPath: path.join(project, `${stem}.md`), slug: slugFor(stem) };
}

function fileExists(file: string): boolean {
	try {
		readFileSync(file, "utf-8");
		return true;
	} catch {
		return false;
	}
}

/** State-file slug: the plan stem restricted to a filesystem-safe charset. */
function slugFor(stemOrPath: string): string {
	const stem = stemOrPath.endsWith(".md")
		? path.basename(stemOrPath, ".md")
		: path.basename(stemOrPath);
	const slug = stem
		.replace(/[^a-zA-Z0-9._-]/g, "-")
		.replace(/-+/g, "-")
		.slice(0, 120);
	return slug.length > 0 ? slug : "plan";
}

/**
 * Session-entry mirror binding for ledger rows, captured at registration.
 * Null when the engine (or a test fake) exposes no appendEntry.
 */
let mirrorSessionEntry: ((customType: string, data?: unknown) => void) | null = null;

export function appendLedgerEntry(slug: string, entry: LedgerEntry): void {
	// One invalidation rule: any mutation clears the active-work cache.
	activeWorkCache.clear();
	mkdirSync(workDir(), { recursive: true });
	const ledger = ledgerFile(slug);
	// The ledger JSONL file is the source of truth (cross-session by design);
	// it is written first and its failure is the only fatal one.
	appendFileSync(ledger, `${JSON.stringify(entry)}\n`, "utf-8");
	// Mirror-only: the session entry below duplicates the row so replay
	// surfaces (resume, tree, HTML export) show it in this session — the file
	// above remains authoritative. Best-effort: a mirror failure must never
	// break an append that already landed, so it is swallowed silently.
	if (mirrorSessionEntry) {
		try {
			mirrorSessionEntry(TORUS_MARKER.workLedger, entry);
		} catch {}
	}
}

/**
 * Gate for work_complete: null when every task row is closed (checked, or
 * closed with a recorded gap), otherwise the blocking-message string naming
 * what remains.
 */
export function completionBlocker(markdown: string): string | null {
	const { tasks, done } = parsePlanTasks(markdown);
	if (tasks.length === 0) return "plan has no column-zero checkbox tasks to verify";
	if (done < tasks.length) {
		const remaining = tasks
			.filter((t) => !t.checked && !t.blocked)
			.slice(0, 10)
			.map((t) => `- L${t.line}: ${t.title.slice(0, 80)}`);
		const more = tasks.length - done - remaining.length;
		return `plan still has ${tasks.length - done} unchecked task(s):\n${remaining.join("\n")}${
			more > 0 ? `\n- …and ${more} more` : ""
		}`;
	}
	return null;
}

/** The plan's approval marker value (e.g. "tankdonut 2026-10-07"), or null when it carries none. */
export function approvalMarker(markdown: string): string | null {
	for (const line of markdown.split("\n")) {
		const value = APPROVAL_RE.exec(line)?.[1]?.trim();
		if (value) return value;
	}
	return null;
}

/**
 * Gate for work_start: null when the plan carries an approval marker —
 * "Approval: <user/date>" from an accepted plan, or the recorded
 * "Approval: skipped (--yes)" escape — otherwise the blocking-message string.
 */
export function approvalBlocker(markdown: string): string | null {
	return approvalMarker(markdown) === null
		? 'plan lacks an approval marker (add a line "Approval: <user/date>", or "Approval: skipped (--yes)" to bind without review)'
		: null;
}

/**
 * Gate for work_start: null when the plan passes the grammar lint (lintPlan),
 * otherwise a blocking string listing up to five line-addressed violations.
 * Runs unconditionally — assumeApproved does not bypass it.
 */
export function planLintBlocker(markdown: string): string | null {
	const violations = lintPlan(markdown);
	if (violations.length === 0) return null;
	const shown = violations
		.slice(0, 5)
		.map((violation) => `line ${violation.line}: ${violation.message}`);
	const more = violations.length - shown.length;
	return `plan lint: ${shown.join("; ")}${more > 0 ? ` + ${more} more` : ""}`;
}

/**
 * Resolve a slug the way a dispatch text carries it: exact, else a unique
 * substring match (leads paraphrase dated stems — "release-workflow-
 * implementation" for "2026-10-04-release-workflow-implementation").
 * Ambiguity and misses list candidates so one retry fixes it.
 */
export function resolveLedgerSlug(slug: string): { slug: string } | { error: string } {
	const known = [...new Set(listWorkStates().map((state) => state.slug))];
	if (known.includes(slug)) return { slug };
	const matches = known.filter((s) => s.includes(slug));
	if (matches.length === 1) return { slug: matches[0] ?? slug };
	if (matches.length > 1) {
		return { error: `ambiguous work slug "${slug}" — candidates: ${matches.join(", ")}` };
	}
	return {
		error: `no work state for slug "${slug}" — known works: ${
			known.slice(-8).join(", ") || "(none)"
		} (the lead passes the exact slug in the dispatch text)`,
	};
}

/**
 * Validation for cross-session ledger appends (delegated builders writing to
 * a work they were told about by slug): the work must exist and be active.
 */
export function ledgerAppendError(slug: string): string | null {
	const resolved = resolveLedgerSlug(slug);
	if ("error" in resolved) return resolved.error;
	const state = readWorkState(resolved.slug);
	if (!state) return `no work state for slug "${resolved.slug}"`;
	if (state.status !== "active")
		return `work "${resolved.slug}" is ${state.status} — its ledger is closed`;
	return null;
}

function refreshLastActive(state: WorkState): WorkState {
	return { ...state, lastActiveAt: Date.now() };
}

export function registerWork(pi: ExtensionAPI): void {
	// Bind the session-entry mirror (see appendLedgerEntry); guarded because
	// test fakes and older engines may not expose appendEntry.
	mirrorSessionEntry = typeof pi.appendEntry === "function" ? pi.appendEntry.bind(pi) : null;
	const requireActive = (): { state: WorkState } | { error: string } => {
		const sessionId = currentSessionId();
		const state = activeWorkFor(sessionId);
		if (!state) {
			return {
				error:
					"no active work bound to this session — pass the work slug (delegated builders) or call work_start (lead) first",
			};
		}
		return { state: refreshLastActive(state) };
	};

	// Delegated child sessions get exactly one surface: work_note with an
	// explicit slug. Binding, resuming, and completing stay with the parent.
	const isChild = isEngineChild();

	if (!isChild) {
		pi.registerTool(
			defineTool({
				name: "work_start",
				label: "Work Start",
				description:
					'Bind a torus-plan plan file to this session as active work. Approval gate: refuses unless the plan carries a column-zero "Approval: <user/date>" line (or the recorded escape "Approval: skipped (--yes)"); assumeApproved binds without one and is journaled. Parses the plan\'s column-zero checkboxes (`- [ ]`, `- [x]`, or `- [~]` closing a task with a recorded gap), reports progress and the plan\'s frontier (the next task, then the further tasks that can run now), and injects a work block into every turn until work_complete. Rebinding an existing plan resumes it (elapsed time spans runs). Use with the torus-execute skill. Parent sessions only — delegated children never rebind work.',
				parameters: Type.Object({
					plan: Type.String({
						description:
							"Plan reference: absolute path, or the file stem (full or unique prefix) under $TORUS_STATE_DIR/plans",
					}),
					assumeApproved: Type.Optional(
						Type.Boolean({
							description:
								'Bind without an approval marker because the user explicitly directed skipping review; recorded as approval: "assumed" in the start ledger row',
						}),
					),
				}),
				async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
					const sessionId = currentSessionId();
					if (!sessionId) {
						return {
							content: [{ type: "text", text: "work: no session id available" }],
							details: {},
							isError: true,
						};
					}
					const resolved = resolvePlan(params.plan);
					if ("error" in resolved) {
						return {
							content: [{ type: "text", text: resolved.error }],
							details: {},
							isError: true,
						};
					}
					let markdown: string;
					try {
						markdown = readFileSync(resolved.planPath, "utf-8");
					} catch {
						return {
							content: [
								{ type: "text", text: `cannot read plan: ${displayPath(resolved.planPath)}` },
							],
							details: {},
							isError: true,
						};
					}
					const lint = planLintBlocker(markdown);
					if (lint) {
						return {
							content: [{ type: "text", text: `REFUSED — ${lint}` }],
							details: {},
							isError: true,
						};
					}
					const { tasks, done } = parsePlanTasks(markdown);
					if (tasks.length === 0) {
						return {
							content: [
								{
									type: "text",
									text: "plan has no column-zero checkbox tasks (`- [ ]` / `- [x]` / `- [~]` N. title) — nothing to execute",
								},
							],
							details: {},
							isError: true,
						};
					}
					const assume = params.assumeApproved ?? false;
					const marker = approvalMarker(markdown);
					const blocker = assume ? null : approvalBlocker(markdown);
					if (blocker) {
						return {
							content: [{ type: "text", text: `REFUSED — ${blocker}` }],
							details: {},
							isError: true,
						};
					}
					const approval = assume ? "assumed" : (marker ?? "");
					const now = Date.now();
					const prior = readWorkState(resolved.slug);
					const state: WorkState = {
						slug: resolved.slug,
						planPath: resolved.planPath,
						sessionId,
						status: "active",
						createdAt: prior?.createdAt ?? now,
						startedAt: prior?.startedAt ?? now,
						lastActiveAt: now,
						completedAt: null,
					};
					writeWorkState(state);
					appendLedgerEntry(resolved.slug, {
						ts: new Date().toISOString(),
						sessionId,
						event: "start",
						text: prior ? "work rebound to a new session (resume)" : "work started",
						approval,
					});
					const frontier = frontierTasks(tasks);
					const body = [
						`${prior ? "Resumed" : "Started"}: ${displayPath(resolved.planPath)}`,
						`Progress: ${done}/${tasks.length} tasks checked (${formatElapsed(now - state.startedAt)} elapsed)`,
						...(frontier.length > 0
							? frontierLines(frontier, Infinity)
							: ["All tasks checked — run the final verification wave, then work_complete"]),
					].join("\n");
					return { content: [{ type: "text", text: body }], details: { slug: resolved.slug } };
				},
			}),
		);
	}

	pi.registerTool(
		defineTool({
			name: "work_note",
			label: "Work Note",
			description:
				"Append a typed evidence row to a work ledger ($TORUS_STATE_DIR/work/<slug>.ledger.jsonl). Without slug: the session's active work. With slug: that work — how delegated builders journal gotchas and decisions (the ledger is the plan's shared notepad; rows carry the writer's session id). Events: task-done (verification + evidence), verified (verifiedBy: lead|reviewer; declined lists each declined finding with the fix that retired it; lens verdict rows may also carry lens, verdict, round), blocked (blocker), wave-gate (command + exit code), note (anything durable), converge (cross-wave synthesis). Returns the tail for confirmation.",
			parameters: Type.Object({
				event: Type.Union(
					[
						Type.Literal("task-done"),
						Type.Literal("verified"),
						Type.Literal("blocked"),
						Type.Literal("wave-gate"),
						Type.Literal("note"),
						Type.Literal("converge"),
					],
					{ description: "Ledger row type" },
				),
				text: Type.String({ description: "One-line summary of what happened" }),
				wave: Type.Optional(Type.String({ description: "Wave id/name" })),
				task: Type.Optional(Type.String({ description: "Task id/title" })),
				verification: Type.Optional(
					Type.String({ description: "Command run + exit code or assertion result" }),
				),
				evidence: Type.Optional(Type.String({ description: "Artifact path" })),
				verifiedBy: Type.Optional(
					Type.String({ description: "lead or reviewer (the verifying context)" }),
				),
				lens: Type.Optional(
					Type.String({ description: "Which lens produced the verdict (verified rows only)" }),
				),
				verdict: Type.Optional(Type.String({ description: "OKAY or REJECT (verified rows only)" })),
				round: Type.Optional(
					Type.Integer({ description: "Review round number (verified rows only)" }),
				),
				declined: Type.Optional(
					Type.String({
						description:
							"Each declined finding with the fix that retired it — free text, semicolon-separated when several (verified and task-done rows)",
					}),
				),
				slug: Type.Optional(
					Type.String({
						description:
							"Explicit work slug — append to that work's ledger from any session (the lead passes it in the dispatch text)",
					}),
				),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
				let verdict: "OKAY" | "REJECT" | undefined;
				if (params.verdict !== undefined) {
					if (params.verdict !== "OKAY" && params.verdict !== "REJECT") {
						return {
							content: [
								{ type: "text", text: `invalid verdict: ${params.verdict} (OKAY or REJECT)` },
							],
							details: {},
							isError: true,
						};
					}
					verdict = params.verdict;
				}
				if (
					params.lens !== undefined &&
					(params.lens.length === 0 || params.lens.includes("\n") || params.lens.includes("\r"))
				) {
					return {
						content: [
							{ type: "text", text: "invalid lens: must be a non-empty single-line string" },
						],
						details: {},
						isError: true,
					};
				}
				if (params.round !== undefined && (!Number.isInteger(params.round) || params.round < 1)) {
					return {
						content: [{ type: "text", text: "invalid round: must be a positive integer" }],
						details: {},
						isError: true,
					};
				}
				if (
					(params.lens !== undefined ||
						params.verdict !== undefined ||
						params.round !== undefined) &&
					params.event !== "verified"
				) {
					return {
						content: [
							{
								type: "text",
								text: `REFUSED — lens, verdict, and round may only ride the verified event (got ${params.event})`,
							},
						],
						details: {},
						isError: true,
					};
				}
				if (
					params.declined !== undefined &&
					params.event !== "verified" &&
					params.event !== "task-done"
				) {
					return {
						content: [
							{
								type: "text",
								text: `REFUSED — declined may only ride the verified and task-done events (got ${params.event})`,
							},
						],
						details: {},
						isError: true,
					};
				}
				const sessionId = currentSessionId() ?? "unknown";
				let slug: string;
				let touch: WorkState | null = null;
				if (params.slug !== undefined) {
					const resolved = resolveLedgerSlug(params.slug);
					if ("error" in resolved) {
						return {
							content: [{ type: "text", text: resolved.error }],
							details: {},
							isError: true,
						};
					}
					const error = ledgerAppendError(resolved.slug);
					if (error) {
						return { content: [{ type: "text", text: error }], details: {}, isError: true };
					}
					slug = resolved.slug;
				} else {
					const active = requireActive();
					if ("error" in active) {
						return {
							content: [{ type: "text", text: active.error }],
							details: {},
							isError: true,
						};
					}
					slug = active.state.slug;
					touch = active.state;
				}
				const entry: LedgerEntry = {
					ts: new Date().toISOString(),
					sessionId,
					event: params.event,
					text: params.text,
					...(params.wave !== undefined && { wave: params.wave }),
					...(params.task !== undefined && { task: params.task }),
					...(params.verification !== undefined && { verification: params.verification }),
					...(params.evidence !== undefined && { evidence: params.evidence }),
					...(params.verifiedBy !== undefined && { verifiedBy: params.verifiedBy }),
					...(params.lens !== undefined && { lens: params.lens }),
					...(verdict !== undefined && { verdict }),
					...(params.round !== undefined && { round: params.round }),
					...(params.declined !== undefined && { declined: params.declined }),
				};
				appendLedgerEntry(slug, entry);
				if (touch) writeWorkState(touch);
				const tail = readLedger(slug, 3)
					.map((e) => `[${e.event}] ${e.text.slice(0, 120)}`)
					.join("\n");
				return { content: [{ type: "text", text: `ledger appended:\n${tail}` }], details: {} };
			},
		}),
	);

	if (!isChild) {
		pi.registerTool(
			defineTool({
				name: "work_complete",
				label: "Work Complete",
				description:
					"Parent sessions only. Mark the session's active plan execution complete. Machine gate: refuses while ANY column-zero checkbox in the plan is open (`- [ ]`; `- [x]` and `- [~]` both close a task, `~` with a recorded gap) or the plan is missing, listing what remains. On success records elapsed time, appends the complete ledger row, lists gap-closed tasks, and stops the per-turn work block.",
				parameters: Type.Object({
					summary: Type.String({
						description:
							"Evidence of completion: waves shipped, verification summary, residual risks",
					}),
				}),
				async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
					const active = requireActive();
					if ("error" in active) {
						return {
							content: [{ type: "text", text: active.error }],
							details: {},
							isError: true,
						};
					}
					let markdown: string;
					try {
						markdown = readFileSync(active.state.planPath, "utf-8");
					} catch {
						return {
							content: [
								{
									type: "text",
									text: `plan MISSING at ${displayPath(active.state.planPath)} — resolve the plan before completing`,
								},
							],
							details: {},
							isError: true,
						};
					}
					const blocker = completionBlocker(markdown);
					if (blocker) {
						return {
							content: [{ type: "text", text: `REFUSED — ${blocker}` }],
							details: {},
							isError: true,
						};
					}
					const now = Date.now();
					const state: WorkState = {
						...active.state,
						status: "complete",
						lastActiveAt: now,
						completedAt: now,
					};
					writeWorkState(state);
					const { tasks } = parsePlanTasks(markdown);
					const ledgerRows = readLedger(state.slug, Number.POSITIVE_INFINITY);
					appendLedgerEntry(state.slug, {
						ts: new Date().toISOString(),
						sessionId: currentSessionId() ?? "unknown",
						event: "complete",
						text: params.summary.slice(0, 500),
					});
					// gap-closed rows satisfy the gate; the report names them so a completion never silently swallows skipped work
					const gapRows = tasks.filter((t) => t.blocked);
					const body = [
						"WORK COMPLETE",
						`PLAN: ${state.planPath}`,
						`TASKS: ${tasks.length}/${tasks.length}`,
						`ELAPSED: ${formatElapsed(now - state.startedAt)}`,
						`LEDGER ROWS: ${ledgerRows.length}`,
						...(gapRows.length > 0
							? ["GAPS:", ...gapRows.map((t) => `- L${t.line}: ${t.title.slice(0, 80)}`)]
							: []),
					];
					const retroHint =
						ledgerRows.some((row) => row.event === "blocked") ||
						ledgerRows.filter((row) => row.event === "verified" && row.verdict === "REJECT")
							.length >= 2
							? "\nThis ledger holds blocked rows or repeated rejections; a retro has material — consider running the retro skill."
							: "";
					return {
						content: [{ type: "text", text: `${body.join("\n")}${retroHint}` }],
						details: { complete: true },
					};
				},
			}),
		);
	}

	pi.on("context", (event) => {
		const block = workContextBlock(currentSessionId());
		if (!block) return undefined;
		event.messages.push({
			role: "user",
			content: [{ type: "text", text: block }],
			timestamp: Date.now(),
		});
		return { messages: event.messages };
	});
}

export default function workExtension(pi: ExtensionAPI): void {
	if (!gateExtension("work", PLATFORM_SUPPORT)) return;
	registerWork(pi);
}
