import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { projectStateDir, pruneOrphanSessionFiles, readJson } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { sessionFileExists } from "../sessions/index.ts";
import { CURRENT_SESSION, setSharedState } from "../shared-state.ts";
import { setTorusChip } from "../statusline-chip.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

const STRIKE_ON = "\x1b[9m";
const STRIKE_OFF = "\x1b[29m";

const ORPHAN_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Paraphrase match floor for containment similarity between two items. */
const MATCH_FLOOR = 0.8;

export interface TodoItem {
	id?: string;
	content: string;
	status: "pending" | "in_progress" | "completed";
	priority?: "high" | "medium" | "low";
}

/** Write shape: status "dropped" removes the matched item instead of updating it. */
export type TodoInput = Omit<TodoItem, "status"> & { status: TodoItem["status"] | "dropped" };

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

function todoDir(): string {
	return path.join(projectStateDir(), "todo");
}

/** Todos live under the current project's state dir, resolved per call — sessions can cd. */
function todoFile(sessionId: string): string {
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

export function readTodos(sessionId: string): TodoItem[] {
	return readTodoState(sessionId).todos;
}

function persistTodos(sessionId: string, todos: TodoItem[], stats: TodoStats): void {
	const file = todoFile(sessionId);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify({ todos, stats }, null, 2), "utf8");
	pruneTodoOrphans();
}

function normTokens(content: string): string[] {
	return content
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
}

function containment(a: string[], b: string[]): number {
	if (a.length === 0 || b.length === 0) return 0;
	const setB = new Set(b);
	const hits = a.filter((t) => setB.has(t)).length;
	return hits / Math.min(a.length, b.length);
}

function completedIdsOf(items: TodoItem[]): string[] {
	return items.flatMap((t) => (t.status === "completed" && t.id ? [t.id] : []));
}

/**
 * Whether two stored lists describe the same state: open items equal in order,
 * completed items equal as a set. Retained completed items are appended in
 * stored order, so their position carries no state.
 */
function sameList(a: readonly TodoItem[], b: readonly TodoItem[]): boolean {
	const key = (t: TodoItem): string =>
		JSON.stringify([t.id ?? "?", t.status, t.priority ?? "", t.content]);
	const same = (x: string[], y: string[]) => x.length === y.length && x.every((v, i) => v === y[i]);
	const isOpen = (t: TodoItem) => t.status !== "completed";
	return (
		same(a.filter(isOpen).map(key), b.filter(isOpen).map(key)) &&
		same(
			a
				.filter((t) => !isOpen(t))
				.map(key)
				.sort(),
			b
				.filter((t) => !isOpen(t))
				.map(key)
				.sort(),
		)
	);
}

/**
 * Merge a write against the stored list. Matching is by id first,
 * then exact normalized content, then containment similarity, so a paraphrase
 * updates the original item instead of forking a duplicate. Omitted completed
 * items are retained while the list has open items (writes carry the open items
 * only, so finished work survives a rewrite that leaves it out); once every
 * stored item is completed the list is closed and omitted items are no longer
 * re-attached, so the next write starts a fresh list. Omitted pending items are
 * removed as intentional; status "dropped" removes explicitly; an empty write
 * clears everything.
 */
