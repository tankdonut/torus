/**
 * torus — gateway-agent session bridge (receiving half).
 *
 * The in-session half of the gateway channel: a gateway-spawned agent session
 * owns a Unix-socket listener that the gateway process holds one persistent
 * client connection to. Inbound `inject` frames carry user text plus its
 * structured source and are delivered through `pi.sendUserMessage` with the
 * default delivery (an idle session starts a turn); when the turn settles,
 * the captured final assistant text is posted back to the injecting
 * connection as a `reply` frame whose target echoes the inject's source —
 * the chat, and forum topic when present, the conversation came from — so
 * the gateway routes the reply home; an inject without a source posts a
 * reply without a target. `GATEWAY_BRIDGE_SOCKET` names the socket:
 * absent, this is not a gateway child and nothing registers at all.
 *
 * Framing is NDJSON over the socket with the same size cap and decode
 * discipline as the session mesh (`extensions/mesh/protocol.ts` is the
 * reference). The semantics are mirrored here rather than imported because a
 * manifest entry must not import another manifest entry's directory
 * (`tests/no-cross-entry-imports.test.mjs`); the bridge suite pins the
 * mirrored constants and behavior equal to the mesh protocol.
 *
 * Approval gating rides the same socket: a gated tool call ships an
 * `approval` frame (card, tool call id, timeout, topic env) and the call
 * blocks until the gateway answers with a `decision` frame correlated by
 * the tool call id; an unreachable gateway blocks fail-closed with the
 * connection reason. The gate itself lives in `approvals.ts`; this file
 * owns the frame union both sides mirror and the listener wiring that
 * carries the frames.
 *
 * Progress and typing frames: while a turn captured from an inject runs,
 * the bridge emits run-along frames over the same socket from the engine's
 * event stream — `turn_start` opens with a `progress` start frame and a
 * `typing` start, `tool_execution_start` becomes a tool frame carrying the
 * tool name and a short single-line summary of the call's input, and an
 * assistant `message_start` becomes the wait frame; the settled run posts
 * the reply frame first, then a finalize frame and a typing stop, while an
 * aborted run posts only the typing stop (the gateway's card lifecycle owns
 * the fallback through its settle/reconnect logic). Frames flow only for
 * turns a gateway inject started — no pending capture, no frames — so a
 * locally driven turn never wires the channel. Tool updates and completions
 * emit nothing in v1 (a failed end included), and neither do plan frames:
 * the gateway child's loaded tool catalog (engine core tools plus the
 * canonical child extension set) has no todo/plan tool. Every emission is
 * guarded: a failing write logs one line and the run continues — a progress
 * or typing frame never throws into the engine's event loop.
 *
 * There is no frame-level auth: the socket is mode 0600 inside a 0700 dir
 * under the gateway data root, so the filesystem gate is the auth. A
 * malformed, over-size, or wrong-direction frame closes that connection
 * and the listener keeps serving (one bad stream must not take down the
 * session's bridge). Bind failures surface on stderr; they never crash
 * the session.
 *
 * Delivery and concurrency: with the default `sendUserMessage` delivery an
 * inject on an idle session starts a turn; an inject arriving while a turn
 * is active is rejected by the engine (no `deliverAs` given), the rejection
 * is logged, and no reply frame is posted for it — the gateway's next inject
 * after the settle starts the next turn. A frame carrying `deliverAs`
 * queues its turn under the engine's own queueing (steer into a run,
 * followUp after one) instead of hitting that bare-path rejection. The
 * reply goes to the connection that injected; if that client disconnected
 * mid-turn the reply is dropped and the session stays usable for the next
 * connect.
 */

import { chmodSync, unlinkSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import {
	type ApprovalCard,
	type ApprovalDecisionValue,
	type ApprovalGateHandle,
	type ApprovalsGateConfig,
	type ApprovalTransportRequest,
	readApprovalsGateConfig,
	registerApprovalGate,
} from "./approvals.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin"],
	note: "Unix-domain sockets (AF_UNIX) are unavailable on Windows",
};

