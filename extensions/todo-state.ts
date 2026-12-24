/**
 * torus — todo state read/render shared by the entries that surface todos.
 *
 * The on-disk state shape and the model-facing renderers live here so the
 * compact and session-title entries never import the todo entry (todo/index.ts
 * imports this module back for its write path and tools).
 */

import path from "node:path";
import { torusContextBlock } from "./context-block.ts";
import { projectStateDir, readJson } from "./fsutil.ts";

export interface TodoItem {
	id?: string;
	content: string;
	status: "pending" | "in_progress" | "completed";
	priority?: "high" | "medium" | "low";
}

export interface TodoStats {
	/** Distinct items ever assigned an id, across every list in the session. */
	tracked: number;
	/** Ids of the items that ever reached completed, across every list in the session, in completion order. */
	completedIds: string[];
	nextId: number;
}

export interface TodoState {
	todos: TodoItem[];
	stats: TodoStats;
	done: number;
	pending: number;
}

/** What a write returns: the stored state plus whether the write changed it. */
export type TodoWriteResult = TodoState & {
	/** False when the write leaves the stored list as it was: open items equal in order, completed items as a set. */
	changed: boolean;
};

interface TodoFile {
	todos?: TodoItem[];
	stats?: Partial<Omit<TodoStats, "completedIds">> & { completedIds?: unknown };
}

export function todoDir(): string {
	return path.join(projectStateDir(), "todo");
}

/** Todos live under the current project's state dir, resolved per call — sessions can cd. */
export function todoFile(sessionId: string): string {
	return path.join(todoDir(), `${sessionId}.json`);
}

export function readTodoState(sessionId: string): TodoState {
	const parsed = readJson<TodoFile>(todoFile(sessionId), {});
	const todos = Array.isArray(parsed.todos) ? parsed.todos : [];
	const raw = parsed.stats ?? {};
	const stats: TodoStats = {
		tracked: Math.max(0, Number(raw.tracked) || 0),
		completedIds: Array.isArray(raw.completedIds)
			? [...new Set(raw.completedIds.filter((id): id is string => typeof id === "string"))]
			: [],
		nextId: Math.max(1, Number(raw.nextId) || 1),
	};
	const done = todos.filter((t) => t.status === "completed").length;
	return { todos, stats, done, pending: todos.length - done };
}

/** Sort key for stored ids (`t1`, `t2`, ...): numeric, so `t10` follows `t9`. */
function idOrder(a: string, b: string): number {
	return Number(a.slice(1)) - Number(b.slice(1)) || a.localeCompare(b);
}

/**
 * Model-facing list body, shared by the context block and the tool's text result
 * so a write reads back in the form the next turn shows it: open items in list
 * order with the status spelled out as the enum the write takes (a bare glyph
 * has no legend), then the completed items collapsed to their ids.
 */
export function todoLines(todos: readonly TodoItem[]): string[] {
	const lines = todos
		.filter((t) => t.status !== "completed")
		.map((t) => `- ${t.status} ${t.id ?? "?"} (${t.priority ?? "medium"}) ${t.content}`);
	const done = todos
		.filter((t) => t.status === "completed")
		.map((t) => t.id ?? "?")
		.sort(idOrder);
	if (done.length > 0) lines.push(`completed: ${done.join(", ")}`);
	return lines;
}

/**
 * Data-only todo lines for session titling: items in list order with the status
 * spelled out and no agent instructions — the context block's header would steer
 * a titler instead of informing it.
 */
export function todoTitleLines(sessionId: string | null): string[] {
	if (!sessionId) return [];
	return readTodoState(sessionId).todos.map((t) => `- ${t.status} ${t.id ?? "?"} ${t.content}`);
}

const BLOCK_HEADER = [
	"Snapshot of the session's task list, re-sent every turn: a status report, not a",
	"request. Open items come first in list order (work them top-down, one in_progress at a time);",
	"completed items collapse to their ids. A write replaces the open items: send only the pending and",
	"in_progress items with their ids. Completed items are kept across writes, omitted pending items are",
	'removed, status "dropped" removes one explicitly, and once every item is completed the list closes',
	"and the next write starts fresh.",
].join("\n");

export function todoContextBlock(sessionId: string | null): string {
	if (!sessionId) return "";
	const { todos } = readTodoState(sessionId);
	if (todos.length === 0) return "";
	if (todos.every((t) => t.status === "completed")) {
		return torusContextBlock(
			"todos",
			`Every item completed (${todos.length} of ${todos.length}): the list is closed and the next torus_todowrite starts a fresh list`,
		);
	}
	return torusContextBlock("todos", `${BLOCK_HEADER}\n${todoLines(todos).join("\n")}`);
}
