/**
 * Mesh peer tools: `torus_peers` lists the live same-project sessions the
 * registry knows about, and `torus_message` sends text to peers the target
 * resolves to, optionally subscribing to a peer's idle transition. Both run
 * over the shared mesh client and report per-peer outcomes instead of
 * throwing past a failed target.
 */

import { defineTool, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	listPeers,
	resolvePeers,
	type SendResult,
	senderFrom,
	sendTo,
	subscribeIdleFrame,
} from "./client.ts";
import type { MeshFrame } from "./protocol.ts";
import { type MeshPeerRecord, meshSocketPath } from "./state.ts";

const flattenPreview = (text: string, max: number): string =>
	text.replace(/\s+/g, " ").trim().slice(0, max);

/** One outcome line per peer: `<id>: delivered` / `refused (<reason>)` / `offline`. */
function outcomeLine(id: string, result: SendResult): string {
	if (result.outcome === "delivered") return `${id}: delivered`;
	if (result.outcome === "refused") {
		return `${id}: refused (${result.reason ?? "peer refused"})`;
	}
	return `${id}: offline`;
}

function peerLine(peer: MeshPeerRecord): string {
	return (
		`${peer.id} "${peer.title}" (kind: ${peer.kind}, agent: ${peer.agent}, ` +
		`model: ${peer.model}, cwd: ${peer.cwd})`
	);
}

/**
 * Send `frames` to one peer; every failure mode folds into the outcome so a
 * broken target never fails the whole call.
 */
async function sendPeer(peer: MeshPeerRecord, frames: MeshFrame[]): Promise<SendResult> {
	try {
		return await sendTo(peer, frames);
	} catch {
		return { outcome: "offline" };
	}
}

function ownSock(ctx: ExtensionToolContext): string {
	return meshSocketPath(ctx.sessionManager.getSessionId());
}

export const peersTool = defineTool({
	name: "torus_peers",
	label: "Torus Peers",
	description:
		"List the live mesh peers in this project: other torus sessions sharing the project registry. Each line carries id, title, kind, agent, model, and cwd; ids and titles address torus_message targets",
	parameters: Type.Object({}),
	async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
		const peers = listPeers(ctx.sessionManager.getSessionId());
		const text =
			peers.length === 0
				? "No live peers on the project mesh."
				: `${peers.length} live peer(s):\n${peers.map(peerLine).join("\n")}`;
		return {
			content: [{ type: "text", text }],
			details: { count: peers.length },
		};
	},
});

export const messageTool = defineTool({
	name: "torus_message",
	label: "Torus Message",
	description:
		"Send text to one or more live mesh peers over the session mesh. `to` takes a peer id, a unique id prefix, an exact session title, or * for every live peer (self excluded). text is optional only when notifyWhenIdle is true, which also subscribes you to the peer's idle notification. Your session's identity rides the frame as `from`; the peer renders it as a `[torus mesh] from` header. The result reports one outcome per peer: delivered, refused (with reason), or offline",
	parameters: Type.Object({
		to: Type.String({
			description:
				"Target: peer id, unique id prefix, exact session title, or * for all live peers",
		}),
		text: Type.Optional(
			Type.String({ description: "Message text; omit only when notifyWhenIdle is true" }),
		),
		notifyWhenIdle: Type.Optional(
			Type.Boolean({
				description:
					"Also subscribe to the peer's idle notification (you are the requester); default false",
			}),
		),
	}),
	renderCall(args, theme) {
		let text = theme.fg("toolTitle", theme.bold("torus_message"));
		if (typeof args.to === "string" && args.to.length > 0) {
			text += ` ${theme.fg("accent", args.to)}`;
		}
		if (typeof args.text === "string" && args.text.length > 0) {
			text += theme.fg("dim", ` "${flattenPreview(args.text, 60)}"`);
		}
		if (args.notifyWhenIdle === true) text += theme.fg("dim", " (notifyWhenIdle)");
		return new Text(text, 0, 0);
	},
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		const notify = params.notifyWhenIdle === true;
		const text =
			typeof params.text === "string" && params.text.trim().length > 0 ? params.text : undefined;
		if (text === undefined && !notify) {
			return {
				content: [
					{
						type: "text",
						text: "refused: nothing to send; pass text, or set notifyWhenIdle to subscribe without a message",
					},
				],
				details: { error: "nothing-to-send" },
				isError: true,
			};
		}
		const ownId = ctx.sessionManager.getSessionId();
		const from = senderFrom(ownId);
		const peers = listPeers(ownId);
		const resolution = resolvePeers(params.to, peers);
		if (resolution.status === "unknown") {
			return {
				content: [{ type: "text", text: `${params.to}: offline` }],
				details: { peers: 0 },
			};
		}
		if (resolution.status === "ambiguous") {
			const candidates = resolution.matches.map((peer) => `${peer.id} "${peer.title}"`).join(", ");
			return {
				content: [
					{
						type: "text",
						text: `refused: "${params.to}" matches several peers; pick one: ${candidates}`,
					},
				],
				details: { matches: resolution.matches.map((peer) => peer.id) },
				isError: true,
			};
		}
		const frames: MeshFrame[] = [];
		if (text !== undefined) {
			frames.push(from ? { type: "message", text, from } : { type: "message", text });
		}
		if (notify) frames.push(subscribeIdleFrame({ id: ownId, sock: ownSock(ctx) }));
		const lines: string[] = [];
		const results: SendResult[] = [];
		for (const peer of resolution.peers) {
			const result = await sendPeer(peer, frames);
			results.push(result);
			lines.push(outcomeLine(peer.id, result));
		}
		// A refusal means the send as made cannot succeed (over-size text, peer
		// refusal); that is caller-fixable and marks the result as an error.
		// Offline is environmental and does not.
		const delivered = results.filter((result) => result.outcome === "delivered").length;
		const refused = results.filter((result) => result.outcome === "refused").length;
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: { peers: resolution.peers.length },
			isError: delivered === 0 && refused > 0,
		};
	},
});