/** Per-frame byte cap, mirroring the mesh protocol's limit. */
export const SIZE_CAP = 32768;

/**
 * The structured source metadata of one injected message: where it came
 * from and who sent it. The gateway composes it from the channel's own
 * inbound update; the session validates it and carries it for the routing
 * decisions the delivery wiring makes.
 */
export interface InjectSource {
	/** Channel discriminator; the bridge carries exactly one channel today. */
	channel: "telegram";
	/** Channel id of the chat the message arrived in. */
	chatId: string;
	/** `"dm"` for private chats, `"group"` for groups and supergroups. */
	chatKind: "dm" | "group";
	/** Channel id of the sender. */
	senderId: string;
	/** Best-effort display name of the sender. */
	senderName: string;
	/** Topic id inside the chat, when the message carries one. */
	topicId?: string;
	/** Channel id of the message, when the channel assigned one. */
	messageId?: string;
	/** Gateway account the message arrived on, when one exists. */
	accountId?: string;
}

/** The chat destination the reply-style frames route to. */
export type FrameTarget = {
	/** Channel id of the destination chat. */
	chatId: string;
	/** Topic id inside that chat, when the destination is a topic. */
	topicId?: string;
};

/**
 * The gateway bridge's wire frames. Inbound (gateway → session): `inject`
 * with the user text and its structured source, and `decision` with an
 * approval verdict whose `correlationId` echoes the toolCallId the session
 * sent (the session holds no other correlation handle; the gateway's
 * internal store and callback ids never cross the bridge). Outbound
 * (session → gateway): `reply` with the settled assistant text and its
 * optional routing target, `progress` run-along frames, `typing` keepalive
 * frames, `react` emoji confirmations, `media` deliveries, and `approval`
 * asking the gateway to post one approval card.
 *
 * This union is mirrored by the gateway-side bridge client in
 * `extensions/gateway/session.ts` — cross-entry imports are barred, so the
 * two decoders exist as hand-kept mirrors: same frame shapes, same size
 * cap, and a change here is a change there.
 */
export type GatewayFrame =
	| {
			type: "inject";
			text: string;
			source?: InjectSource;
			deliverAs?: "steer" | "followUp";
	  }
	| {
			type: "reply";
			text: string;
			target?: FrameTarget;
			silent?: boolean;
			replyToMessageId?: string;
	  }
	| {
			type: "progress";
			kind: "start" | "tool" | "plan" | "headline" | "wait" | "finalize";
			label?: string;
			text?: string;
			args?: string;
	  }
	| { type: "typing"; action: "start" | "stop" }
	| { type: "react"; emoji: string; messageId: string; target?: FrameTarget }
	| {
			type: "media";
			kind: "photo" | "document" | "voice";
			path?: string;
			url?: string;
			caption?: string;
			target?: FrameTarget;
	  }
	| {
			type: "approval";
			card: ApprovalCard;
			toolCallId: string;
			timeoutMs: number;
			topicEnv?: string;
	  }
	| {
			type: "decision";
			correlationId: string;
			decision: ApprovalDecisionValue;
			reason?: string;
	  };

/** One approval request the session ships to the gateway. */
export type ApprovalFrame = Extract<GatewayFrame, { type: "approval" }>;

/** One approval verdict the gateway ships back to the session. */
export type DecisionFrame = Extract<GatewayFrame, { type: "decision" }>;

/**
 * Encode one frame as an NDJSON line (JSON + newline). Throws when the
 * frame's JSON exceeds SIZE_CAP bytes — the sender fails fast instead of
 * shipping a frame the receiver must drop (mesh `encodeFrame` semantics).
 */
export function encodeFrame(frame: GatewayFrame): string {
	const json = JSON.stringify(frame);
	if (Buffer.byteLength(json, "utf8") > SIZE_CAP) {
		throw new Error(`frame exceeds SIZE_CAP (${SIZE_CAP} bytes); shorten the text`);
	}
	return `${json}\n`;
}

