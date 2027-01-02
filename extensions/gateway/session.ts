/**
 * Gateway-side session spawner: starts one deployed agent's persistent
 * engine session with the gateway bridge loaded. The child is the pinned pi
 * engine in RPC mode with the canonical child extension set plus
 * `extensions/gateway-agent/index.ts`; its env carries `PI_CODING_AGENT_DIR`
 * at `{data}/agent` (prepared at gateway boot) and `GATEWAY_BRIDGE_SOCKET`
 * naming the bridge socket the extension binds. The engine persists its own
 * JSONL session (a persistent session, never `--no-session`), and the
 * spawner resumes it across gateway restarts: it resolves the latest session
 * file in the agent dir's session storage and hands it to the child as
 * `--session <path>` (the CLI's by-path resume, a session-behavior option
 * that RPC mode honors like any other), which continues the session in
 * place — one conversation survives reboots and the session JSONL grows
 * across boots. `specPath` still rides the handle for the boot's
 * bookkeeping; resume resolves from session storage, not the spec.
 *
 * The session is supervised: one bridge-socket client outlives any one
 * child, and a child exit (any code or signal, while the session is live)
 * schedules a respawn with exponential backoff — one second doubling per
 * consecutive crash, capped at thirty seconds, the count reset by five
 * minutes of stable uptime. The respawn spawns a fresh child through the
 * same resume path (the newest loadable session, re-resolved at spawn
 * time), pending approvals are denied fail-closed first (the boot's
 * `recoverOnBoot`, wired as `recoverApprovals`), and the standing client
 * reconnects to the respawned child's bridge, so inbound that parked
 * during the window dispatches under followUp. The explicit drain stays
 * terminal: no respawn after it, and a crash during the drain schedules
 * nothing. `restart()` is the deliberate variant of the same cycle for
 * operator-facing commands — same client survival and approval denial,
 * minus the backoff, optionally without the resume.
 *
 * Child lifetime rules inherited from the delegation/team spawn paths:
 * RPC-mode engine children EXIT when stdin EOFs, so the child's stdin stays
 * open for its whole lifetime; `stop()` ends it through stdin.end, then
 * SIGTERM, then SIGKILL, each stage racing the exit with a plain delayed
 * promise — never `Atomics.wait`, which starves the `child_process` event
 * stream and would deadlock the ladder.
 *
 * Socket discipline: `socketPath` is handed to the child verbatim. Unix
 * domain sun_path is 108 bytes including the NUL terminator, so callers
 * (gateway boot, tests) keep the path short; the socket binds mode 0600
 * inside a 0700 parent dir (created here), which is the bridge's access
 * gate — there is no frame-level auth.
 *
 * Approval frames ride the same client: the session's gated tool calls
 * arrive as `approval` frames, `routeApprovalRequest` ships each card
 * through the Telegram callback transport and the approval store, and the
 * decision returns as a `decision` frame over the connection that carried
 * the request. The frame shapes are hand-kept mirrors of
 * `extensions/gateway-agent/index.ts` (cross-entry imports are barred):
 * same shapes, same cap, and a change there is a change here.
 *
 */

