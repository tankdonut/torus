/**
 * Mesh wire protocol — the pure layer of the session mesh: NDJSON frames for
 * Unix domain socket transport (rpc.ts's newline-delimited-JSON pattern,
 * re-shaped for sockets), the per-frame size cap, and the receiver-side burst
 * limit. No I/O and no env here; the socket listener is a later layer.
 *
 * Frame flow between two peers: the connecting side sends `auth` with the
 * mesh secret, the receiving side answers `ready`; `message` carries a
 * user-visible text with optional summary/notice hints and the sender
 * identity the receiver renders as a `[torus mesh] from` header;
 * `subscribe-idle` registers the sender for the receiver's idle
 * transitions, carrying the requester identity (id + socket path) the
 * notice will be delivered to; `ack` reports delivery outcome for a
 * received message.
 */

export const SIZE_CAP = 32768;

/**
 * Per-line read timeout for socket frames. rpc.ts's 15s response timeout
 * does not fit human-typed CLI input — a person may sit half a minute on one
 * line of a message — and 30s matches documented Claude Code socket
 * behavior.
 */
export const LINE_TIMEOUT_MS = 30_000;

export const BURST_LIMIT = 10;
export const BURST_WINDOW_MS = 60_000;

/**
 * Sender identity riding a message frame; the receiver renders it as the
 * consistent `[torus mesh] from` header that distinguishes a peer message
 * from operator steering. Optional: an absent field (an older sender, or a
 * non-session client that declines to name itself) delivers with the
 * receiver's unidentified-sender header instead.
 */
export interface MeshMessageSender {
	/** The sender's session id — the reliable torus_message target for a reply. */
	id: string;
	/** The sender's session name (pi.getSessionName()); may be empty. */
	title: string;
	/** How the sender joined the mesh (MeshPeerRecord.kind); absent when unknown. */
	kind?: string;
	/** The sender's agent persona; absent when unknown. */
	agent?: string;
	/** The sender's model; absent when unknown. */
	model?: string;
}

export type MeshFrame =
	| { type: "auth"; token: string }
	| { type: "ready" }
	| { type: "message"; text: string; summary?: string; notice?: boolean; from?: MeshMessageSender }
	| { type: "subscribe-idle"; requester: { id: string; sock: string } }
	| { type: "ack"; status: "delivered" | "refused"; reason?: string };

/**
 * Encode one frame as an NDJSON line (JSON + newline). Throws when the
 * frame's JSON exceeds SIZE_CAP bytes (the newline is transport delimitation,
 * not frame content) — the sender fails fast instead of shipping a frame the
 * receiver must drop.
 */
export function encodeFrame(frame: MeshFrame): string {
	const json = JSON.stringify(frame);
	if (Buffer.byteLength(json, "utf8") > SIZE_CAP) {
		throw new Error(`frame exceeds SIZE_CAP (${SIZE_CAP} bytes); shorten the message`);
	}
	return `${json}\n`;
}

/**
 * Decode one NDJSON line into a frame. The SIZE_CAP check runs BEFORE JSON
 * parsing, so an oversized line costs no parse. Unknown extra fields are
 * dropped (forward compatibility); missing or mistyped required fields throw.
 */
export function decodeFrame(line: string): MeshFrame {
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
 * Validate the optional message-frame sender identity: a record with a
 * non-empty string id and a string title; kind/agent/model are optional
 * strings. Absent means the sender declined to identify itself.
 */
function validateSender(value: unknown): MeshMessageSender | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) throw new Error("message frame from must be an object");
	const id = value["id"];
	if (typeof id !== "string" || id.length === 0) {
		throw new Error("message frame from requires a non-empty id");
	}
	const title = value["title"];
	if (typeof title !== "string") {
		throw new Error("message frame from requires a string title");
	}
	const sender: MeshMessageSender = { id, title };
	for (const field of ["kind", "agent", "model"] as const) {
		const entry = value[field];
		if (entry === undefined) continue;
		if (typeof entry !== "string") {
			throw new Error(`message frame from ${field} must be a string`);
		}
		sender[field] = entry;
	}
	return sender;
}

function validateFrame(parsed: unknown): MeshFrame {
	if (!isRecord(parsed)) throw new Error("frame must be a JSON object");
	const type = parsed["type"];
	switch (type) {
		case "auth": {
			const token = parsed["token"];
			if (typeof token !== "string" || token.length === 0) {
				throw new Error("auth frame requires a non-empty token");
			}
			return { type: "auth", token };
		}
		case "ready":
			return { type: "ready" };
		case "subscribe-idle": {
			const requester = parsed["requester"];
			if (!isRecord(requester)) {
				throw new Error("subscribe-idle frame requires a requester object");
			}
			const id = requester["id"];
			const sock = requester["sock"];
			if (
				typeof id !== "string" ||
				id.length === 0 ||
				typeof sock !== "string" ||
				sock.length === 0
			) {
				throw new Error("subscribe-idle frame requester requires non-empty id and sock");
			}
			return { type: "subscribe-idle", requester: { id, sock } };
		}
		case "message": {
			const text = parsed["text"];
			if (typeof text !== "string" || text.length === 0) {
				throw new Error("message frame requires non-empty text");
			}
			const summary = parsed["summary"];
			if (summary !== undefined && typeof summary !== "string") {
				throw new Error("message frame summary must be a string");
			}
			const notice = parsed["notice"];
			if (notice !== undefined && typeof notice !== "boolean") {
				throw new Error("message frame notice must be a boolean");
			}
			const frame: {
				type: "message";
				text: string;
				summary?: string;
				notice?: boolean;
				from?: MeshMessageSender;
			} = {
				type: "message",
				text,
			};
			if (summary !== undefined) frame.summary = summary;
			if (notice !== undefined) frame.notice = notice;
			const from = validateSender(parsed["from"]);
			if (from !== undefined) frame.from = from;
			return frame;
		}
		case "ack": {
			const status = parsed["status"];
			if (status !== "delivered" && status !== "refused") {
				throw new Error('ack frame status must be "delivered" or "refused"');
			}
			const reason = parsed["reason"];
			if (reason !== undefined && typeof reason !== "string") {
				throw new Error("ack frame reason must be a string");
			}
			const frame: { type: "ack"; status: "delivered" | "refused"; reason?: string } = {
				type: "ack",
				status,
			};
			if (reason !== undefined) frame.reason = reason;
			return frame;
		}
		default:
			throw new Error(`unknown frame type: ${String(type)}`);
	}
}

/**
 * Receiver-side burst limit: at most BURST_LIMIT admitted sends per target
 * per BURST_WINDOW_MS, a sliding window of admitted sends (refusals consume
 * no slot — a hammering sender must wait out real sends, not its own
 * refusals). The sender never runs this; the listener gates inbound message
 * frames per target before delivery.
 */
export class BurstGuard {
	private readonly limit: number;
	private readonly windowMs: number;
	private readonly windows = new Map<string, number[]>();

	constructor(limit: number = BURST_LIMIT, windowMs: number = BURST_WINDOW_MS) {
		this.limit = limit;
		this.windowMs = windowMs;
	}

	/** True when `target` has window capacity at `now`; the send is recorded. */
	admit(target: string, now: number = Date.now()): boolean {
		const cutoff = now - this.windowMs;
		const live = (this.windows.get(target) ?? []).filter((ts) => ts > cutoff);
		if (live.length >= this.limit) {
			this.windows.set(target, live);
			return false;
		}
		live.push(now);
		this.windows.set(target, live);
		return true;
	}
}
