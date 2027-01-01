/**
 * The progress card: the gateway's live status message for a running turn.
 * Progress frames arriving over the bridge compose a per-conversation
 * snapshot; the controller renders it through the pure renderer, posts it as
 * one silent Telegram message per conversation, updates it with throttled
 * edits, and — when the turn settles — stops editing, lets the reply path
 * deliver the final answer, then deletes the card once it has been visible
 * for a minimum dwell. The reference lifecycle is OpenClaw's Telegram
 * progress-mode draft (its draft stream gates, throttles, stops after
 * repeated preview failures, and schedules the delete behind a minimum
 * dwell); the tunable constants below mirror that draft's values.
 *
 * Best-effort discipline: every card path is detached and caught — a card
 * failure surfaces in this module's named lines (the handle logs its own
 * scrubbed send/edit/delete failures) and never throws into the reply flow.
 * The reply path itself is only observed here: `onTurnSettle` runs before
 * the reply is forwarded, so the freeze precedes the final send, and the
 * delete's dwell window guarantees the send lands inside it.
 *
 * One card per conversation: a turn whose predecessor's card is still
 * pending deletion resumes that card (the pending delete is canceled) —
 * the snapshot is the conversation's, not the turn's. Failure stop counts
 * per card lifecycle, so a resumed card edits again. A turn that dies
 * without a reply (its socket reconnects) settles on the reconnect, so no
 * card lingers forever.
 *
 * Config gate: streaming `mode` "progress" is the only live mode. Mode
 * "off" constructs an inert controller — every frame dropped with one
 * named line total, zero API calls, zero per-frame noise.
 */

import type { MessageRef, SendResult, SendTarget } from "./delivery.ts";
import type { ResolvedStreaming } from "./spec.ts";

/**
 * The first progress event waits this long before the card is created, so
 * short turns never flash a card; "tool" and "wait" events create
 * immediately instead.
 */
const GATE_DELAY_MS = 1500;

/** Minimum interval between two card edits in a DM conversation. */
const EDIT_THROTTLE_DM_MS = 1000;

/** Minimum interval between two card edits in a group conversation (the reference's group preview interval). */
const EDIT_THROTTLE_GROUP_MS = 4000;

/** Consecutive edit failures after which the card stops editing for its lifetime. */
const MAX_EDIT_FAILURES = 3;

/** Minimum time a card stays visible before the post-settle delete fires (the reference's dwell). */
const MIN_DWELL_MS = 4000;

/** Delay before the one delete retry after a failed delete (the reference's retry spacing). */
const DELETE_RETRY_MS = 4000;

/** One tool frame's stored activity line: the tool label plus its detail suffix. */
export interface ProgressToolLine {
	text: string;
	args?: string;
}

/**
 * The per-conversation snapshot the frames accumulate into: the lane key
 * seeds the label pool's deterministic pick, the headline is the latest
 * headline/wait text, the tool lines are stored regardless of the render
 * config (toolProgress only decides whether they render), and the plan
 * carries one checklist line per step with the session side's "[x] "/"[ ] "
 * prefixes.
 */
export interface ProgressSnapshot {
	laneKey: string;
	headline?: string;
	tools: ProgressToolLine[];
	plan?: string[];
}

/** The renderer's config: the resolved streaming values it reads. */
export interface ProgressRenderConfig {
	labels: string[];
	maxLines: number;
	maxLineChars: number;
	toolProgress: boolean;
}

/** One progress frame as the bridge client decodes it (the mirrored union). */
export interface ProgressFrame {
	type: "progress";
	kind: "start" | "tool" | "plan" | "headline" | "wait" | "finalize";
	label?: string;
	text?: string;
	args?: string;
}

/**
 * The conversation coordinates a progress frame rides: the active turn's
 * source (chat, forum topic when present, and account) — a frame with no
 * active turn cannot key a conversation and is dropped.
 */
export interface ProgressTurnSource {
	chatId: string;
	chatKind: "dm" | "group";
	topicId?: string;
	accountId?: string;
}

/** The delivery surface the controller drives (the handle's card slice). */
export interface ProgressCardHandle {
	sendCard(text: string, target: SendTarget): Promise<SendResult>;
	editCard(ref: MessageRef, text: string): Promise<"edited" | "unchanged" | "failed">;
	deleteMessage(ref: MessageRef): Promise<boolean>;
}

/** The hooks the bridge client forwards into. */
export interface ProgressController {
	onProgress(frame: ProgressFrame, source: ProgressTurnSource | undefined): void;
	onTurnSettle(source: ProgressTurnSource | undefined): void;
}