/**
 * Decode one NDJSON line into a frame. The SIZE_CAP check runs BEFORE JSON
 * parsing, so an oversized line costs no parse; unknown extra fields are
 * dropped (forward compatibility); missing or mistyped required fields throw
 * (mesh `decodeFrame` semantics).
 */
export function decodeFrame(line: string): GatewayFrame {
	const trimmed = line.replace(/\r?\n$/, "");
	if (Buffer.byteLength(trimmed, "utf8") > SIZE_CAP) {
		throw new Error(`frame exceeds SIZE_CAP (${SIZE_CAP} bytes); rejected before decode`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch (error) {
		throw new Error(`malformed frame JSON: ${String(error)}`);
	}
	return validateFrame(parsed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate the inject frame's structured source: the telegram channel
 * discriminator, the chat and sender identity strings it routes on, and
 * the optional topic/message/account ids. Absent optional fields stay
 * absent on the reconstructed frame.
 */
function validateInjectSource(value: unknown): InjectSource | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) throw new Error("inject frame source must be a source object");
	const channel = value["channel"];
	if (channel !== "telegram") {
		throw new Error('inject frame source channel must be "telegram"');
	}
	const chatId = value["chatId"];
	if (typeof chatId !== "string" || chatId.length === 0) {
		throw new Error("inject frame source requires a non-empty chatId");
	}
	const chatKind = value["chatKind"];
	if (chatKind !== "dm" && chatKind !== "group") {
		throw new Error('inject frame source chatKind must be "dm" or "group"');
	}
	const senderId = value["senderId"];
	if (typeof senderId !== "string" || senderId.length === 0) {
		throw new Error("inject frame source requires a non-empty senderId");
	}
	const senderName = value["senderName"];
	if (typeof senderName !== "string") {
		throw new Error("inject frame source senderName must be a string");
	}
	const topicId = value["topicId"];
	if (topicId !== undefined && typeof topicId !== "string") {
		throw new Error("inject frame source topicId must be a string");
	}
	const messageId = value["messageId"];
	if (messageId !== undefined && typeof messageId !== "string") {
		throw new Error("inject frame source messageId must be a string");
	}
	const accountId = value["accountId"];
	if (accountId !== undefined && typeof accountId !== "string") {
		throw new Error("inject frame source accountId must be a string");
	}
	return {
		channel,
		chatId,
		chatKind,
		senderId,
		senderName,
		...(topicId === undefined ? {} : { topicId }),
		...(messageId === undefined ? {} : { messageId }),
		...(accountId === undefined ? {} : { accountId }),
	};
}

/**
 * Validate the shared routing target the reply-style frames carry: the
 * destination chat id plus its optional topic id.
 */
function validateFrameTarget(value: unknown, frame: string): FrameTarget | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) throw new Error(`${frame} frame target must be a target object`);
	const chatId = value["chatId"];
	if (typeof chatId !== "string" || chatId.length === 0) {
		throw new Error(`${frame} frame target requires a non-empty chatId`);
	}
	const topicId = value["topicId"];
	if (topicId !== undefined && typeof topicId !== "string") {
		throw new Error(`${frame} frame target topicId must be a string`);
	}
	return { chatId, ...(topicId === undefined ? {} : { topicId }) };
}

