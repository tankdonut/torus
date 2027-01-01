/**
 * Mesh message client: the sending half of the session mesh. Resolves peers
 * from the project registry, connects to a peer's Unix socket, authenticates
 * with the project mesh secret, and reports one outcome per peer.
 *
 * Connection shape (v1, matching the listener): one connection per send; the
 * first line is `auth` and gets no response; each payload frame gets exactly
 * one response line, an `ack` for a message frame and `ready` for a
 * subscribe-idle frame. A refused ack ends the connection (the listener
 * refuses-and-ends), so the client stops reading on the first one. The
 * receiver owns burst enforcement; the sender keeps no burst state.
 *
 * Outcomes are a closed set: `delivered` (the peer's ack admitted every
 * message frame), `refused` (the peer refused, or the send was over-size and
 * was refused locally before any connect), and `offline` (missing socket
 * file, dead pid, connect error, connection lost, or response timeout).
 */

import { existsSync } from "node:fs";
import net from "node:net";
import { pidAlive } from "../registry.ts";
import {
	decodeFrame,
	encodeFrame,
	LINE_TIMEOUT_MS,
	type MeshFrame,
	type MeshMessageSender,
} from "./protocol.ts";
import {
	loadOrMintSecret,
	type MeshPeerRecord,
	type MeshSubscriptionRequester,
	readRegistry,
} from "./state.ts";

/** The three per-peer send outcomes. */
export type SendOutcome = "delivered" | "refused" | "offline";

export interface SendResult {
	outcome: SendOutcome;
	/** Why a send was refused (listener reason, local size refusal). */
	reason?: string;
}

/**
 * Live peers from the project registry, excluding the calling session's own
 * id: a peer counts only while its pid is alive and its socket file exists.
 */
export function listPeers(ownId: string): MeshPeerRecord[] {
	return readRegistry().filter(
		(peer) => peer.id !== ownId && pidAlive(peer.pid) && existsSync(peer.sock),
	);
}

/**
 * Peer resolution for a send target. A non-`*` target walks exact id, then a
 * unique id prefix, then an exact unique title; ambiguity at a step is
 * terminal and carries the candidates. The id steps mirror roster's
 * module-private findRecordById with the title step added; a shared helper
 * extraction was consciously declined.
 */
export type PeerResolution =
	| { status: "resolved"; peers: MeshPeerRecord[] }
	| { status: "ambiguous"; matches: MeshPeerRecord[] }
	| { status: "unknown" };

export function resolvePeers(to: string, peers: readonly MeshPeerRecord[]): PeerResolution {
	if (to === "*") return { status: "resolved", peers: [...peers] };
	const exact = peers.find((peer) => peer.id === to);
	if (exact) return { status: "resolved", peers: [exact] };
	const prefixed = peers.filter((peer) => peer.id.startsWith(to));
	if (prefixed.length === 1) return { status: "resolved", peers: prefixed };
	if (prefixed.length > 1) return { status: "ambiguous", matches: prefixed };
	const titled = peers.filter((peer) => peer.title === to);
	if (titled.length === 1) return { status: "resolved", peers: titled };
	if (titled.length > 1) return { status: "ambiguous", matches: titled };
	return { status: "unknown" };
}

/**
 * A subscribe-idle frame carrying the requester identity the idle-firing
 * layer stores. The requester rides protocol.ts's MeshFrame contract now
 * (the subscribe-idle member carries it), so this builds the frame against
 * that contract and returns the MeshFrame type (encodeFrame stringifies the
 * whole object, so the identity reaches the wire).
 */
export function subscribeIdleFrame(requester: MeshSubscriptionRequester): MeshFrame {
	const frame: { type: "subscribe-idle"; requester: MeshSubscriptionRequester } = {
		type: "subscribe-idle",
		requester,
	};
	return frame;
}

/**
 * This session's mesh identity as a message-frame sender field: the own
 * registry record's display subset. Session start upserts the record, so a
 * live session always has one; a missing record (mesh disabled at start, a
 * raced teardown) sends without the field and the receiver renders its
 * unidentified-sender header.
 */
export function senderFrom(ownId: string): MeshMessageSender | undefined {
	const record = readRegistry().find((peer) => peer.id === ownId);
	if (!record) return undefined;
	return {
		id: record.id,
		title: record.title,
		kind: record.kind,
		agent: record.agent,
		model: record.model,
	};
}