export interface ProgressControllerOptions {
	/** The resolved streaming config; `mode` gates the whole controller. */
	config: ResolvedStreaming;
	/** The delivery handle's card surface. */
	handle: ProgressCardHandle;
	/** Injectable clock seams; production defaults to the globals. */
	now?: () => number;
	setTimeout?: (fn: () => void, ms: number) => object;
	clearTimeout?: (timer: object) => void;
}

/** One conversation's card lifecycle state, keyed by lane key. */
interface CardState {
	laneKey: string;
	chatId: string;
	topicId?: string;
	group: boolean;
	headline?: string;
	tools: ProgressToolLine[];
	plan?: string[];
	gateTimer: object | undefined;
	creating: boolean;
	deleteOnCreate: boolean;
	cardRef: MessageRef | undefined;
	createdAt: number | undefined;
	lastEditAt: number | undefined;
	lastContent: string | undefined;
	pendingText: string | undefined;
	editTimer: object | undefined;
	editFailures: number;
	editsStopped: boolean;
	frozen: boolean;
	/** Whether the freeze came from a "finalize" frame (same turn still running) rather than a settle. */
	finalized: boolean;
	deleteTimer: object | undefined;
	deleteRetried: boolean;
}

/**
 * The fnv1a-style hash the reference uses to pick a label: the same lane
 * always hashes to the same pool index, so a conversation's card label is
 * stable for its lifetime.
 */
function fnv1a(value: string): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

/**
 * The lane key one conversation's frames park under: account and chat id,
 * plus the forum topic id when present — the same key the turn queue logs,
 * and the seed the label pool hashes over.
 */
function laneKeyOf(source: ProgressTurnSource): string {
	const account = source.accountId ?? "default";
	return source.topicId === undefined
		? `${account}:${source.chatId}`
		: `${account}:${source.chatId}:topic:${source.topicId}`;
}

/**
 * Middle-ellipsis one line to the character budget: ~45% head and ~45% tail
 * around the ellipsis, the reference's compaction shape.
 */
function compactLine(text: string, maxChars: number): string {
	const chars = Array.from(text);
	if (chars.length <= maxChars) return text;
	if (maxChars <= 1) return "…";
	const keep = maxChars - 1;
	const headLen = Math.max(1, Math.ceil(keep * 0.45));
	const tailLen = Math.max(1, keep - headLen);
	return `${chars.slice(0, headLen).join("")}…${chars.slice(chars.length - tailLen).join("")}`;
}

/**
 * Render one card snapshot to plain text (parse_mode rides a later wave, so
 * the label's bold is intent, not markup). Render order: label, headline,
 * tool lines, plan checklist, done summary. Every line compacts to
 * maxLineChars; the whole card fits maxLines, with the checklist and its
 * summary claiming their lines from the same budget and the oldest tool
 * lines trimming first. An empty snapshot renders the label-only card; an
 * empty pool with nothing to say renders the empty string (the controller
 * treats that as nothing to send).
 */
export function renderProgressCard(
	snapshot: ProgressSnapshot,
	config: ProgressRenderConfig,
): string {
	const compact = (text: string): string => compactLine(text, config.maxLineChars);
	const lines: string[] = [];
	let budget = Math.max(0, config.maxLines);
	if (config.labels.length > 0 && budget > 0) {
		lines.push(compact(config.labels[fnv1a(snapshot.laneKey) % config.labels.length] ?? ""));
		budget -= 1;
	}
	if (snapshot.headline !== undefined && snapshot.headline !== "" && budget > 0) {
		lines.push(compact(snapshot.headline));
		budget -= 1;
	}
	// The checklist and its summary claim their lines first; tool lines fill
	// whatever budget remains, oldest first out.
	const steps = snapshot.plan ?? [];
	let kept: string[] = [];
	let summary: string | undefined;
	if (steps.length > 0 && budget > 1) {
		kept = steps.slice(0, budget - 1);
		const done = steps.filter((step) => step.startsWith("[x] ")).length;
		summary = `${done} of ${steps.length} done`;
		budget -= kept.length + 1;
	}
	if (config.toolProgress && budget > 0) {
		for (const tool of snapshot.tools.slice(-budget)) {
			const line =
				tool.args === undefined || tool.args === "" ? tool.text : `${tool.text} · ${tool.args}`;
			lines.push(compact(line));
		}
	}
	for (const step of kept) lines.push(compact(step));
	if (summary !== undefined) lines.push(compact(summary));
	return lines.join("\n");
}

/**
 * Build the progress card controller. One instance drives every
 * conversation; state is keyed by the active turn's lane key.
 */
