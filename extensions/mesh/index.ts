/**
 * torus — mesh extension (receiving half).
 *
 * The session's mesh surface: a per-session Unix-socket listener that accepts
 * authenticated connections from same-project peers, plus the project
 * registry bookkeeping (own peer record, stale-entry sweep). Inbound message
 * text is injected through `pi.sendUserMessage` with steer delivery. The
 * sending half registers here too: the peer tools and the `/send` command.
 * `TORUS_MESH=0` disables the entire surface: when the knob is off nothing
 * registers, no hook attaches, no socket binds.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { knobBoolean, parseZeroDisables } from "../config/knobs.ts";
import { projectKeyFor } from "../fsutil.ts";
import { gateExtension, isEngineChild, type PlatformSupport } from "../platform.ts";
import { pidAlive } from "../registry.ts";
import { registerSendCommand } from "./command.ts";
import { type MeshListenerHandle, startMeshListener } from "./server.ts";
import {
	type MeshPeerKind,
	meshSocketPath,
	removePeer,
	sweepRegistry,
	upsertPeer,
} from "./state.ts";
import { messageTool, peersTool } from "./tools.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin"],
	note: "Unix-domain sockets (AF_UNIX) are unavailable on Windows",
};

export function registerMesh(pi: ExtensionAPI): void {
	if (!knobBoolean("TORUS_MESH", "mesh", "enabled", true, parseZeroDisables)) return;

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
	});

	pi.on("session_shutdown", () => {
		if (registeredId !== null) {
			removePeer(registeredId);
			registeredId = null;
		}
		if (live) {
			live.close();
			live = null;
		}
	});
}

export default function meshExtension(pi: ExtensionAPI): void {
	if (!gateExtension("mesh", PLATFORM_SUPPORT)) return;
	registerMesh(pi);
}
