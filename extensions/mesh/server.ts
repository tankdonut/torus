/**
 * Mesh socket listener: the receiving half of the session mesh. Binds a
 * per-session Unix-socket server on `meshSocketPath(sessionId)`, authenticates
 * the first line of every connection against the project mesh secret
 * (constant-time compare), and delivers inbound message text through
 * `pi.sendUserMessage` with steer delivery, prefixed with the
 * `[torus mesh] from` header that distinguishes a peer message from
 * operator steering.
 *
 * Connection protocol (v1): the client sends exactly one `auth` frame first.
 * A missing, malformed, over-size, or late first line is refused (the ack
 * names the reason) and the connection ends; no injection call happens. After
 * a valid auth the listener drains frames until the client closes, acking
 * each one, so a burst hitting the receiver-side burst guard is capped
 * instead of severed mid-stream. A `subscribe-idle` frame stores its
 * requester in the watched peer's subscription sidecar, for the extension's
 * idle hooks to fire exactly one notice at. Well-behaved v1 clients still
 * send one message per connection and close after the ack.
 *
 * Every refusal ends the connection: a refused frame never reaches
 * `sendUserMessage`, and a stream that produced one bad frame should not be
 * trusted with more. `decideInbound` is the v1 policy seam: the mesh is
 * two-way, a valid token delivers.
 */

import { unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { torusHome } from "../fsutil.ts";
import { loadOrMintSecret, secretsMatch } from "../secret.ts";
import {
	BurstGuard,
	decodeFrame,
	encodeFrame,
	LINE_TIMEOUT_MS,
	type MeshFrame,
	type MeshMessageSender,
	SIZE_CAP,
} from "./protocol.ts";
import { addSubscription, meshSocketPath, meshStateDir } from "./state.ts";

/** Injected environment for `startMeshListener`; every optional field has a real default. */
export interface MeshListenerDeps {
	/** Delivery surface: the injected text goes out as a steered user message. */
	pi: ExtensionAPI;
	/**
	 * The session context. v1 delivery does not read it; the idle-firing
	 * layer reads idle state and the session manager from here.
	 */
	ctx: ExtensionContext;
	/**
	 * Socket-root base the listener reports on its handle. The bound path
	 * itself resolves through `meshSocketPath` (single-sourced in state.ts,
	 * environment-driven), so an injected home must agree with the ambient
	 * `TORUS_HOME` for the registry record and the bound socket to match.
	 */
	home?: string;
	/** Project mesh state dir holding the auth secret file (default `meshStateDir()`). */
	stateDir?: string;
	/** Clock for burst windows (default `Date.now`). */
	now?: () => number;
	/** First-line read timeout override (default `LINE_TIMEOUT_MS`; tests inject a short one). */
	lineTimeoutMs?: number;
}

/** A bound listener: identity, paths for tests, the ready signal, and `close()`. */
export interface MeshListenerHandle {
	sessionId: string;
	sockPath: string;
	home: string;
	stateDir: string;
	/** Resolves when the socket is bound; rejects if the bind fails. */
	ready: Promise<void>;
	close: () => void;
}

/**
 * v1 inbound policy: the mesh is two-way. A valid token proves the sender
 * holds the project's mesh secret (the registry and the secret are both
 * per-project), so every authenticated connection delivers; anything else is
 * refused. Comparing the sender's registry project is deliberately not part
 * of v1.
 */
export type InboundDecision = "deliver" | "refused";

export function decideInbound(authenticated: boolean): InboundDecision {
	return authenticated ? "deliver" : "refused";
}

/**
 * Receiver-side presentation: every injected peer message is prefixed with
 * the same `[torus mesh] from` header, so a mesh message never reads like
 * operator steering. A sender identity renders its display fields (empty
 * optional ones dropped); a frame without one — an older sender, or a
 * non-session client — says so explicitly.
 */
export function meshInboundText(text: string, from?: MeshMessageSender): string {
	let header: string;
	if (from) {
		const parts = [`id: ${from.id}`];
		if (from.kind) parts.push(`kind: ${from.kind}`);
		if (from.agent) parts.push(`agent: ${from.agent}`);
		if (from.model) parts.push(`model: ${from.model}`);
		const name = from.title.length > 0 ? `"${from.title}"` : "(unnamed session)";
		header = `[torus mesh] from ${name} (${parts.join(", ")})`;
	} else {
		header = "[torus mesh] message from a peer that did not identify itself";
	}
	return `${header}\n\n${text}`;
}

export function startMeshListener(deps: MeshListenerDeps): MeshListenerHandle {
	const sessionId = deps.ctx.sessionManager.getSessionId();
	const home = deps.home ?? torusHome();
	const stateDir = deps.stateDir ?? meshStateDir();
	const now = deps.now ?? Date.now;
	const lineTimeoutMs = deps.lineTimeoutMs ?? LINE_TIMEOUT_MS;
	const sockPath = meshSocketPath(sessionId);
	const { secret } = loadOrMintSecret(path.join(stateDir, "secret"));

	const sockets = new Set<net.Socket>();
	let closed = false;
	// One guard per listener: the cap binds the receiving session across
	// connections. The v1 client is one-connection-per-send, so a guard
	// scoped to serveConnection would reset on every reconnect and never
	// bind at all.
	const burst = new BurstGuard();

	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		serveConnection(socket);
	});

	// A crashed predecessor leaves the socket file behind; a fresh bind on the
	// same session id must not die on EADDRINUSE.
	try {
		unlinkSync(sockPath);
	} catch {}

	const ready = new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(sockPath, () => resolve());
	});
	server.on("error", (error) => {
		process.stderr.write(`[torus: mesh] listener ${sessionId} error: ${String(error)}\n`);
	});
	// The extension fires the listener without awaiting it; a failed bind must
	// not surface as an unhandled rejection.
	ready.catch(() => {});

	function close(): void {
		if (closed) return;
		closed = true;
		for (const socket of sockets) socket.destroy();
		try {
			server.close();
		} catch {}
		try {
			unlinkSync(sockPath);
		} catch {}
	}

	function refuse(socket: net.Socket, reason: string): void {
		try {
			socket.end(encodeFrame({ type: "ack", status: "refused", reason }));
		} catch {}
	}

	function deliver(socket: net.Socket, frame: Extract<MeshFrame, { type: "message" }>): void {
		deps.pi.sendUserMessage(meshInboundText(frame.text, frame.from), { deliverAs: "steer" });
		try {
			socket.write(encodeFrame({ type: "ack", status: "delivered" }));
		} catch {}
	}

	function authenticate(socket: net.Socket, line: Buffer): boolean {
		let frame: MeshFrame | null = null;
		let decodeError = "frame exceeds the size cap";
		try {
			frame = decodeFrame(line.toString("utf8"));
		} catch (error) {
			decodeError = error instanceof Error ? error.message : "malformed frame";
		}
		if (frame === null) {
			refuse(socket, decodeError);
			return false;
		}
		if (frame.type !== "auth") {
			refuse(socket, "first frame must be auth");
			return false;
		}
		if (decideInbound(secretsMatch(frame.token, secret)) !== "deliver") {
			refuse(socket, "auth failed");
			return false;
		}
		return true;
	}

	function handleFrame(socket: net.Socket, burst: BurstGuard, line: Buffer): void {
		if (line.length > SIZE_CAP) {
			refuse(socket, "frame exceeds the size cap");
			return;
		}
		let frame: MeshFrame;
		try {
			frame = decodeFrame(line.toString("utf8"));
		} catch (error) {
			refuse(socket, error instanceof Error ? error.message : "malformed frame");
			return;
		}
		switch (frame.type) {
			case "message": {
				if (!burst.admit(sessionId, now())) {
					refuse(socket, "burst limit exceeded: too many messages in the window");
					return;
				}
				deliver(socket, frame);
				return;
			}
			case "subscribe-idle": {
				// decodeFrame validates the requester (malformed → refused on the
				// decode-error path); the sidecar is keyed on this listener's own id.
				addSubscription(sessionId, frame.requester);
				try {
					socket.write(encodeFrame({ type: "ready" }));
				} catch {}
				return;
			}
			default:
				refuse(socket, "unsupported frame");
		}
	}

	function serveConnection(socket: net.Socket): void {
		let buffer = Buffer.alloc(0);
		let firstLine = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const disarm = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		};

		const drain = (): void => {
			while (!socket.destroyed && !socket.writableEnded) {
				const index = buffer.indexOf(0x0a);
				if (index === -1) {
					// A pending line already past the cap can never become a frame.
					if (buffer.length > SIZE_CAP) {
						disarm();
						refuse(socket, "frame exceeds the size cap");
					}
					return;
				}
				const line = buffer.subarray(0, index);
				buffer = buffer.subarray(index + 1);
				if (firstLine) {
					firstLine = false;
					disarm();
					if (!authenticate(socket, line)) return;
					continue;
				}
				handleFrame(socket, burst, line);
			}
		};

		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			drain();
		});
		socket.on("error", () => {});
		socket.on("close", disarm);
		timer = setTimeout(() => {
			timer = undefined;
			refuse(socket, "first line timed out");
		}, lineTimeoutMs);
	}

	return { sessionId, sockPath, home, stateDir, ready, close };
}