function validateFrame(parsed: unknown): GatewayFrame {
	if (!isRecord(parsed)) throw new Error("frame must be a JSON object");
	const type = parsed["type"];
	switch (type) {
		case "inject": {
			const text = parsed["text"];
			if (typeof text !== "string" || text.length === 0) {
				throw new Error("inject frame requires non-empty text");
			}
			const source = validateInjectSource(parsed["source"]);
			const deliverAs = parsed["deliverAs"];
			if (deliverAs !== undefined && deliverAs !== "steer" && deliverAs !== "followUp") {
				throw new Error('inject frame deliverAs must be "steer" or "followUp"');
			}
			return {
				type: "inject",
				text,
				...(source === undefined ? {} : { source }),
				...(deliverAs === undefined ? {} : { deliverAs }),
			};
		}
		case "reply": {
			const text = parsed["text"];
			if (typeof text !== "string") throw new Error("reply frame requires text");
			const target = validateFrameTarget(parsed["target"], "reply");
			const silent = parsed["silent"];
			if (silent !== undefined && typeof silent !== "boolean") {
				throw new Error("reply frame silent must be a boolean");
			}
			const replyToMessageId = parsed["replyToMessageId"];
			if (replyToMessageId !== undefined && typeof replyToMessageId !== "string") {
				throw new Error("reply frame replyToMessageId must be a string");
			}
			return {
				type: "reply",
				text,
				...(target === undefined ? {} : { target }),
				...(silent === undefined ? {} : { silent }),
				...(replyToMessageId === undefined ? {} : { replyToMessageId }),
			};
		}
		case "progress": {
			const kind = parsed["kind"];
			if (
				kind !== "start" &&
				kind !== "tool" &&
				kind !== "plan" &&
				kind !== "headline" &&
				kind !== "wait" &&
				kind !== "finalize"
			) {
				throw new Error(
					'progress frame kind must be "start", "tool", "plan", "headline", "wait", or "finalize"',
				);
			}
			const label = parsed["label"];
			if (label !== undefined && typeof label !== "string") {
				throw new Error("progress frame label must be a string");
			}
			const text = parsed["text"];
			if (text !== undefined && typeof text !== "string") {
				throw new Error("progress frame text must be a string");
			}
			const args = parsed["args"];
			if (args !== undefined && typeof args !== "string") {
				throw new Error("progress frame args must be a string");
			}
			return {
				type: "progress",
				kind,
				...(label === undefined ? {} : { label }),
				...(text === undefined ? {} : { text }),
				...(args === undefined ? {} : { args }),
			};
		}
		case "typing": {
			const action = parsed["action"];
			if (action !== "start" && action !== "stop") {
				throw new Error('typing frame action must be "start" or "stop"');
			}
			return { type: "typing", action };
		}
		case "react": {
			const emoji = parsed["emoji"];
			if (typeof emoji !== "string" || emoji.length === 0) {
				throw new Error("react frame requires a non-empty emoji");
			}
			const messageId = parsed["messageId"];
			if (typeof messageId !== "string" || messageId.length === 0) {
				throw new Error("react frame requires a non-empty messageId");
			}
			const target = validateFrameTarget(parsed["target"], "react");
			return {
				type: "react",
				emoji,
				messageId,
				...(target === undefined ? {} : { target }),
			};
		}
		case "media": {
			const kind = parsed["kind"];
			if (kind !== "photo" && kind !== "document" && kind !== "voice") {
				throw new Error('media frame kind must be "photo", "document", or "voice"');
			}
			const mediaPath = parsed["path"];
			if (mediaPath !== undefined && typeof mediaPath !== "string") {
				throw new Error("media frame path must be a string");
			}
			const url = parsed["url"];
			if (url !== undefined && typeof url !== "string") {
				throw new Error("media frame url must be a string");
			}
			if ((mediaPath === undefined) === (url === undefined)) {
				throw new Error("media frame requires exactly one of path or url");
			}
			const caption = parsed["caption"];
			if (caption !== undefined && typeof caption !== "string") {
				throw new Error("media frame caption must be a string");
			}
			const target = validateFrameTarget(parsed["target"], "media");
			return {
				type: "media",
				kind,
				...(mediaPath === undefined ? {} : { path: mediaPath }),
				...(url === undefined ? {} : { url }),
				...(caption === undefined ? {} : { caption }),
				...(target === undefined ? {} : { target }),
			};
		}
		case "approval": {
			const card = parsed["card"];
			if (!isRecord(card)) throw new Error("approval frame requires a card object");
			const title = card["title"];
			if (typeof title !== "string" || title.length === 0) {
				throw new Error("approval frame card.title must be a non-empty string");
			}
			const description = card["description"];
			if (typeof description !== "string" || description.length === 0) {
				throw new Error("approval frame card.description must be a non-empty string");
			}
			const severity = card["severity"];
			if (typeof severity !== "string" || severity.length === 0) {
				throw new Error("approval frame card.severity must be a non-empty string");
			}
			const toolCallId = parsed["toolCallId"];
			if (typeof toolCallId !== "string" || toolCallId.length === 0) {
				throw new Error("approval frame requires a non-empty toolCallId");
			}
			const timeoutMs = parsed["timeoutMs"];
			if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
				throw new Error("approval frame timeoutMs must be a positive finite number");
			}
			const topicEnv = parsed["topicEnv"];
			if (topicEnv !== undefined && typeof topicEnv !== "string") {
				throw new Error("approval frame topicEnv must be a string");
			}
			return {
				type: "approval",
				card: { title, description, severity },
				toolCallId,
				timeoutMs,
				...(topicEnv === undefined ? {} : { topicEnv }),
			};
		}
		case "decision": {
			const correlationId = parsed["correlationId"];
			if (typeof correlationId !== "string" || correlationId.length === 0) {
				throw new Error("decision frame requires a non-empty correlationId");
			}
			const decision = parsed["decision"];
			if (decision !== "allow-once" && decision !== "deny") {
				throw new Error('decision frame decision must be "allow-once" or "deny"');
			}
			const reason = parsed["reason"];
			if (reason !== undefined && typeof reason !== "string") {
				throw new Error("decision frame reason must be a string");
			}
			return {
				type: "decision",
				correlationId,
				decision,
				...(reason === undefined ? {} : { reason }),
			};
		}
		default:
			throw new Error(`unknown frame type: ${String(type)}`);
	}
}

