/**
 * torus — gateway-agent session bridge (receiving half).
 *
 * The in-session half of the gateway channel: a gateway-spawned agent session
 * owns a Unix-socket listener that the gateway process holds one persistent
 * client connection to. Inbound `inject` frames carry user text plus its
 * source label and are delivered through `pi.sendUserMessage` with the
 * default delivery (an idle session starts a turn); when the turn settles,
 * the captured final assistant text is posted back to the injecting
 * connection as a `reply` frame. `GATEWAY_BRIDGE_SOCKET` names the socket:
 * absent, this is not a gateway child and nothing registers at all.
 *
 * Framing is NDJSON over the socket with the same size cap and decode
 * discipline as the session mesh (`extensions/mesh/protocol.ts` is the
 * reference). The semantics are mirrored here rather than imported because a
 * manifest entry must not import another manifest entry's directory
 * (`tests/no-cross-entry-imports.test.mjs`); the bridge suite pins the
 * mirrored constants and behavior equal to the mesh protocol.
 *
 * There is no frame-level auth: the socket is mode 0600 inside a 0700 dir
 * under the gateway data root, so the filesystem gate is the auth. A
 * malformed, over-size, or non-inject frame closes that connection and the
 * listener keeps serving (one bad stream must not take down the session's
 * bridge). Bind failures surface on stderr; they never crash the session.
 *
 * Delivery and concurrency: with the default `sendUserMessage` delivery an
 * inject on an idle session starts a turn; an inject arriving while a turn
 * is active is rejected by the engine (no `deliverAs` given), the rejection
 * is logged, and no reply frame is posted for it — the gateway's next inject
 * after the settle starts the next turn. The reply goes to the connection
 * that injected; if that client disconnected mid-turn the reply is dropped
 * and the session stays usable for the next connect.
 */

import { chmodSync, unlinkSync } from "node:fs";
import net from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { gateExtension, type PlatformSupport } from "../platform.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin"],
	note: "Unix-domain sockets (AF_UNIX) are unavailable on Windows",
};

/** Per-frame byte cap, mirroring the mesh protocol's limit. */
export const SIZE_CAP = 32768;

/**
 * The gateway bridge's wire frames. Inbound (gateway → session): `inject`
 * with the user text and the channel source label. Outbound (session →
 * gateway): `reply` with the settled assistant text.
 */
export type GatewayFrame =
	{ type: "inject"; text: string; source?: string } | { type: "reply"; text: string };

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

function validateFrame(parsed: unknown): GatewayFrame {
	if (!isRecord(parsed)) throw new Error("frame must be a JSON object");
	const type = parsed["type"];
	switch (type) {
		case "inject": {
			const text = parsed["text"];
			if (typeof text !== "string" || text.length === 0) {
				throw new Error("inject frame requires non-empty text");
			}
			const source = parsed["source"];
			if (source !== undefined && typeof source !== "string") {
				throw new Error("inject frame source must be a string");
			}
			return source === undefined ? { type: "inject", text } : { type: "inject", text, source };
		}
		case "reply": {
			const text = parsed["text"];
			if (typeof text !== "string") throw new Error("reply frame requires text");
			return { type: "reply", text };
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
	/** Sink for a validated inject: the socket that carried it plus the text. */
	onInject: (socket: net.Socket, text: string) => void;
}

/** A bound bridge listener: the path it bound, the ready signal, and `close()`. */
export interface GatewayAgentListenerHandle {
	socketPath: string;
	/** Resolves when the socket is bound (mode 0600); rejects if the bind fails. */
	ready: Promise<void>;
	close: () => void;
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
			} catch {}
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

	function handleLine(socket: net.Socket, line: Buffer): void {
		let frame: GatewayFrame;
		try {
			frame = decodeFrame(line.toString("utf8"));
		} catch (error) {
			refuse(socket, error instanceof Error ? error.message : "malformed frame");
			return;
		}
		if (frame.type !== "inject") {
			refuse(socket, "only inject frames are accepted from the gateway");
			return;
		}
		deps.onInject(socket, frame.text);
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

	return { socketPath, ready, close };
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
	 * The inject whose turn is being captured: the socket to answer and the
	 * last assistant text seen since delivery. Null while idle. A rejected
	 * inject (engine busy, default delivery) never sets it; a newer inject
	 * after a settle replaces it.
	 */
	let pending: { socket: net.Socket; text: string } | null = null;
	let live: GatewayAgentListenerHandle | null = null;

	const postReply = (): void => {
		if (!pending) return;
		const { socket, text } = pending;
		pending = null;
		// A reply with no connected client is dropped; the next inject gets
		// the next reply.
		if (socket.destroyed || !socket.writable) return;
		try {
			socket.write(encodeFrame({ type: "reply", text }));
		} catch {}
	};

	pi.on("message_end", (event) => {
		if (!pending) return;
		const message = event.message;
		if (message.role !== "assistant") return;
		pending.text = textFromBlocks(message.content);
	});

	pi.on("agent_settled", (event) => {
		if (!pending) return;
		if (event.aborted) {
			pending = null;
			return;
		}
		postReply();
	});

	const deliver = (socket: net.Socket, text: string): void => {
		void (async () => {
			try {
				// Default delivery: an idle session starts the turn immediately;
				// a busy session rejects the call (no deliverAs was given), and
				// the inject is dropped with one stderr line.
				await pi.sendUserMessage(text);
			} catch (error) {
				process.stderr.write(
					`[torus: gateway-agent] inject rejected (session busy?): ${String(error)}\n`,
				);
				return;
			}
			pending = { socket, text: "" };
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
		live = startGatewayAgentListener({ socketPath, onInject: deliver });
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