export function createProgressController(options: ProgressControllerOptions): ProgressController {
	const { config, handle } = options;
	const now = options.now ?? ((): number => Date.now());
	const setTimer = options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
	const clearTimer =
		options.clearTimeout ?? ((timer: object) => clearTimeout(timer as NodeJS.Timeout));
	const states = new Map<string, CardState>();
	let warnedDisabled = false;

	const warn = (message: string): void => {
		process.stderr.write(`torus gateway: ${message}\n`);
	};

	/** The card text a snapshot currently renders, or the empty string when there is nothing to say. */
	function renderState(state: CardState): string {
		const snapshot: ProgressSnapshot = {
			laneKey: state.laneKey,
			...(state.headline === undefined ? {} : { headline: state.headline }),
			tools: state.tools,
			...(state.plan === undefined ? {} : { plan: state.plan }),
		};
		return renderProgressCard(snapshot, config);
	}

	function clearEditTimer(state: CardState): void {
		if (state.editTimer !== undefined) {
			clearTimer(state.editTimer);
			state.editTimer = undefined;
			state.pendingText = undefined;
		}
	}

	/** Stop all mutation for the card's current lifecycle: the gate, pending edits, then silence. */
	function freeze(state: CardState, finalized: boolean): void {
		if (state.gateTimer !== undefined) {
			clearTimer(state.gateTimer);
			state.gateTimer = undefined;
		}
		clearEditTimer(state);
		state.frozen = true;
		state.finalized = finalized;
	}

	/** Cancel a pending delete and revive the card for a new turn of the same conversation. */
	function resume(state: CardState): void {
		state.frozen = false;
		state.finalized = false;
		state.deleteOnCreate = false;
		state.deleteRetried = false;
		state.editFailures = 0;
		state.editsStopped = false;
		if (state.deleteTimer !== undefined) {
			clearTimer(state.deleteTimer);
			state.deleteTimer = undefined;
		}
	}

	function runEdit(state: CardState, text: string): void {
		const ref = state.cardRef;
		if (ref === undefined || state.frozen || state.editsStopped) return;
		state.lastEditAt = now();
		state.lastContent = text;
		void handle
			.editCard(ref, text)
			.then((result) => {
				if (result === "failed") {
					state.editFailures += 1;
					if (state.editFailures >= MAX_EDIT_FAILURES) state.editsStopped = true;
					return;
				}
				state.editFailures = 0;
			})
			.catch(() => {
				// editCard resolves typed; the card path never throws through.
			});
	}

	/** Schedule the coalesced edit when the snapshot changed and the throttle allows. */
	function scheduleEdit(state: CardState): void {
		if (state.frozen || state.cardRef === undefined || state.editsStopped) return;
		const text = renderState(state);
		if (text === "" || text === state.lastContent) return;
		if (state.editTimer !== undefined) {
			state.pendingText = text;
			return;
		}
		const interval = state.group ? EDIT_THROTTLE_GROUP_MS : EDIT_THROTTLE_DM_MS;
		const last = state.lastEditAt ?? state.createdAt ?? now();
		const due = last + interval - now();
		if (due <= 0) {
			runEdit(state, text);
			return;
		}
		state.pendingText = text;
		state.editTimer = setTimer(() => {
			state.editTimer = undefined;
			const pending = state.pendingText;
			state.pendingText = undefined;
			if (pending !== undefined) runEdit(state, pending);
		}, due);
	}

	function startCreation(state: CardState): void {
		const text = renderState(state);
		if (text === "") return;
		state.creating = true;
		const target: SendTarget = {
			chatId: state.chatId,
			...(state.topicId === undefined ? {} : { topicId: state.topicId }),
		};
		void handle
			.sendCard(text, target)
			.then((result) => {
				state.creating = false;
				if (result.kind !== "sent") return;
				// A settle during the send window marked the card for deletion:
				// it lands now and goes out after its dwell.
				if (state.frozen && state.deleteOnCreate) {
					state.cardRef = { chatId: result.chatId, messageId: result.messageId };
					state.createdAt = now();
					state.lastEditAt = state.createdAt;
					state.lastContent = text;
					state.deleteOnCreate = false;
					scheduleDelete(state);
					return;
				}
				resume(state);
				state.cardRef = { chatId: result.chatId, messageId: result.messageId };
				state.createdAt = now();
				state.lastEditAt = state.createdAt;
				state.lastContent = text;
				scheduleEdit(state);
			})
			.catch(() => {
				// The handle logged the send failure; the card is abandoned
				// for this lifecycle and the reply path never learns of it.
				state.creating = false;
			});
	}

	/** Gate the card: immediate for tool/wait events, otherwise after the gate delay. */
	function ensureCard(state: CardState, immediate: boolean): void {
		if (state.creating || state.cardRef !== undefined) return;
		if (immediate) {
			if (state.gateTimer !== undefined) {
				clearTimer(state.gateTimer);
				state.gateTimer = undefined;
			}
			startCreation(state);
			return;
		}
		if (state.gateTimer !== undefined) return;
		state.gateTimer = setTimer(() => {
			state.gateTimer = undefined;
			startCreation(state);
		}, GATE_DELAY_MS);
	}

	function runDelete(state: CardState): void {
		state.deleteTimer = undefined;
		const ref = state.cardRef;
		if (ref === undefined) return;
		void handle
			.deleteMessage(ref)
			.then((accepted) => {
				// A card a next turn resumed keeps its state entry even when the
				// in-flight delete landed; only a still-frozen card's state retires.
				if (accepted && state.frozen && states.get(state.laneKey) === state) {
					states.delete(state.laneKey);
					return;
				}
				// One retry when the delete reports failure; a card the next
				// turn resumed does not retry the delete it canceled.
				if (!state.frozen || state.deleteRetried) return;
				state.deleteRetried = true;
				state.deleteTimer = setTimer(() => runDelete(state), DELETE_RETRY_MS);
			})
			.catch(() => {
				// deleteMessage resolves boolean; the card path never throws through.
			});
	}

	/** Schedule the post-settle delete: after the dwell, waiting out the remainder when the send beat it. */
	function scheduleDelete(state: CardState): void {
		if (state.cardRef === undefined) return;
		if (state.deleteTimer !== undefined) {
			clearTimer(state.deleteTimer);
			state.deleteTimer = undefined;
		}
		const age = now() - (state.createdAt ?? now());
		const wait = Math.max(0, MIN_DWELL_MS - age);
		state.deleteTimer = setTimer(() => runDelete(state), wait);
	}

	function acquire(source: ProgressTurnSource): CardState {
		const key = laneKeyOf(source);
		const existing = states.get(key);
		if (existing !== undefined) return existing;
		const state: CardState = {
			laneKey: key,
			chatId: source.chatId,
			...(source.topicId === undefined ? {} : { topicId: source.topicId }),
			group: source.chatKind === "group",
			tools: [],
			gateTimer: undefined,
			creating: false,
			deleteOnCreate: false,
			cardRef: undefined,
			createdAt: undefined,
			lastEditAt: undefined,
			lastContent: undefined,
			pendingText: undefined,
			editTimer: undefined,
			editFailures: 0,
			editsStopped: false,
			frozen: false,
			finalized: false,
			deleteTimer: undefined,
			deleteRetried: false,
		};
		states.set(key, state);
		return state;
	}

	const onProgress = (frame: ProgressFrame, source: ProgressTurnSource | undefined): void => {
		if (config.mode !== "progress") {
			if (!warnedDisabled) {
				warnedDisabled = true;
				warn("progress card disabled (streaming mode off)");
			}
			return;
		}
		if (source === undefined) {
			warn("progress frame with no active turn ignored");
			return;
		}
		const state = acquire(source);
		if (frame.kind === "finalize") {
			// Freeze keeps any pending delete: the settle still owns deletion.
			if (!state.frozen) freeze(state, true);
			return;
		}
		// A finalize-frozen card belongs to the still-running turn: later
		// frames of that turn drop. A settle-frozen card is the previous
		// turn's: this frame starts a new lifecycle for the same
		// conversation and the same message.
		if (state.frozen) {
			if (state.finalized) return;
			resume(state);
		}
		if (frame.kind === "tool" && (frame.text !== undefined || frame.label !== undefined)) {
			state.tools.push({
				text: frame.text ?? frame.label ?? "",
				...(frame.args === undefined ? {} : { args: frame.args }),
			});
		}
		if (frame.kind === "plan" && frame.text !== undefined) {
			const steps = frame.text.split("\n").filter((step) => step !== "");
			state.plan = steps.length > 0 ? steps : undefined;
		}
		if ((frame.kind === "headline" || frame.kind === "wait") && frame.text) {
			state.headline = frame.text;
		}
		ensureCard(state, frame.kind === "tool" || frame.kind === "wait");
		scheduleEdit(state);
	};

	const onTurnSettle = (source: ProgressTurnSource | undefined): void => {
		if (config.mode !== "progress" || source === undefined) return;
		const state = states.get(laneKeyOf(source));
		if (state === undefined) return;
		freeze(state, false);
		if (state.cardRef === undefined) {
			// The card is still being created: it deletes once the ref lands.
			// Otherwise there is no card at all: the state retires.
			if (state.creating) state.deleteOnCreate = true;
			else states.delete(state.laneKey);
			return;
		}
		scheduleDelete(state);
	};

	return { onProgress, onTurnSettle };
}