/** Injected environment for `startGatewayAgentListener`; all fields required. */
export interface GatewayAgentListenerDeps {
	/**
	 * Socket path to bind. Unix-domain sun_path is 108 bytes including the
	 * terminator: callers (the gateway spawner and tests) keep the path short.
	 */
	socketPath: string;
	/**
	 * Sink for a validated inject: the socket that carried it, the text, and
	 * the frame's optional delivery hint (steer queues the turn into a run,
	 * followUp queues it after one).
	 */
	onInject: (
		socket: net.Socket,
		text: string,
		source?: InjectSource,
		deliverAs?: "steer" | "followUp",
	) => void;
	/** Sink for a validated decision frame arriving from the gateway. */
	onDecision?: (frame: DecisionFrame) => void;
}

/** A bound bridge listener: the path it bound, the ready signal, and `close()`. */
export interface GatewayAgentListenerHandle {
	socketPath: string;
	/** Resolves when the socket is bound (mode 0600); rejects if the bind fails. */
	ready: Promise<void>;
	close: () => void;
	/**
	 * Write one approval frame to every live gateway connection. Throws when
	 * no client is connected or nothing accepted the write — the approval
	 * gate turns the failure into a fail-closed block with the thrown reason.
	 */
	sendApprovalFrame: (frame: ApprovalFrame) => void;
}

/**
 * Bind the bridge socket and serve inject frames until `close()`. Bind
 * failure rejects `ready` (the registrar logs it; the session keeps
 * running); runtime listener errors log to stderr.
 */
