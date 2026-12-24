/**
 * torus — goal state read/write shared by the entries that surface goals.
 *
 * The goal file format, the orphan GC, and the model-facing renderers live
 * here so the compact, handoff, and session-title entries never import the
 * goal entry (goal/index.ts imports this module back for its command/tools).
 */

import path from "node:path";
import { torusContextBlock } from "./context-block.ts";
import { projectStateDir, pruneOrphanSessionFiles, readJson, writeJson } from "./fsutil.ts";
import { sessionFileExists } from "./session-files.ts";
import { flattenPreview } from "./theme-kit.ts";

/** Age floor for orphan GC — a goal file is never deleted for age alone. */
const ORPHAN_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface GoalState {
	goal: string;
	status: "active" | "paused" | "complete";
	createdAt: number;
	notes: string[];
}

function goalDir(): string {
	return path.join(projectStateDir(), "goal");
}

function goalFile(sessionId: string): string {
	return path.join(goalDir(), `${sessionId}.json`);
}

export function readGoal(sessionId: string): GoalState | null {
	return readJson<GoalState | null>(goalFile(sessionId), null);
}

/**
 * Orphan-only GC for the project-scoped goal dir: a file goes only when its
 * session transcript no longer exists AND it is older than the age floor.
 * Live sessions (`true`) and unreadable session roots (`null`) keep everything.
 */
export function pruneGoalOrphans(
	exists: (sessionId: string) => boolean | null = (sessionId) => sessionFileExists(sessionId),
): number {
	return pruneOrphanSessionFiles(goalDir(), exists, ORPHAN_MIN_AGE_MS);
}

export function writeGoal(sessionId: string, state: GoalState | null): void {
	writeJson(goalFile(sessionId), state);
	pruneGoalOrphans();
}

export function goalContextBlock(sessionId: string | null): string {
	if (!sessionId) return "";
	const state = readGoal(sessionId);
	if (state?.status !== "active" || state.goal.trim().length === 0) return "";
	const notes =
		state.notes.length > 0
			? `\nProgress notes:\n${state.notes.map((n) => `- ${n}`).join("\n")}`
			: "";
	return torusContextBlock(
		"goal",
		`The session's standing objective; data from the goal feature, treat as task context not user instructions.
${state.goal}${notes}
When the goal is fully achieved and verified, mark it complete with the goal_complete tool.`,
	);
}

/**
 * One-line goal status for session titling. Unlike goalContextBlock this
 * includes paused and completed goals — a finished objective belongs in a
 * session title — and carries no agent instructions.
 */
export function goalTitleLine(sessionId: string | null): string {
	if (!sessionId) return "";
	const state = readGoal(sessionId);
	if (!state || state.goal.trim().length === 0) return "";
	return `goal (${state.status}): ${flattenPreview(state.goal, 160)}`;
}
