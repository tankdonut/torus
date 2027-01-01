/**
 * torus message — inject a message into a live session of the current
 * project from any terminal, with no model in the loop.
 *
 * Booted only by the `torus message` launcher subcommand (runtime/bin/torus.mjs
 * intercepts it before the pi passthrough and calls runMeshCli); this module
 * is not a pi manifest extension. Like the config CLI it runs to completion
 * and its return value is the process exit status: 0 delivered, 1 on usage
 * error, refusal, or offline.
 *
 * The CLI is a fresh process: the project state dir derives from process.cwd()
 * (extensions/fsutil.ts projectStateDir) and TORUS_HOME is honored exactly as
 * the session-side code honors it — no env is scrubbed or pinned here. The
 * registry and mesh secret are read directly and the peer's Unix socket is
 * contacted over the shared mesh client; the engine is never spawned.
 */

import { knobBoolean, parseZeroDisables } from "../config/knobs.ts";
import { listPeers, resolvePeers, type SendResult, sendTo } from "./client.ts";
import type { MeshFrame } from "./protocol.ts";

/** One outcome line per peer, keyed on the session title, mirroring the torus_message tool dialect. */
function outcomeLine(title: string, result: SendResult): string {
	if (result.outcome === "delivered") return `${title}: delivered`;
	if (result.outcome === "refused") {
		return `${title}: refused (${result.reason ?? "peer refused"})`;
	}
	return `${title}: offline`;
}

/**
 * Entry point for the launcher's `torus message` subcommand. argv is
 * post-verb: [session, ...textWords], positionals only. Returns the process
 * exit status: 0 when every resolved peer delivered, 1 otherwise.
 */
export async function runMeshCli(argv: string[]): Promise<number> {
	const out = (line: string) => process.stdout.write(`${line}\n`);
	const err = (line: string) => process.stderr.write(`${line}\n`);
	// The kill switch precedes every other step: with the knob off the CLI
	// touches neither the registry nor any socket, like the session side.
	if (!knobBoolean("TORUS_MESH", "mesh", "enabled", true, parseZeroDisables)) {
		err("torus: mesh is disabled (TORUS_MESH=0 or mesh.enabled: false)");
		return 1;
	}
	if (argv.length < 2) {
		err("Usage: torus message <session> <text>");
		return 1;
	}
	const target = argv[0] ?? "";
	const text = argv.slice(1).join(" ");
	// The CLI is not itself a mesh peer, so no id is excluded from the list.
	const peers = listPeers("");
	const resolution = resolvePeers(target, peers);
	if (resolution.status === "unknown") {
		out(`${target}: offline`);
		return 1;
	}
	if (resolution.status === "ambiguous") {
		const candidates = resolution.matches.map((peer) => `${peer.id} "${peer.title}"`).join(", ");
		out(`refused: "${target}" matches several peers; pick one: ${candidates}`);
		return 1;
	}
	// The CLI is not itself a mesh peer, so there is no registry record to
	// send: it identifies itself as the operator typing from a terminal, and
	// the receiver renders that as its `[torus mesh] from` header.
	const frames: MeshFrame[] = [
		{ type: "message", text, from: { id: "operator-cli", title: "operator via torus message" } },
	];
	let delivered = 0;
	for (const peer of resolution.peers) {
		let result: SendResult;
		try {
			result = await sendTo(peer, frames);
		} catch {
			result = { outcome: "offline" };
		}
		out(outcomeLine(peer.title, result));
		if (result.outcome === "delivered") delivered += 1;
	}
	return delivered === resolution.peers.length ? 0 : 1;
}