export function startGatewayAgentListener(
	deps: GatewayAgentListenerDeps,
): GatewayAgentListenerHandle {
	const { socketPath } = deps;
	const sockets = new Set<net.Socket>();
	let closed = false;

	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		serveConnection(socket);
	});

	// A crashed predecessor leaves the socket file behind; a fresh bind must
	// not die on EADDRINUSE (mesh precedent).
	try {
		unlinkSync(socketPath);
	} catch {}

	const ready = new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => {
			// Mode 0600 in a 0700 dir is the access gate: no frame-level auth.
			try {
				chmodSync(socketPath, 0o600);
			} catch (error) {
				// The socket mode is the bridge's only access gate; a filesystem
				// that rejects the chmod would leave it world-readable.
				process.stderr.write(
					`torus gateway-agent: bridge socket chmod failed: ${error instanceof Error ? error.message : String(error)}\n`,
				);
			}
			resolve();
		});
	});
	server.on("error", (error) => {
		process.stderr.write(`[torus: gateway-agent] listener error: ${String(error)}\n`);
	});
	// The registrar fires the listener without awaiting it; a failed bind must
	// not surface as an unhandled rejection (mesh precedent).
	ready.catch(() => {});

	function refuse(socket: net.Socket, reason: string): void {
		process.stderr.write(`[torus: gateway-agent] closing connection: ${reason}\n`);
		socket.destroy();
	}

	/**
	 * Ship one approval frame to every live gateway connection: the gateway
	 * holds one persistent client, so a connected socket is the route out.
	 * Throws when nothing is connected or nothing accepted the write.
	 */
	const sendApprovalFrame = (frame: ApprovalFrame): void => {
		if (sockets.size === 0) {
			throw new Error("the gateway bridge has no connected client");
		}
		const line = encodeFrame(frame);
		let delivered = 0;
		for (const socket of sockets) {
			if (socket.destroyed || !socket.writable) continue;
			try {
				socket.write(line);
				delivered += 1;
			} catch (error) {
				process.stderr.write(
					`[torus: gateway-agent] approval frame write failed: ${String(error)}\n`,
				);
			}
		}
		if (delivered === 0) {
			throw new Error("the gateway bridge connection is not writable");
		}
	};

	function handleLine(socket: net.Socket, line: Buffer): void {
		let frame: GatewayFrame;
		try {
			frame = decodeFrame(line.toString("utf8"));
		} catch (error) {
			refuse(socket, error instanceof Error ? error.message : "malformed frame");
			return;
		}
		if (frame.type === "decision") {
			deps.onDecision?.(frame);
			return;
		}
		if (frame.type !== "inject") {
			refuse(socket, "only inject and decision frames are accepted from the gateway");
			return;
		}
		deps.onInject(socket, frame.text, frame.source, frame.deliverAs);
	}

	function serveConnection(socket: net.Socket): void {
		let buffer = Buffer.alloc(0);
		const drain = (): void => {
			while (!socket.destroyed && !socket.writableEnded) {
				const index = buffer.indexOf(0x0a);
				if (index === -1) {
					// A pending line already past the cap can never become a frame.
					if (buffer.length > SIZE_CAP) {
						refuse(socket, "frame exceeds the size cap");
					}
					return;
				}
				const line = buffer.subarray(0, index);
				buffer = buffer.subarray(index + 1);
				handleLine(socket, line);
			}
		};
		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			drain();
		});
		socket.on("error", () => {});
	}

	function close(): void {
		if (closed) return;
		closed = true;
		for (const socket of sockets) socket.destroy();
		try {
			server.close();
		} catch {}
		try {
			unlinkSync(socketPath);
		} catch {}
	}

	return { socketPath, ready, close, sendApprovalFrame };
}

/** Injected environment for `registerGatewayAgentBridge`; every field has a real default. */
export interface GatewayAgentBridgeDeps {
	/** Socket path override; the default reads `GATEWAY_BRIDGE_SOCKET`. */
	socketPath?: string;
}

/** Concatenated text blocks of one assistant message; multi-block joins with newlines. */
function textFromBlocks(blocks: readonly unknown[]): string {
	const parts: string[] = [];
	for (const block of blocks) {
		if (typeof block !== "object" || block === null) continue;
		const b = block as Record<string, unknown>;
		if (b["type"] === "text" && typeof b["text"] === "string") parts.push(b["text"]);
	}
	return parts.join("\n");
}

/** The tool frame's args summary budget, in characters. */
const TOOL_ARGS_SUMMARY_CHARS = 80;

/**
 * One tool call's input as a short single-line summary: the args compacted
 * to JSON (string control characters arrive escaped, so the text is
 * single-line), cut to the budget with an ellipsis. Rendering-only data;
 * nothing to stringify yields no args field.
 */