export function writeTodos(sessionId: string, incoming: TodoInput[]): TodoWriteResult {
	const state = readTodoState(sessionId);
	let nextId = state.stats.nextId;
	const clearing = incoming.length === 0;
	/** Stored list with every item completed: closed, so omitted items are not re-attached. */
	const listWasDone = state.todos.length > 0 && state.pending === 0;

	const prev = state.todos.map((t) => (t.id ? t : { ...t, id: `t${nextId++}` }));
	const pool = prev.map((item) => ({
		item,
		norm: normTokens(item.content).join(" "),
		tokens: normTokens(item.content),
		used: false,
	}));

	const findMatch = (candidate: TodoInput): number => {
		const norm = normTokens(candidate.content).join(" ");
		let idx = candidate.id ? pool.findIndex((p) => !p.used && p.item.id === candidate.id) : -1;
		if (idx >= 0) return idx;
		if (norm) {
			idx = pool.findIndex((p) => !p.used && p.norm === norm);
			if (idx >= 0) return idx;
		} else {
			return -1;
		}
		const ctokens = normTokens(candidate.content);
		let best = -1;
		let bestScore = MATCH_FLOOR;
		for (const [i, p] of pool.entries()) {
			if (p.used) continue;
			const score = Math.max(containment(ctokens, p.tokens), containment(p.tokens, ctokens));
			if (score > bestScore) {
				best = i;
				bestScore = score;
			}
		}
		return best;
	};

	const merged: TodoItem[] = [];

	for (const input of incoming) {
		const idx = findMatch(input);
		const match = idx >= 0 ? pool[idx] : null;
		if (match) match.used = true;
		if (input.status === "dropped") continue;
		if (match) {
			const priority = input.priority ?? match.item.priority;
			merged.push({
				id: match.item.id,
				content: input.content,
				status: input.status,
				...(priority ? { priority } : {}),
			});
		} else {
			merged.push({
				id: `t${nextId++}`,
				content: input.content,
				status: input.status,
				...(input.priority ? { priority: input.priority } : {}),
			});
		}
	}

	for (const p of pool) {
		if (p.used) continue;
		if (!clearing && !listWasDone && p.item.status === "completed") merged.push(p.item);
	}

	const done = merged.filter((t) => t.status === "completed").length;
	const stats: TodoStats = {
		tracked: Math.max(state.stats.tracked, nextId - 1),
		// Stored completed items can leave the list in this write (dropped, omitted at the
		// close boundary, cleared), so the stored list banks into the all-time set too.
		completedIds: [
			...new Set([...state.stats.completedIds, ...completedIdsOf(prev), ...completedIdsOf(merged)]),
		],
		nextId,
	};
	persistTodos(sessionId, merged, stats);
	return {
		todos: merged,
		stats,
		done,
		pending: merged.length - done,
		changed: !sameList(prev, merged),
	};
}

/** Orphan-only GC: never age-prune. */
export function pruneTodoOrphans(
	exists: (sessionId: string) => boolean | null = sessionFileExists,
): number {
	return pruneOrphanSessionFiles(todoDir(), exists, ORPHAN_MIN_AGE_MS);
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
	"[torus todos — snapshot of the session's task list, re-sent every turn: a status report, not a",
	"request. Open items come first in list order (work them top-down, one in_progress at a time);",
	"completed items collapse to their ids. A write replaces the open items: send only the pending and",
	"in_progress items with their ids. Completed items are kept across writes, omitted pending items are",
	'removed, status "dropped" removes one explicitly, and once every item is completed the list closes',
	"and the next write starts fresh.]",
].join("\n");

export function todoContextBlock(sessionId: string | null): string {
	if (!sessionId) return "";
	const { todos } = readTodoState(sessionId);
	if (todos.length === 0) return "";
	if (todos.every((t) => t.status === "completed")) {
		return `[torus todos — every item completed (${todos.length} of ${todos.length}): the list is closed and the next torus_todowrite starts a fresh list]`;
	}
	return `${BLOCK_HEADER}\n${todoLines(todos).join("\n")}`;
}

function currentSession(ctx?: ExtensionContext): string | null {
	if (ctx) {
		const id = ctx.sessionManager.getSessionId();
		setSharedState(CURRENT_SESSION, id);
		return id;
	}
	return ((globalThis as Record<symbol, unknown>)[CURRENT_SESSION] as string | null) ?? null;
}

function chipText(state: TodoState): string | undefined {
	if (state.pending === 0 && state.todos.length === 0) return undefined;
	return `todo:${state.done}/${state.done + state.pending}`;
}