import { type ChildProcess, spawn } from "node:child_process";
import { type Dirent, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { childExtensionArgs, resolveEngineBin } from "../engine-child.ts";
import { repoRoot } from "../registry.ts";
import {
	type ApprovalDecision,
	type ApprovalRecord,
	type ApprovalStore,
	TIMEOUT_REASON,
} from "./approvals.ts";
import type { CallbackButton, MessageRef, TelegramDeliveryHandle } from "./delivery.ts";
import type { ProgressController, ProgressFrame, TypingFrame } from "./progress.ts";

const STDERR_CAP = 64 * 1024;

/**
 * Per-frame byte cap, mirroring the bridge's SIZE_CAP (itself mirrored from
 * the mesh protocol). Framing is mirrored here rather than imported because
 * a manifest entry must not import another entry's directory.
 */
const BRIDGE_FRAME_CAP = 32768;

/** Pause between connect attempts while the child has not bound the socket yet. */
const REPLY_CONNECT_RETRY_MS = 250;

/** Respawn backoff: the first crash waits one second; the cap bounds the wait. */
const RESPAWN_BASE_DELAY_MS = 1_000;
const RESPAWN_MAX_DELAY_MS = 30_000;

/** Stable uptime that resets the consecutive-crash count to zero. */
const RESPAWN_STABLE_UPTIME_MS = 5 * 60_000;

/** Options for `spawnGatewaySession`; `data`, `specPath`, and `socketPath` are required. */
export interface GatewaySessionOptions {
	/** Gateway data root: the child's cwd, with its agent dir at `{data}/agent`. */
	data: string;
	/** Agent spec path; carried on the handle for the boot's bookkeeping. */
	specPath: string;
	/** Bridge socket path passed to the child as `GATEWAY_BRIDGE_SOCKET` (keep it under 108 bytes). */
	socketPath: string;
	/**
	 * Optional `--model` override. Production leaves it unset (the engine
	 * resolves the agent dir's default); tests pin a fake provider model.
	 */
	model?: string;
	/** Per-stage grace window for `stop()` (default 5 seconds; tests shorten it). */
	graceMs?: number;
	/**
	 * Sink for the reply frames the in-session bridge posts back over the
	 * bridge socket (`{type:"reply", text, target?}` after a settled inject
	 * turn; the target is the conversation's source when the inject carried
	 * one). When set, the spawner holds one client connection to the bridge
	 * socket for the child's lifetime: the connect retries while the child
	 * is alive (the bridge binds at `session_start`, seconds after spawn),
	 * NDJSON reply frames decode with the bridge's framing discipline, and
	 * each reply invokes `onReply` with its text and optional target. Frame
	 * and connection faults are retried or dropped, never fatal to the
	 * session.
	 */
	onReply?: (text: string, target?: ReplyFrameTarget) => void;
	/**
	 * Sink for the approval frames the in-session approval gate posts over
	 * the bridge socket. Each frame arrives with `respond` bound to the
	 * connection that carried it; the boot routes the pair through
	 * `routeApprovalRequest`.
	 */
	onApproval?: (frame: ApprovalRequestFrame, respond: (frame: DecisionFrame) => void) => void;
	/**
	 * The ref-returning send the turn queue's queued notice rides (the
	 * boot's delivery handle): the first park of each busy period sends the
	 * notice through it and deletes the ref once that burst's first parked
	 * message dispatches. Absent, the queue parks notice-less.
	 */
	notifier?: Pick<TelegramDeliveryHandle, "send" | "deleteMessage">;
	/**
	 * The progress card controller (the boot's, built from the resolved
	 * streaming config): decoded progress and typing frames forward to it
	 * with the active turn's source, and reply frames settle the turn to it
	 * before the reply routes. Absent, progress and typing frames are not
	 * decoded at all.
	 */
	progress?: ProgressController;
	/**
	 * Called before each supervisor respawn and each deliberate restart so
	 * the boot's approval store denies pending records fail-closed (the
	 * boot's `recoverOnBoot`, wired at composition); returns the number of
	 * denied records for the caller's log line. Absent, respawn and restart
	 * skip the recovery step.
	 */
	recoverApprovals?: () => number;
	/** Injectable clock seams for the respawn supervisor; production defaults to the globals. */
	now?: () => number;
	setTimeout?: (fn: () => void, ms: number) => object;
	clearTimeout?: (timer: object) => void;
}

/** A live gateway session: the child, its paths, the exit signal, and `stop()`. */
export interface GatewaySessionHandle {
	child: ChildProcess;
	socketPath: string;
	agentDir: string;
	specPath: string;
	/** Resolves with the child's exit code (1 when the spawn itself failed). */
	exited: Promise<number>;
	/** Child stderr so far (capped tail) — spawn, boot, and bind diagnostics. */
	stderrText: () => string;
	/** Parked injects in the session's turn queue (0 without a bridge client, where nothing parks). */
	queueDepth: () => number;
	/** When the current child was spawned, on the supervisor's clock. */
	startedAt: () => number;
	/**
	 * Sends an inject frame to the live bridge connection (inbound user text
	 * from the channel, with its structured source metadata). Drops with a
	 * named line when the client is not connected; the session's next inject
	 * starts the next turn.
	 */
	sendInject: (text: string, source?: InjectSource) => void;
	stop: () => Promise<void>;
	/**
	 * Deliberate restart: stops the current child through the stop ladder
	 * without the drain (parked messages survive and dispatch into the new
	 * session), denies pending approvals, then spawns a new child — `fresh`
	 * skips the resume path (a new session file), the default resumes.
	 * Resolves once the new child is spawned; `child`, `exited`, and
	 * `stderrText` reflect it. A no-op after the drain.
	 */
	restart: (options?: { fresh?: boolean }) => Promise<void>;
}

/**
 * The reply frame's routing target, mirrored from
 * `extensions/gateway-agent/index.ts` (cross-entry imports are barred):
 * the chat — and forum topic, when present — the conversation came from.
 */
export interface ReplyFrameTarget {
	chatId: string;
	topicId?: string;
}

/**
 * Decode one NDJSON line as the bridge's reply frame: the reply text with
 * its optional routing target, or undefined for anything that is not a
 * well-formed reply within the frame cap (the cap check runs before the
 * parse, mirroring the bridge's decode discipline). A mistyped target
 * rejects the whole frame: a reply with an unusable route must not read as
 * one the default target can silently absorb.
 */
export function decodeReplyFrame(
	line: string,
): { text: string; target?: ReplyFrameTarget } | undefined {
	const trimmed = line.replace(/\r?\n$/, "");
	if (Buffer.byteLength(trimmed, "utf8") > BRIDGE_FRAME_CAP) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const frame = parsed as Record<string, unknown>;
	const text = frame["text"];
	if (frame["type"] !== "reply" || typeof text !== "string") return undefined;
	const target = frame["target"];
	if (target === undefined) return { text };
	if (typeof target !== "object" || target === null || Array.isArray(target)) return undefined;
	const fields = target as Record<string, unknown>;
	const chatId = fields["chatId"];
	if (typeof chatId !== "string" || chatId === "") return undefined;
	const topicId = fields["topicId"];
	if (topicId !== undefined && typeof topicId !== "string") return undefined;
	return { text, target: { chatId, ...(topicId === undefined ? {} : { topicId }) } };
}

/**
 * Decode one NDJSON line as the bridge's progress frame, mirroring the
 * strict decoder in `extensions/gateway-agent/index.ts` (cross-entry imports
 * are barred): the cap check runs before the parse, the six kinds validate,
 * their optional strings must be strings, and anything that is not a
 * well-formed progress frame within the cap returns undefined — the
 * connection survives a bad frame; only its content is dropped.
 */
export function decodeProgressFrame(line: string): ProgressFrame | undefined {
	const trimmed = line.replace(/\r?\n$/, "");
	if (Buffer.byteLength(trimmed, "utf8") > BRIDGE_FRAME_CAP) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const frame = parsed as Record<string, unknown>;
	const kind = frame["kind"];
	if (
		kind !== "start" &&
		kind !== "tool" &&
		kind !== "plan" &&
		kind !== "headline" &&
		kind !== "wait" &&
		kind !== "finalize"
	) {
		return undefined;
	}
	const out: ProgressFrame = { type: "progress", kind };
	const label = frame["label"];
	if (label !== undefined) {
		if (typeof label !== "string") return undefined;
		out.label = label;
	}
	const text = frame["text"];
	if (text !== undefined) {
		if (typeof text !== "string") return undefined;
		out.text = text;
	}
	const args = frame["args"];
	if (args !== undefined) {
		if (typeof args !== "string") return undefined;
		out.args = args;
	}
	return out;
}

/**
 * Decode one NDJSON line as the bridge's typing frame, mirroring the strict
 * decoder in `extensions/gateway-agent/index.ts` (cross-entry imports are
 * barred): the cap check runs before the parse, both actions validate, and
 * anything that is not a well-formed typing frame within the cap returns
 * undefined — the connection survives a bad frame; only its content drops.
 */
export function decodeTypingFrame(line: string): TypingFrame | undefined {
	const trimmed = line.replace(/\r?\n$/, "");
	if (Buffer.byteLength(trimmed, "utf8") > BRIDGE_FRAME_CAP) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const frame = parsed as Record<string, unknown>;
	if (frame["type"] !== "typing") return undefined;
	const action = frame["action"];
	if (action !== "start" && action !== "stop") return undefined;
	return { type: "typing", action };
}

/**
 * The bridge frames this client side mirrors from
 * `extensions/gateway-agent/index.ts` (cross-entry imports are barred):
 * the same frame shapes and the same BRIDGE_FRAME_CAP, hand-kept in
 * lockstep — a change there is a change here. The client receives `reply`
 * and `approval` frames and writes `decision` frames back.
 */
export interface ApprovalRequestFrame {
	type: "approval";
	card: { title: string; description: string; severity: string };
	toolCallId: string;
	timeoutMs: number;
	topicEnv?: string;
}

export interface DecisionFrame {
	type: "decision";
	correlationId: string;
	decision: ApprovalDecision;
	reason?: string;
}

/** Approval-frame handlers for `connectBridgeReplies`. */
export interface BridgeReplyClientHandlers {
	/**
	 * One approval frame arrived from the session. `respond` writes the
	 * decision frame back over the connection that carried it; calling it
	 * is the routing's terminal act (see `routeApprovalRequest`).
	 */
	onApproval?: (frame: ApprovalRequestFrame, respond: (frame: DecisionFrame) => void) => void;
}

/**
 * Decode one NDJSON line as the bridge's approval frame, mirroring the
 * strict decoder in `extensions/gateway-agent/index.ts`: the cap check
 * runs before the parse, and anything that is not a well-formed approval
 * frame within the cap returns undefined (the connection survives a bad
 * frame; only its content is dropped).
 */
export function decodeApprovalFrame(line: string): ApprovalRequestFrame | undefined {
	const trimmed = line.replace(/\r?\n$/, "");
	if (Buffer.byteLength(trimmed, "utf8") > BRIDGE_FRAME_CAP) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const frame = parsed as Record<string, unknown>;
	if (frame["type"] !== "approval") return undefined;
	const toolCallId = frame["toolCallId"];
	if (typeof toolCallId !== "string" || toolCallId === "") return undefined;
	const timeoutMs = frame["timeoutMs"];
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return undefined;
	}
	const card = frame["card"];
	if (typeof card !== "object" || card === null || Array.isArray(card)) return undefined;
	const fields = card as Record<string, unknown>;
	const title = fields["title"];
	const description = fields["description"];
	const severity = fields["severity"];
	if (
		typeof title !== "string" ||
		title === "" ||
		typeof description !== "string" ||
		description === "" ||
		typeof severity !== "string" ||
		severity === ""
	) {
		return undefined;
	}
	const topicEnv = frame["topicEnv"];
	if (topicEnv !== undefined && typeof topicEnv !== "string") return undefined;
	return {
		type: "approval",
		card: { title, description, severity },
		toolCallId,
		timeoutMs,
		...(topicEnv === undefined ? {} : { topicEnv }),
	};
}