function summarizeToolArgs(args: unknown): string | undefined {
	if (args === undefined || args === null) return undefined;
	let raw: string;
	try {
		raw = JSON.stringify(args) ?? "";
	} catch {
		// Cyclic or otherwise unstringifiable args: the frame ships the tool
		// name without a summary.
		return undefined;
	}
	if (raw.length === 0) return undefined;
	if (raw.length <= TOOL_ARGS_SUMMARY_CHARS) return raw;
	return `${raw.slice(0, TOOL_ARGS_SUMMARY_CHARS - 1)}…`;
}

/**
 * Wire the bridge into one session: bind the listener on `session_start`,
 * tear it down on `session_shutdown` (engine rule: background resources live
 * only between those two events), capture the settled reply, and route it
 * back to the injecting connection.
 *
 * Reply capture rides the engine's message lifecycle: `message_end` fires
 * for every message and its payload carries the finalized assistant message
 * (docs "message_start / message_update / message_end"), so the last
 * assistant text seen while an inject's turn runs is the reply candidate;
 * `agent_settled` is the engine's final signal that no retry, compaction, or
 * queued follow-up will continue the run (docs "agent_start / agent_end /
 * agent_before_settle / agent_settled"), so the frame is posted there. An
 * aborted run posts no reply: there is no settled text to report.
 */
