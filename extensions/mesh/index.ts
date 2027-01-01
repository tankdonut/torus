/**
 * torus — mesh extension (receiving half).
 *
 * The session's mesh surface: a per-session Unix-socket listener that accepts
 * authenticated connections from same-project peers, plus the project
 * registry bookkeeping (own peer record, stale-entry sweep). Inbound message
 * text is injected through `pi.sendUserMessage` with steer delivery,
 * prefixed with the `[torus mesh] from` header that distinguishes a peer
 * message from operator steering. Idle-notify subscriptions other sessions
 * took out on this one are stored per watched peer and fire exactly one
 * `agent_settled` or shutdown. The sending half registers here too: the peer
 * tools and the `/send` command. `TORUS_MESH=0` disables the entire surface:
 * when the knob is off nothing registers, no hook attaches, no socket binds.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { knobBoolean, parseZeroDisables } from "../config/knobs.ts";
import { projectKeyFor } from "../fsutil.ts";
import { gateExtension, isEngineChild, type PlatformSupport } from "../platform.ts";
import { pidAlive } from "../registry.ts";
import { senderFrom, sendTo } from "./client.ts";
import { registerSendCommand } from "./command.ts";
import type { MeshMessageSender } from "./protocol.ts";
import { type MeshListenerHandle, startMeshListener } from "./server.ts";
import {
	type MeshIdleSubscription,
	type MeshPeerKind,
	meshSocketPath,
	readRegistry,
	readSubscriptions,
	removePeer,
	removeSubscription,
	SUBSCRIPTION_TTL_MS,
	sweepRegistry,
	sweepSubscriptions,
	upsertPeer,
} from "./state.ts";
import { messageTool, peersTool } from "./tools.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin"],
	note: "Unix-domain sockets (AF_UNIX) are unavailable on Windows",
};

/** Injected environment for `registerMesh`; every field has a real default. */
export interface MeshExtensionDeps {
	/** Clock for the subscription TTL sweep and notice timestamps (default `Date.now`). */
	now?: () => number;
}

export function registerMesh(pi: ExtensionAPI, deps: MeshExtensionDeps = {}): void {
	if (!knobBoolean("TORUS_MESH", "mesh", "enabled", true, parseZeroDisables)) return;

	const now = deps.now ?? Date.now;

	const deliverNotice = async (
		sub: MeshIdleSubscription,
		text: string,
		from?: MeshMessageSender,
	): Promise<void> => {
		// No registry record, a dead pid, or a missing socket file all mean the
		// requester is gone: the notice is dropped silently (sendTo's own
		// liveness pre-checks return offline without connecting). The
		// subscription is already consumed — there is no retry.
		const record = readRegistry().find((peer) => peer.id === sub.requester.id);
		if (record) {
			await sendTo(record, [
				from
					? { type: "message", text, notice: true, from }
					: { type: "message", text, notice: true },
			]);
		}
	};

	/**
	 * The registry snapshots the session name at session_start, but the name
	 * can arrive later (the background auto-title after the first turn, or a
	 * manual /name): each settle refreshes the own record's title so peers
	 * see the rename within one transition, and the notice text built right
	 * after it carries the fresh name too.
	 */
	const refreshOwnTitle = (sessionId: string): void => {
		const record = readRegistry().find((peer) => peer.id === sessionId);
		const title = pi.getSessionName() ?? "";
		if (record && record.title !== title) upsertPeer({ ...record, title });
	};

	/**
	 * Fire this session's pending idle/exit notices to every subscriber.
	 * Exactly-once by construction: each sidecar entry is removed
	 * synchronously at fire time, before any send completes, so a second
	 * transition (or a quit right after idle) reads an empty sidecar and
	 * never re-fires. Sends are best-effort through the mesh client.
	 */
	const fireNotices = (
		watchedId: string,
		mode: "idle" | "exit",
		aborted: boolean,
	): Promise<unknown>[] => {
		const subs = readSubscriptions(watchedId);
		const title = pi.getSessionName() ?? "";
		const atMs = now();
		const at = new Date(atMs).toISOString();
		const verb = mode === "idle" ? "went idle" : "exited";
		let text = `session ${title} ${verb} at ${at}`;
		if (mode === "idle" && aborted) text += " (last run aborted)";
		// The firing session is the notice's sender: its registry record (kept
		// until after the sends flush) renders as the receiver's from header.
		const from = senderFrom(watchedId);
		const sends: Promise<unknown>[] = [];
		for (const sub of subs) {
			removeSubscription(watchedId, sub.requester.id);
			// Fire-time TTL: an entry past SUBSCRIPTION_TTL_MS is consumed
			// silently here, not only at session_start's sweep — the sweep
			// misses entries that expire while this session keeps running.
			if (atMs - sub.requestedAt < SUBSCRIPTION_TTL_MS) {
				sends.push(deliverNotice(sub, text, from));
			}
		}
		return sends;
	};

	pi.registerTool(peersTool);
	pi.registerTool(messageTool);
	registerSendCommand(pi);

	let live: MeshListenerHandle | null = null;
	let registeredId: string | null = null;

	pi.on("session_start", (_event, ctx) => {
		// A session replacement re-fires session_start while the previous
		// listener may still hold the socket: close it before re-binding.
		if (live) {
			live.close();
			live = null;
		}
		const id = ctx.sessionManager.getSessionId();
		// A session replacement re-registered under a new id: the previous
		// record points at a session that no longer exists, so it is dropped
		// before the new one is upserted and the registry holds only the
		// live binding.
		if (registeredId !== null && registeredId !== id) removePeer(registeredId);
		const sock = meshSocketPath(id);
		live = startMeshListener({ pi, ctx });
		registeredId = id;
		const childMeshKind = process.env["TORUS_MESH_KIND"];
		upsertPeer({
			id,
			title: pi.getSessionName() ?? "",
			pid: process.pid,
			kind: isEngineChild() ? ((childMeshKind || "delegation") as MeshPeerKind) : "interactive",
			project: projectKeyFor(process.cwd()),
			cwd: process.cwd(),
			sock,
			agent: process.env["TORUS_AGENT"] ?? "",
			model: ctx.model?.id ?? "",
			startedAt: Date.now(),
			subscriptions: [],
		});
		sweepRegistry(pidAlive);
		sweepSubscriptions(now());
	});
	// The engine's final-idle signal: every settle is this session's next idle
	// transition. The sends do not hold the settle boundary.
	pi.on("agent_settled", (event, ctx) => {
		refreshOwnTitle(ctx.sessionManager.getSessionId());
		void Promise.allSettled(fireNotices(ctx.sessionManager.getSessionId(), "idle", event.aborted));
	});

	pi.on("session_shutdown", (_event, ctx) => {
		// The exit transition. The engine awaits handler promises, so the exit
		// notices flush before the process leaves; the registry and socket
		// teardown stays synchronous for callers that ignore the promise.
		const sends = fireNotices(ctx.sessionManager.getSessionId(), "exit", false);
		if (registeredId !== null) {
			removePeer(registeredId);
			registeredId = null;
		}
		if (live) {
			live.close();
			live = null;
		}
		return Promise.allSettled(sends).then(() => {});
	});
}

export default function meshExtension(pi: ExtensionAPI): void {
	if (!gateExtension("mesh", PLATFORM_SUPPORT)) return;
	registerMesh(pi);
}