/** Resolves the next NDJSON line from the socket, or rejects on close/error/timeout. */
function lineReader(socket: net.Socket, timeoutMs: number): { next: () => Promise<string> } {
	let buffer = "";
	let closed = false;
	let pending: {
		resolve: (line: string) => void;
		reject: (error: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	} | null = null;

	const settleError = (error: Error): void => {
		const waiting = pending;
		pending = null;
		if (!waiting) return;
		clearTimeout(waiting.timer);
		waiting.reject(error);
	};

	const deliver = (): void => {
		if (pending === null) return;
		const index = buffer.indexOf("\n");
		if (index === -1) return;
		const waiting = pending;
		pending = null;
		clearTimeout(waiting.timer);
		waiting.resolve(buffer.slice(0, index));
		buffer = buffer.slice(index + 1);
	};

	socket.on("data", (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		deliver();
	});
	socket.on("close", () => {
		closed = true;
		settleError(new Error("connection closed before the peer answered"));
	});
	socket.on("error", (error: Error) => {
		settleError(error instanceof Error ? error : new Error("connection error"));
	});

	return {
		next(): Promise<string> {
			const index = buffer.indexOf("\n");
			if (index !== -1) {
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				return Promise.resolve(line);
			}
			if (closed) {
				return Promise.reject(new Error("connection closed before the peer answered"));
			}
			return new Promise<string>((resolve, reject) => {
				const timer = setTimeout(() => {
					pending = null;
					reject(new Error("peer response timed out"));
				}, timeoutMs);
				pending = { resolve, reject, timer };
			});
		},
	};
}

async function converse(
	socket: net.Socket,
	lines: readonly string[],
	secret: string,
	timeoutMs: number,
): Promise<SendResult> {
	let outcome: SendResult | null = null;
	const lost = (): SendResult => outcome ?? { outcome: "offline" };
	try {
		socket.write(encodeFrame({ type: "auth", token: secret }));
	} catch {
		return lost();
	}
	const read = lineReader(socket, timeoutMs);
	for (const line of lines) {
		try {
			socket.write(line);
		} catch {
			return lost();
		}
		let response: string;
		try {
			response = await read.next();
		} catch {
			// Closed, errored, or timed out before the peer answered this frame.
			return lost();
		}
		let frame: MeshFrame | null = null;
		let decodeError = "malformed response";
		try {
			frame = decodeFrame(response);
		} catch (error) {
			decodeError = error instanceof Error ? error.message : "malformed response";
		}
		if (frame === null) return { outcome: "refused", reason: decodeError };
		if (frame.type === "ack") {
			if (frame.status === "refused") return { outcome: "refused", reason: frame.reason };
			outcome = { outcome: "delivered" };
			continue;
		}
		if (frame.type === "ready") continue;
		return { outcome: "refused", reason: "unexpected response frame" };
	}
	return outcome ?? { outcome: "delivered" };
}

/** Injectable send options for `sendTo`; every field has a protocol default. */
export interface SendToOptions {
	/** Per-line response timeout in ms (default: protocol.ts's LINE_TIMEOUT_MS). */
	lineTimeoutMs?: number;
}

/**
 * Send `frames` (already post-auth payload frames) to one peer over a fresh
 * connection. The size cap is enforced locally: a frame encode failure
 * refuses without any connect. Everything the peer answers — including burst
 * refusals — maps onto the outcome; a lost connection or a response past the
 * per-line timeout maps to offline. The timeout is injectable for callers
 * that must not wait the protocol default.
 */
export async function sendTo(
	record: MeshPeerRecord,
	frames: readonly MeshFrame[],
	options: SendToOptions = {},
): Promise<SendResult> {
	if (!pidAlive(record.pid) || !existsSync(record.sock)) return { outcome: "offline" };
	let lines: string[];
	try {
		lines = frames.map((frame) => encodeFrame(frame));
	} catch (error) {
		return {
			outcome: "refused",
			reason: error instanceof Error ? error.message : "oversize frame",
		};
	}
	const { secret } = loadOrMintSecret();

	const socket = net.connect(record.sock);
	try {
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
	} catch {
		socket.destroy();
		return { outcome: "offline" };
	}
	const result = await converse(socket, lines, secret, options.lineTimeoutMs ?? LINE_TIMEOUT_MS);
	socket.destroy();
	return result;
}