const todoWriteTool = defineTool({
	name: "torus_todowrite",
	label: "Torus TodoWrite",
	description:
		'Replace the open items of the session todo list: send the pending and in_progress items with their ids. Completed items are kept while the list has open items, so leave them out; items match prior ones by id, then content, so paraphrases update instead of duplicating. Omitted pending items are removed; status "dropped" removes one explicitly; an empty list clears everything. Once every item is completed the list closes and the next write starts fresh (re-including one by id carries it across). The result reads "no change" when the write leaves the list as it was.',
	parameters: Type.Object({
		todos: Type.Array(
			Type.Object({
				id: Type.Optional(Type.String()),
				content: Type.String(),
				status: Type.Union([
					Type.Literal("pending"),
					Type.Literal("in_progress"),
					Type.Literal("completed"),
					Type.Literal("dropped"),
				]),
				priority: Type.Optional(
					Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]),
				),
			}),
			{ maxItems: 30 },
		),
	}),
	renderResult(result, { expanded }, theme) {
		const state = ((result.details ?? {}) as { state?: TodoState }).state;
		if (!state || state.todos.length === 0) {
			return new Text(theme.fg("dim", "todos cleared ●"), 0, 0);
		}
		const summary = `${theme.bold("todos")} ${theme.fg("success", `● ${state.done}`)} ${theme.fg("dim", `/ ${state.todos.length}`)}`;
		if (!expanded && state.todos.length > 6) {
			return new Text(`${summary} ${theme.fg("dim", "(expand for the list)")}`, 0, 0);
		}
		const lines = state.todos.map((t) => {
			const prio =
				t.priority === "high"
					? theme.fg("error", "!")
					: t.priority === "low"
						? theme.fg("dim", "·")
						: " ";
			if (t.status === "completed") {
				return `${prio} ${theme.fg("success", "●")} ${STRIKE_ON}${theme.fg("dim", `${t.id ?? "?"} ${t.content}`)}${STRIKE_OFF}`;
			}
			if (t.status === "in_progress") {
				return `${prio} ${theme.fg("warning", "◐")} ${theme.bold(`${t.id ?? "?"} ${t.content}`)}`;
			}
			return `${prio} ${theme.fg("dim", "○")} ${t.id ?? "?"} ${t.content}`;
		});
		return new Text(`${summary}\n${lines.join("\n")}`, 0, 0);
	},
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		const sessionId = currentSession(ctx);
		if (!sessionId) {
			return {
				content: [{ type: "text", text: "no session id — todos unavailable" }],
				details: {},
				isError: true,
			};
		}
		const state = writeTodos(sessionId, params.todos);
		setTorusChip("torus:todo", chipText(state));
		return {
			content: [
				{
					type: "text",
					text:
						state.todos.length === 0
							? `cleared · ${state.stats.completedIds.length}/${state.stats.tracked} completed all-time`
							: state.changed
								? `${state.pending} pending · ${state.done}/${state.todos.length} completed\n${todoLines(state.todos).join("\n")}`
								: `no change · ${state.pending} pending · ${state.done}/${state.todos.length} completed`,
				},
			],
			details: { state },
		};
	},
});

export function registerTodo(pi: ExtensionAPI): void {
	pi.registerTool(todoWriteTool);

	pi.on("session_start", (_event, ctx) => {
		currentSession(ctx);
		const sessionId = currentSession();
		if (!sessionId) return;
		setTorusChip("torus:todo", chipText(readTodoState(sessionId)));
	});

	pi.on("context", (event) => {
		const block = todoContextBlock(currentSession());
		if (!block) return undefined;
		event.messages.push({
			role: "user",
			content: [{ type: "text", text: block }],
			timestamp: Date.now(),
		});
		return { messages: event.messages };
	});
}

export default function todoExtension(pi: ExtensionAPI): void {
	if (!gateExtension("todo", PLATFORM_SUPPORT)) return;
	registerTodo(pi);
}