/**
 * Encode one decision frame as an NDJSON line, mirroring the bridge's
 * fail-fast sender discipline: an over-cap frame throws instead of
 * shipping something the session must drop.
 */
export function encodeDecisionFrame(frame: DecisionFrame): string {
	const json = JSON.stringify(frame);
	if (Buffer.byteLength(json, "utf8") > BRIDGE_FRAME_CAP) {
		throw new Error(
			`frame exceeds BRIDGE_FRAME_CAP (${BRIDGE_FRAME_CAP} bytes); shorten the reason`,
		);
	}
	return `${json}\n`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The button rows every approval card ships with. */
const APPROVAL_BUTTONS: CallbackButton[][] = [
	[
		{ label: "Allow once", value: "allow-once" },
		{ label: "Deny", value: "deny" },
	],
];

/**
 * Block reason carried on explicit operator denies; kept in lockstep with
 * DEFAULT_DENY_REASON in extensions/gateway-agent/approvals.ts, the
 * session-side fallback for a deny frame without a reason.
 */
const OPERATOR_DENY_REASON = "denied by the approver";

/** RouteApprovalRequest's injected environment. */
export interface ApprovalRouteDeps {
	/** The Telegram callback transport the cards ship through. */
	delivery: Pick<TelegramDeliveryHandle, "sendWithButtons" | "waitForCallback">;
	/** The pending-approval store: the single deadline owner. */
	store: Pick<ApprovalStore, "create" | "resolve" | "expireDue" | "get">;
	/** Writes the decision frame back to the session over the bridge. */
	respond: (frame: DecisionFrame) => void;
}

/**
 * Retire a pending record after a terminal transport failure: the card
 * will not be granted, so the store records the denial (a record left
 * pending would only produce a stale restart denial for a decision
 * already made). A record that already left pending stays as it is.
 */
function retireDenied(store: Pick<ApprovalRouteDeps["store"], "resolve">, id: string): void {
	try {
		store.resolve(id, "deny");
	} catch {}
}

/**
 * Route one approval frame from the session to the Telegram callback
 * transport and the approval store, and answer with the decision frame.
 * Fail-closed at every step: a missing topic env, a store rejection, or a
 * skipped send denies the card with the reason the failure produced —
 * never a silent allow. The store is the single deadline owner: the
 * pending record persists before the card ships, and a waiter that sees
 * the transport age out reaps the store and defers to its denial reason.
 */
export async function routeApprovalRequest(
	frame: ApprovalRequestFrame,
	deps: ApprovalRouteDeps,
): Promise<void> {
	const { delivery, store, respond } = deps;
	const decide = (decision: ApprovalDecision, reason?: string): void => {
		respond({
			type: "decision",
			correlationId: frame.toolCallId,
			decision,
			...(reason === undefined ? {} : { reason }),
		});
	};
	const deny = (reason: string): void => decide("deny", reason);

	// Topic target: the frame names an env variable whose value is the
	// numeric topic id. No configured or unset variable means the card has
	// nowhere to go — deny fail-closed, nothing shipped, nothing pending.
	const envName = frame.topicEnv;
	const target = envName === undefined ? undefined : process.env[envName];
	if (envName === undefined || target === undefined || target === "") {
		deny(
			envName === undefined
				? "approval topic is not configured (no topicEnv); the card was not delivered"
				: `approval topic env ${envName} is not set; the card was not delivered`,
		);
		return;
	}

	// The store is the single deadline owner: the pending record persists
	// before the card ships, so a crash or restart denies it (never grants).
	let record: ApprovalRecord;
	try {
		record = store.create({
			card: frame.card,
			toolCallId: frame.toolCallId,
			target,
			timeoutMs: frame.timeoutMs,
		});
	} catch (error) {
		deny(`approval store rejected the card: ${errorText(error)}`);
		return;
	}

	const sent = delivery.sendWithButtons(frame.card.title, target, APPROVAL_BUTTONS, {
		deadlineMs: frame.timeoutMs,
	});
	if (sent === undefined) {
		retireDenied(store, record.id);
		deny("the approval card could not be delivered (the transport skipped the send)");
		return;
	}
	const outcome = await delivery.waitForCallback(sent.correlationId, frame.timeoutMs);
	if (outcome === undefined) {
		retireDenied(store, record.id);
		deny("the approval callback interaction is missing (transport failure)");
		return;
	}

	// Store-deferred expiry: the transport aged out (or the store refused a
	// decision racing its deadline), so reap the deadline owner and defer
	// to whatever it decided — its denial reason is authoritative.
	const sweepDecision = (): { decision: ApprovalDecision; reason?: string } | undefined => {
		const swept = store.expireDue().find((entry) => entry.id === record.id);
		const final = swept ?? store.get(record.id);
		if (final === undefined) return undefined;
		if (final.decision === "allow-once") return { decision: "allow-once" };
		return { decision: "deny", reason: final.reason ?? TIMEOUT_REASON };
	};

	if (outcome.kind === "timeout") {
		const swept = sweepDecision();
		if (swept?.decision === "allow-once") decide("allow-once");
		else deny(swept?.reason ?? TIMEOUT_REASON);
		return;
	}
	if (outcome.value !== "allow-once" && outcome.value !== "deny") {
		retireDenied(store, record.id);
		deny(`unexpected callback value "${outcome.value}"; denied fail-closed`);
		return;
	}
	try {
		store.resolve(record.id, outcome.value);
	} catch (error) {
		const swept = sweepDecision();
		if (swept !== undefined) {
			if (swept.decision === "allow-once") decide("allow-once");
			else deny(swept.reason ?? TIMEOUT_REASON);
			return;
		}
		deny(`approval store rejected the decision: ${errorText(error)}`);
		return;
	}
	if (outcome.value === "allow-once") {
		decide("allow-once");
	} else {
		decide("deny", OPERATOR_DENY_REASON);
	}
}

/**
 * The structured source metadata one inject frame carries, mirrored from
 * `extensions/gateway-agent/index.ts` (cross-entry imports are barred):
 * same shape, hand-kept in lockstep — a change there is a change here.
 */
export interface InjectSource {
	channel: "telegram";
	chatId: string;
	chatKind: "dm" | "group";
	senderId: string;
	senderName: string;
	topicId?: string;
	messageId?: string;
	accountId?: string;
}

/**
 * Encode one inject frame as an NDJSON line, mirroring the bridge's fail-fast
 * sender discipline: an over-cap frame throws instead of shipping something
 * the session must drop.
 */
export function encodeInjectFrame(frame: {
	type: "inject";
	text: string;
	source?: InjectSource;
}): string {
	const json = JSON.stringify(frame);
	if (Buffer.byteLength(json, "utf8") > BRIDGE_FRAME_CAP) {
		throw new Error(`frame exceeds BRIDGE_FRAME_CAP (${BRIDGE_FRAME_CAP} bytes); shorten the text`);
	}
	return `${json}\n`;
}

/** The exact notice text the first park of every busy period sends. */
export const QUEUED_NOTICE = "Queued. I'll start when the current task ends.";

/** One parked inbound message: the text, its structured source, and its lane key. */
interface ParkedInject {
	text: string;
	source?: InjectSource;
	lane: string;
}

/** The delivery hint a parked message carries on dispatch. */
type ParkedEntry = ParkedInject & { deliverAs?: "followUp" };

/**
 * The lane key one conversation's messages park under: account and chat id,
 * plus the forum topic id when present. Log-line metadata only — a single
 * FIFO preserves within-lane order by construction.
 */
function laneKey(source?: InjectSource): string {
	if (source === undefined) return "default";
	const account = source.accountId ?? "default";
	return source.topicId === undefined
		? `${account}:${source.chatId}`
		: `${account}:${source.chatId}:topic:${source.topicId}`;
}

/**
 * The gateway-side client for the bridge socket: retries the connect while
 * the caller keeps it open (the bridge binds seconds after the child
 * spawns), decodes NDJSON reply and approval frames, and hands each reply
 * to `onReply` with its text and the source target it carries (undefined
 * when the frame names none), and each approval request to `onApproval`
 * with a `respond` bound to the connection that carried it. Returns the
 * closer, which tears the client down (wired to the child's exit).
 *
 * Injects queue here, where busy state is observable: an idle client sends
 * the frame bare and holds the turn open until the reply frame settles it;
 * injects arriving while busy park in a FIFO, and the first park of each
 * burst sends the queued notice through `notifier` — the delivery handle's
 * ref-returning send, addressed to the first parked message's source (the
 * same route replies take; the default target when it does not resolve),
 * so the notice lands where the queued conversation lives and is deleted
 * right after the first parked message dispatches (the moment its turn
 * starts). Each parked
 * message dispatches with the followUp delivery hint (the engine queues
 * the frame even under a race) when the reply frame settles the turn
 * before it, and so on down the queue; a notice send that fails parks
 * notice-less, never blocking the queue. Closing the client drains: every
 * parked message drops with a named line and a held notice ref is
 * deleted.
 *
 * Progress and typing frames ride the same client when a `controller` is
 * wired: each decoded frame forwards to the controller with the ACTIVE
 * turn's source (the inject the queue dispatched last — the controller
 * keys cards and typing keepalives by it), and a reply frame settles the
 * turn to the controller BEFORE the reply forwards, so the card freezes
 * ahead of the final send and its delete schedules around the dwell. A
 * reconnect settles a turn whose reply was lost with the dead socket, so
 * no card lingers.
 */
export function connectBridgeReplies(
	socketPath: string,
	onReply: (text: string, target?: ReplyFrameTarget) => void,
	handlers: BridgeReplyClientHandlers = {},
	notifier?: Pick<TelegramDeliveryHandle, "send" | "deleteMessage">,
	controller?: ProgressController,
): { close(): void; sendInject(text: string, source?: InjectSource): void; queueDepth(): number } {
	const queue: ParkedInject[] = [];
	let busy = false;
	let drained = false;
	let noticeRef: MessageRef | undefined;
	/** Which busy period the queue is in; a burst is one park-through-drain cycle. */
	let burst = 0;
	/** The burst the held notice belongs to; one notice per burst. */
	let notifiedBurst = -1;
	/** The source of the turn currently running; progress frames and settles key on it. */
	let activeSource: InjectSource | undefined;

	let closed = false;
	/** Whether a connection has succeeded before; only a re-connect can carry a dead turn. */
	let connectedOnce = false;
	let socket: net.Socket | undefined;
	let retry: NodeJS.Timeout | undefined;

	const attempt = (): void => {
		if (closed) return;
		const next = net.connect(socketPath);
		socket = next;
		let buffer = "";
		next.on("data", (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			let index = buffer.indexOf("\n");
			while (index !== -1) {
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				index = buffer.indexOf("\n");
				const reply = decodeReplyFrame(line);
				if (reply !== undefined) {
					// The settle precedes the reply forward: the card freezes
					// ahead of the final send, and its delete (scheduled on the
					// settle) waits out the dwell behind it.
					const settled = activeSource;
					controller?.onTurnSettle(settled);
					onReply(reply.text, reply.target);
					handleSettle();
				}
				const approval = decodeApprovalFrame(line);
				if (approval !== undefined) {
					handlers.onApproval?.(approval, (decision) => {
						try {
							next.write(encodeDecisionFrame(decision));
						} catch (error) {
							// The decision cannot ride this connection; the
							// session's transport-level safety caps the wait
							// and blocks the call fail-closed.
							process.stderr.write(
								`torus gateway: decision frame write failed: ${errorText(error)}\n`,
							);
						}
					});
				}
				if (controller !== undefined) {
					const progress = decodeProgressFrame(line);
					if (progress !== undefined) controller.onProgress(progress, activeSource);
					const typing = decodeTypingFrame(line);
					if (typing !== undefined) controller.onTyping(typing.action, activeSource);
				}
			}
			// A pending line already past the cap can never become a frame.
			if (buffer.length > BRIDGE_FRAME_CAP) next.destroy();
		});
		next.on("error", () => {});
		next.on("connect", () => {
			if (drained) return;
			// A fresh connection is a fresh sync point: a reply lost with the
			// old socket never settles the queue, so resume idle. Any parked
			// dispatch rides followUp, which the engine queues under a run —
			// the belt-and-braces that makes the race safe. A RE-connect that
			// interrupts a turn also settles its progress card: the reply that
			// would have settled it died with the socket. The first connection
			// settles nothing — an inject can buffer ahead of it, and that
			// turn is alive.
			if (connectedOnce && activeSource !== undefined) {
				const dead = activeSource;
				activeSource = undefined;
				controller?.onTurnSettle(dead);
			}
			connectedOnce = true;
			busy = false;
			dispatchNext();
		});
		next.on("close", () => {
			if (socket === next) socket = undefined;
			if (!closed) {
				retry = setTimeout(attempt, REPLY_CONNECT_RETRY_MS);
				retry.unref();
			}
		});
	};
	attempt();

	/**
	 * Send one frame now with the delivery hint it carries. Returns whether
	 * the write reached the socket; the no-connection path keeps the
	 * standing drop line the caller treats as the settled end of a turn.
	 */
	const sendFrame = (frame: ParkedEntry): boolean => {
		if (socket === undefined) {
			process.stderr.write("torus gateway: inject dropped (bridge socket not connected)\n");
			return false;
		}
		try {
			socket.write(
				encodeInjectFrame({
					type: "inject",
					text: frame.text,
					source: frame.source,
					...(frame.deliverAs === undefined ? {} : { deliverAs: frame.deliverAs }),
				}),
			);
			return true;
		} catch (error) {
			process.stderr.write(`torus gateway: inject frame write failed: ${errorText(error)}\n`);
			return false;
		}
	};

	/** Dispatch the next parked message, when there is one. */
	const dispatchNext = (): void => {
		const next = queue.shift();
		if (next === undefined) return;
		if (!sendFrame({ ...next, deliverAs: "followUp" })) return;
		busy = true;
		activeSource = next.source;
		// The notice's job ends the moment the first parked message of its
		// burst starts its turn; a held ref deletes here, never throwing.
		if (noticeRef !== undefined) {
			const ref = noticeRef;
			noticeRef = undefined;
			void notifier?.deleteMessage(ref);
		}
	};

	/** The reply frame is the settle signal: route it, then run the queue. */
	const handleSettle = (): void => {
		if (drained) return;
		busy = false;
		// The settled turn is over; the next dispatch (if any) owns the lane.
		activeSource = undefined;
		dispatchNext();
		// Nothing dispatched and nothing parked: the session is idle again,
		// and the next busy period is a new burst with its own notice.
		if (!busy && queue.length === 0) burst += 1;
	};

	/** Park one inject behind the running turn, notifying the first park of a burst. */
	const park = (item: ParkedInject): void => {
		queue.push(item);
		if (noticeRef !== undefined || notifier === undefined || notifiedBurst === burst) return;
		notifiedBurst = burst;
		const token = burst;
		const source = item.source;
		void notifier
			.send(
				QUEUED_NOTICE,
				source === undefined
					? undefined
					: {
							chatId: source.chatId,
							...(source.topicId === undefined ? {} : { topicId: source.topicId }),
						},
			)
			.then((result) => {
				// A resolution landing after the burst ended (the queue drained
				// between the send and its ref) attaches to nothing: no orphaned
				// notice outlives its burst.
				if (token === burst && result.kind === "sent") {
					noticeRef = { chatId: result.chatId, messageId: result.messageId };
				}
			})
			.catch(() => {
				// The notice is best-effort; the queue parks notice-less.
			});
	};

	const sendInject = (text: string, source?: InjectSource): void => {
		if (drained) {
			process.stderr.write("torus gateway: inject dropped (bridge socket not connected)\n");
			return;
		}
		if (busy || queue.length > 0) {
			park({ text, source, lane: laneKey(source) });
			return;
		}
		// Idle path: send bare and hold the turn open until the reply.
		if (!sendFrame({ text, source, lane: laneKey(source), deliverAs: undefined })) return;
		busy = true;
		activeSource = source;
	};

	return {
		sendInject,
		queueDepth: () => queue.length,
		close: () => {
			if (drained) return;
			drained = true;
			closed = true;
			if (retry !== undefined) clearTimeout(retry);
			socket?.destroy();
			// Drain wins over dispatch: parked messages never ship after the
			// close, each one drops with its named line, and a held notice
			// ref is deleted so no orphaned notice outlives the gateway.
			const parked = queue.splice(0, queue.length);
			for (const item of parked) {
				process.stderr.write(
					`torus gateway: queued message dropped: gateway draining (${item.lane})\n`,
				);
			}
			if (noticeRef !== undefined) {
				const ref = noticeRef;
				noticeRef = undefined;
				void notifier?.deleteMessage(ref);
			}
		},
	};
}

/** Env var the engine reads for the session storage root; the spawner mirrors it. */
const SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

/**
 * The engine's session-loadability rule, checked with the engine's own
 * parser (malformed lines skipped) plus its header requirement: the first
 * surviving entry must be a session header. A file that fails this is
 * exactly what the engine refuses when opened by path — it exits rather
 * than load it, so the spawner must catch it first.
 */
function isLoadableSessionFile(file: string): boolean {
	let content: string;
	try {
		content = readFileSync(file, "utf8");
	} catch {
		return false;
	}
	const header = parseSessionEntries(content)[0];
	return header !== undefined && header.type === "session" && typeof header.id === "string";
}

/**
 * The latest session file in the agent dir's session storage, or undefined
 * when there is none. The storage root mirrors the engine's precedence:
 * `PI_CODING_AGENT_SESSION_DIR` when set, else the documented default under
 * the agent dir (`sessions/`, with per-working-directory groups). The walk
 * is recursive, so both the grouped default layout and a flat override dir
 * resolve, and the newest mtime wins — the same ordering the engine's own
 * recent-session discovery uses. One deployed agent lives per gateway data
 * root, so the agent dir's latest session is the conversation to continue.
 * Directory and stat races resolve to "no prior session", never to a spawn
 * failure.
 */
function findLatestSessionFile(agentDir: string): string | undefined {
	const override = process.env[SESSION_DIR_ENV];
	const root =
		override !== undefined && override !== "" ? override : path.join(agentDir, "sessions");
	const files: { file: string; mtimeMs: number }[] = [];
	const walk = (at: string): void => {
		let listing: Dirent[];
		try {
			listing = readdirSync(at, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of listing) {
			const full = path.join(at, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith(".jsonl")) {
				try {
					files.push({ file: full, mtimeMs: statSync(full).mtimeMs });
				} catch {}
			}
		}
	};
	walk(root);
	const latest = files.sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
	return latest?.file;
}

export function spawnGatewaySession(options: GatewaySessionOptions): GatewaySessionHandle {
	const { data, specPath, socketPath, model, graceMs = 5_000 } = options;
	const agentDir = path.join(data, "agent");
	// Gateway boot prepares the agent dir; the mkdir stays so a spawner call
	// outside boot still materializes it (idempotent, recursive).
	mkdirSync(agentDir, { recursive: true });
	// The 0700 parent dir plus the extension's 0600 socket chmod form the
	// access gate; recursive on an existing dir changes nothing.
	mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });

	const root = repoRoot();
	const now = options.now ?? ((): number => Date.now());
	const setTimer = options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
	const clearTimer =
		options.clearTimeout ?? ((timer: object) => clearTimeout(timer as NodeJS.Timeout));

	// The supervisor state: one bridge client outlives any one child, child
	// exits schedule a respawn with exponential backoff, and the drain stays
	// terminal.
	const supervisor = {
		/** Consecutive crashes since the last five minutes of stable uptime. */
		attempt: 0,
		/** When the current child was spawned, on the injected clock. */
		startedAt: now(),
		/** The pending respawn timer; undefined when none is armed. */
		timer: undefined as object | undefined,
		/** Terminal once the drain ran: no respawn, the client drain-closes. */
		draining: false,
		/** A deliberate restart owns the next spawn; exits stay unscheduled. */
		restarting: false,
	};

	const cancelRespawn = (): void => {
		if (supervisor.timer === undefined) return;
		clearTimer(supervisor.timer);
		supervisor.timer = undefined;
	};

	/**
	 * Fail-closed before every respawn and deliberate restart: the boot's
	 * approval recovery denies pending records (never grants), so an
	 * undecided card cannot silently survive into the new child. A store
	 * that cannot persist the denials must not prevent the session from
	 * coming back — the failure is named and the records stay pending for
	 * the next recovery.
	 */
	const denyPendingApprovals = (): void => {
		if (options.recoverApprovals === undefined) return;
		try {
			options.recoverApprovals();
		} catch (error) {
			process.stderr.write(`torus gateway: approval recovery failed: ${errorText(error)}\n`);
		}
	};

	/**
	 * The resume args for one child spawn: the newest loadable session in
	 * the agent dir's session storage, resolved fresh at every spawn so a
	 * respawn continues the conversation the crashed child left behind.
	 * Fail-visible, not fail-closed: continuity is best-effort and
	 * availability wins, so an unloadable latest session (corrupt file)
	 * spawns fresh with a named stderr line — a lost conversation must not
	 * prevent the gateway from booting, and the engine itself would exit
	 * rather than load the file.
	 */
	const computeResumeArgs = (): string[] => {
		const latest = findLatestSessionFile(agentDir);
		if (latest === undefined) return [];
		if (!isLoadableSessionFile(latest)) {
			process.stderr.write(
				`torus gateway: resume skipped; the latest session file is unloadable (${latest}); starting a fresh session\n`,
			);
			return [];
		}
		return ["--session", latest];
	};

	// Reply frames: when the caller routes replies, one bridge-socket client
	// rides the whole supervised lifetime and is torn down only by the
	// drain. A respawned child binds the same socket path and the standing
	// client reconnects to it, so parked messages survive the respawn
	// window and dispatch under followUp.
	const bridgeClient =
		options.onReply === undefined && options.onApproval === undefined
			? undefined
			: connectBridgeReplies(
					socketPath,
					options.onReply ?? (() => {}),
					{ onApproval: options.onApproval },
					options.notifier,
					options.progress,
				);

	let currentChild: ChildProcess;
	let exited: Promise<number>;
	let stderrText = "";

	const spawnChild = (resume: boolean): void => {
		const args = [
			"--mode",
			"rpc",
			...(resume ? computeResumeArgs() : []),
			...(model === undefined ? [] : ["--model", model]),
			...childExtensionArgs(root),
			"--extension",
			path.join(root, "extensions", "gateway-agent", "index.ts"),
		];
		const child = spawn(resolveEngineBin(), args, {
			cwd: data,
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				PI_CODING_AGENT_DIR: agentDir,
				GATEWAY_BRIDGE_SOCKET: socketPath,
			},
		});
		currentChild = child;
		supervisor.startedAt = now();
		stderrText = "";
		const exitedForChild = new Promise<number>((resolve) => {
			child.on("error", () => resolve(1));
			child.on("close", (code) => resolve(code ?? 0));
		});
		exited = exitedForChild;
		// The child's stdout is the RPC event stream this task does not consume
		// (the bridge socket is the transport); it must be drained or a full pipe
		// buffer backpressures the engine mid-turn. Stderr is kept, capped, for
		// diagnostics (same cap as rpc.ts's child).
		child.stdout?.resume();
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrText = (stderrText + chunk.toString("utf8")).slice(-STDERR_CAP);
		});
		void exitedForChild.then((code) => {
			if (supervisor.draining) {
				// The drain tears the client down with the child: parked
				// messages drop with their named line, a held notice ref
				// deletes, and nothing respawns after it.
				bridgeClient?.close();
				return;
			}
			if (supervisor.restarting) {
				// The deliberate restart owns the next spawn; the client
				// stays open so parked messages survive into the new child.
				return;
			}
			// Five minutes of stable uptime resets the consecutive-crash
			// count; a crash loop keeps doubling toward the cap.
			if (now() - supervisor.startedAt >= RESPAWN_STABLE_UPTIME_MS) {
				supervisor.attempt = 0;
			}
			supervisor.attempt += 1;
			const respawnDelay = Math.min(
				RESPAWN_MAX_DELAY_MS,
				RESPAWN_BASE_DELAY_MS * 2 ** (supervisor.attempt - 1),
			);
			process.stderr.write(
				`torus gateway: engine session exited (code ${code}); respawn in ${respawnDelay / 1000}s\n`,
			);
			const fire = (): void => {
				if (supervisor.draining || supervisor.timer === undefined) return;
				supervisor.timer = undefined;
				denyPendingApprovals();
				spawnChild(true);
				process.stderr.write(
					`torus gateway: engine session respawned (attempt ${supervisor.attempt})\n`,
				);
			};
			const timer = setTimer(fire, respawnDelay);
			// A pending respawn must not hold the process open; injected
			// seams may return handles without unref.
			const unref = (timer as { unref?: () => void }).unref;
			if (typeof unref === "function") unref.call(timer);
			supervisor.timer = timer;
		});
	};

	spawnChild(true);

	const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
	const exitWithin = (target: Promise<number>, ms: number): Promise<boolean> =>
		Promise.race([target.then(() => true), delay(ms).then(() => false)]);

	async function stop(): Promise<void> {
		// The drain is terminal: the pending respawn cancels, an exit during
		// the ladder never schedules, and the client drain-closes with the
		// child (or right here, when the child is already dead).
		supervisor.draining = true;
		cancelRespawn();
		if (currentChild.exitCode !== null || currentChild.signalCode !== null) {
			await exited;
			bridgeClient?.close();
			return;
		}
		// stdin EOF: the RPC-mode engine exits on its own when stdin closes.
		currentChild.stdin?.end();
		if (await exitWithin(exited, graceMs)) return;
		try {
			currentChild.kill("SIGTERM");
		} catch {}
		if (await exitWithin(exited, graceMs)) return;
		try {
			currentChild.kill("SIGKILL");
		} catch {}
		await exitWithin(exited, graceMs);
	}

	async function restart(restartOptions?: { fresh?: boolean }): Promise<void> {
		if (supervisor.draining) return;
		cancelRespawn();
		supervisor.restarting = true;
		try {
			if (currentChild.exitCode !== null || currentChild.signalCode !== null) {
				await exited;
			} else {
				// The stop ladder without the drain: parked messages never
				// drop, and the client stays open for the new child.
				currentChild.stdin?.end();
				if (!(await exitWithin(exited, graceMs))) {
					try {
						currentChild.kill("SIGTERM");
					} catch {}
					if (!(await exitWithin(exited, graceMs))) {
						try {
							currentChild.kill("SIGKILL");
						} catch {}
						await exitWithin(exited, graceMs);
					}
				}
			}
			// Pending approvals never survive into the new child.
			denyPendingApprovals();
			spawnChild(restartOptions?.fresh !== true);
		} finally {
			supervisor.restarting = false;
		}
	}

	return {
		get child(): ChildProcess {
			return currentChild;
		},
		socketPath,
		agentDir,
		specPath,
		get exited(): Promise<number> {
			return exited;
		},
		stderrText: () => stderrText,
		queueDepth: () => (bridgeClient === undefined ? 0 : bridgeClient.queueDepth()),
		startedAt: () => supervisor.startedAt,
		sendInject:
			bridgeClient === undefined
				? (text: string, source?: InjectSource) => {
						const label =
							source === undefined ? "none" : `telegram ${source.chatKind} from ${source.chatId}`;
						process.stderr.write(
							`torus gateway: inject dropped (no bridge client; text: ${text.length} chars, source: ${label})\n`,
						);
					}
				: bridgeClient.sendInject,
		stop,
		restart,
	};
}