export function registerGatewayAgentBridge(
	pi: ExtensionAPI,
	deps: GatewayAgentBridgeDeps = {},
): void {
	const socketPath = deps.socketPath ?? process.env["GATEWAY_BRIDGE_SOCKET"] ?? "";
	if (socketPath.length === 0) return;

	/**
	 * The inject whose turn is being captured: the socket to answer, the
	 * last assistant text seen since delivery, and the routing target the
	 * reply frame echoes (the inject's source; absent without one). Null
	 * while idle. A rejected inject (engine busy, default delivery) never
	 * sets it; a newer inject after a settle replaces it.
	 */
	let pending: { socket: net.Socket; text: string; target?: FrameTarget } | null = null;
	let live: GatewayAgentListenerHandle | null = null;

	// The approval gate reads the same per-agent config file the
	// workspace-memory extension reads, with the same inert posture: a
	// missing file or empty gatedTools registers nothing. A malformed file
	// warns once and the gate stays off — every call passes through.
	let gate: ApprovalGateHandle | undefined;
	let approvalsConfig: ApprovalsGateConfig | null = null;
	const agentDir = process.env["PI_CODING_AGENT_DIR"] ?? join(homedir(), ".pi", "agent");
	try {
		approvalsConfig = readApprovalsGateConfig(agentDir);
	} catch (error) {
		process.stderr.write(
			`[torus: gateway-agent] approval gate disabled: ${String(error)}; gateway-agent.json in ${agentDir} is malformed or unreadable, and every gated tool call passes through until it is fixed\n`,
		);
	}
	if (approvalsConfig !== null) {
		const transport = {
			sendApproval: (request: ApprovalTransportRequest): void => {
				const listener = live;
				if (listener === null) {
					throw new Error("the gateway bridge socket is not bound");
				}
				listener.sendApprovalFrame({
					type: "approval",
					card: request.card,
					toolCallId: request.toolCallId,
					timeoutMs: request.timeoutMs,
					...(request.topicEnv === undefined ? {} : { topicEnv: request.topicEnv }),
				});
			},
		};
		gate = registerApprovalGate(pi, { config: approvalsConfig, transport });
	}

	const postReply = (): void => {
		if (!pending) return;
		const { socket, text, target } = pending;
		pending = null;
		// A reply with no connected client is dropped; the next inject gets
		// the next reply.
		if (socket.destroyed || !socket.writable) return;
		try {
			socket.write(
				encodeFrame({ type: "reply", text, ...(target === undefined ? {} : { target }) }),
			);
		} catch {}
	};

	/**
	 * Write one run-along frame to the active turn's connection. A failing
	 * write (size cap, dead socket) logs one line and continues — a progress
	 * or typing frame never throws into the engine's event loop.
	 */
	const emitTo = (socket: net.Socket | undefined, frame: GatewayFrame): void => {
		if (socket === undefined || socket.destroyed || !socket.writable) return;
		try {
			socket.write(encodeFrame(frame));
		} catch (error) {
			process.stderr.write(`[torus: gateway-agent] frame write failed: ${String(error)}\n`);
		}
	};

	pi.on("turn_start", () => {
		if (!pending) return;
		emitTo(pending.socket, { type: "progress", kind: "start" });
		emitTo(pending.socket, { type: "typing", action: "start" });
	});

	pi.on("tool_execution_start", (event) => {
		if (!pending) return;
		const args = summarizeToolArgs(event.args);
		emitTo(pending.socket, {
			type: "progress",
			kind: "tool",
			text: event.toolName,
			...(args === undefined ? {} : { args }),
		});
	});

	// v1 emits nothing for tool progress or completion — a failed end
	// included — and the subscribers exist to pin that decision in code.
	pi.on("tool_execution_update", () => {});
	pi.on("tool_execution_end", () => {});

	pi.on("message_start", (event) => {
		if (!pending) return;
		// The assistant boundary is the model-wait moment; user and toolResult
		// message starts are not.
		if (event.message.role !== "assistant") return;
		emitTo(pending.socket, {
			type: "progress",
			kind: "wait",
			text: "Waiting for a response",
		});
	});

	pi.on("message_end", (event) => {
		if (!pending) return;
		const message = event.message;
		if (message.role !== "assistant") return;
		pending.text = textFromBlocks(message.content);
	});

	pi.on("agent_settled", (event) => {
		if (!pending) return;
		const socket = pending.socket;
		if (event.aborted) {
			// An aborted run posts no reply and no finalize: the gateway's card
			// lifecycle deletes the card through its settle/reconnect logic.
			pending = null;
			emitTo(socket, { type: "typing", action: "stop" });
			return;
		}
		// The settled order pins the reply first, then the run-end frames.
		postReply();
		emitTo(socket, { type: "progress", kind: "finalize" });
		emitTo(socket, { type: "typing", action: "stop" });
	});

	const deliver = (
		socket: net.Socket,
		text: string,
		source?: InjectSource,
		deliverAs?: "steer" | "followUp",
	): void => {
		// The turn's source is the reply's route home: remembered here, the
		// reply frame echoes it so the gateway routes by where the message
		// came from, not a pinned default.
		const target: FrameTarget | undefined =
			source === undefined
				? undefined
				: {
						chatId: source.chatId,
						...(source.topicId === undefined ? {} : { topicId: source.topicId }),
					};
		void (async () => {
			try {
				// A delivery hint (the gateway's turn queue dispatches parked
				// messages with followUp) queues the turn under the engine's
				// own queueing; the bare default path starts a turn on an idle
				// session and is rejected by a busy one — the inject drops
				// with one stderr line and no reply frame.
				if (deliverAs === undefined) await pi.sendUserMessage(text);
				else await pi.sendUserMessage(text, { deliverAs });
			} catch (error) {
				process.stderr.write(
					`[torus: gateway-agent] inject rejected (session busy?): ${String(error)}\n`,
				);
				return;
			}
			pending = target === undefined ? { socket, text: "" } : { socket, text: "", target };
		})();
	};

	pi.on("session_start", () => {
		// A session replacement re-fires session_start while the previous
		// listener may still hold the socket: close it before re-binding.
		if (live) {
			live.close();
			live = null;
		}
		pending = null;
		live = startGatewayAgentListener({
			socketPath,
			onInject: deliver,
			onDecision: (frame) => gate?.handleDecision(frame),
		});
		live.ready.catch((error) => {
			process.stderr.write(`[torus: gateway-agent] socket bind failed: ${String(error)}\n`);
		});
	});

	pi.on("session_shutdown", () => {
		pending = null;
		if (live) {
			live.close();
			live = null;
		}
	});
}

export default function gatewayAgentExtension(pi: ExtensionAPI): void {
	if (!gateExtension("gateway-agent", PLATFORM_SUPPORT)) return;
	registerGatewayAgentBridge(pi);
}
