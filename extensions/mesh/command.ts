/**
 * The `/send` command: the human-facing sending half of the session mesh.
 * `/send <session> <text>` resolves the target exactly like torus_message
 * does and delivers one message frame; the outcome surfaces through
 * ctx.ui.notify (info on delivery, error on refused/offline).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cmdUsage } from "../torus-status.ts";
import { listPeers, resolvePeers, type SendResult, senderFrom, sendTo } from "./client.ts";
import type { MeshFrame } from "./protocol.ts";

/** One outcome line per peer, the same dialect the tools report. */
function outcomeLine(id: string, result: SendResult): string {
	if (result.outcome === "delivered") return `${id}: delivered`;
	if (result.outcome === "refused") {
		return `${id}: refused (${result.reason ?? "peer refused"})`;
	}
	return `${id}: offline`;
}

export async function sendCommand(args: string, ctx: ExtensionContext): Promise<void> {
	const trimmed = args.trim();
	const split = trimmed.indexOf(" ");
	const target = split === -1 ? "" : trimmed.slice(0, split);
	const text = split === -1 ? "" : trimmed.slice(split + 1).trim();
	if (target.length === 0 || text.length === 0) {
		ctx.ui.notify(cmdUsage("/send", "<session> <text>"), "error");
		return;
	}
	const ownId = ctx.sessionManager.getSessionId();
	const from = senderFrom(ownId);
	const peers = listPeers(ownId);
	const resolution = resolvePeers(target, peers);
	if (resolution.status === "unknown") {
		ctx.ui.notify(`${target}: offline`, "error");
		return;
	}
	if (resolution.status === "ambiguous") {
		const candidates = resolution.matches.map((peer) => `${peer.id} "${peer.title}"`).join(", ");
		ctx.ui.notify(`refused: "${target}" matches several peers; pick one: ${candidates}`, "error");
		return;
	}
	const frames: MeshFrame[] = [from ? { type: "message", text, from } : { type: "message", text }];
	const lines: string[] = [];
	let delivered = 0;
	for (const peer of resolution.peers) {
		let result: SendResult;
		try {
			result = await sendTo(peer, frames);
		} catch {
			result = { outcome: "offline" };
		}
		if (result.outcome === "delivered") delivered += 1;
		lines.push(outcomeLine(peer.id, result));
	}
	const level = delivered === resolution.peers.length ? "info" : "error";
	ctx.ui.notify(lines.join("\n"), level);
}

export function registerSendCommand(pi: ExtensionAPI): void {
	pi.registerCommand("send", {
		description: "Send a message to a mesh peer: /send <session> <text>",
		handler: sendCommand,
	});
}
