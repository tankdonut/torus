/**
 * torus — model-fallback extension: the in-session chain walker.
 *
 * pi's auto-retry re-hits the SAME model; once it gives up, the error just
 * lands in the transcript. This walker gives a session the down-chain behavior
 * inside itself: when a run settles on an engine-signaled model-error turn, the
 * session moves to the next credentialed chain candidate, the failed attempt is
 * omitted from model context, and one boundary continuation re-runs the turn on
 * the new model. Same session, same transcript, context kept.
 *
 * The main session and every delegated child load it (engine-child.ts), so a
 * child falls back without a respawn; roster's walk stays as the outer net for
 * children that cannot walk (JSON-mode fallback, ACP agents) and resumes after
 * the model a child already reached.
 */

import { isContextOverflow } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { flashActive, markModelFailed, resolveModels } from "../models/index.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { setTorusChip } from "../statusline-chip.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
};

/** A failed model turn awaiting the walker's decision (the last error wins). */
interface FailedTurn {
	/** Persisted entry id of the errored assistant message — the context_edit target. */
	entryId: string;
	/** The errored assistant message (stopReason "error"). */
	message: TurnEndEvent["message"] & { role: "assistant" };
}

let pendingFailedTurn: FailedTurn | null = null;

/** Clears walker state (tests only). */
export function resetChainWalkerForTesting(): void {
	pendingFailedTurn = null;
}

/** Statusline chip key for fast-tier-only mode; `torus:`-prefixed like the other extension-owned chips. */
export const FLASH_STATUS_KEY = "torus:flash";
const FLASH_CHIP_TEXT = "flash";

/**
 * Fast-tier-only mode's session half. The chains alone would leave the lead
 * on whatever model the engine picked, and a team member on an exact id its
 * spec named past the chain. A model already on the fast chain stays (a
 * resumed session keeps its recorded model); anything else moves to the
 * fast head, credentialed and outside the no-work cooldown. With no
 * credentialed fast model the session is left alone: the chip still marks
 * the mode, and the first delegation reports the empty chain.
 */
async function pinFlashSession(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (!flashActive()) return;
	setTorusChip(FLASH_STATUS_KEY, ctx.ui.theme.fg("accent", FLASH_CHIP_TEXT));
	const current = ctx.model;
	const fast = resolveModels("fast");
	if (current && fast.includes(`${current.provider}/${current.id}`)) return;
	const head = fast[0];
	if (head === undefined) return;
	const slash = head.indexOf("/");
	const model = ctx.modelRegistry.find(head.slice(0, slash), head.slice(slash + 1));
	if (!model) return;
	if (await pi.setModel(model)) {
		ctx.ui.notify(`flash: session model set to ${head}`, "info");
	}
}

/**
 * Locate the current model on a chain: the primary tier when it lists the
 * model, else the fast tier. Undefined when the model is outside both — the
 * session is then running a model the user picked outside torus's chains,
 * and a failure there stays the engine's own business.
 */
function walkChainFor(modelId: string): { chain: string[]; index: number } | undefined {
	const primary = resolveModels("primary");
	const index = primary.indexOf(modelId);
	if (index >= 0) return { chain: primary, index };
	const fast = resolveModels("fast");
	const fastIndex = fast.indexOf(modelId);
	if (fastIndex >= 0) return { chain: fast, index: fastIndex };
	return undefined;
}

export function registerChainWalker(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		pendingFailedTurn = null;
		await pinFlashSession(pi, ctx);
	});

	pi.on("turn_end", (event) => {
		const message = event.message;
		pendingFailedTurn =
			event.outcome === "error" && message.role === "assistant"
				? { entryId: event.messageEntryId, message }
				: null;
	});

	pi.on("agent_before_settle", async (_event, ctx) => {
		const failed = pendingFailedTurn;
		pendingFailedTurn = null;
		if (!failed) return;
		const current = ctx.model;
		if (!current) return;
		const modelId = `${current.provider}/${current.id}`;
		const located = walkChainFor(modelId);
		if (located === undefined) return;
		// Context overflow is compaction recovery's job, not the chain's:
		// another model changes nothing about an oversized context.
		if (isContextOverflow(failed.message, current.contextWindow)) return;
		for (const next of located.chain.slice(located.index + 1)) {
			const slash = next.indexOf("/");
			const model = ctx.modelRegistry.find(next.slice(0, slash), next.slice(slash + 1));
			// A credentialed entry can still be absent from the registry: Radius
			// serves each account its own catalog, so an organization can disable
			// a model the chain lists. Skip such an entry for the next leg.
			if (!model) continue;
			// A false setModel means the target has no configured auth — leave the
			// error visible instead of continuing on a model that cannot answer.
			if (!(await pi.setModel(model))) return;
			// This process's no-work cooldown skips the model from here on,
			// exactly like a rejected attempt.
			markModelFailed(modelId);
			// In a delegated child this reaches the parent as an
			// extension_ui_request event and lands in the run's action log.
			ctx.ui.notify(`↻ ${modelId} produced no work — falling back to ${next}`, "warning");
			return {
				entries: [
					// Drop the failed attempt from model context so the boundary
					// continuation is runnable and the next model re-runs the turn
					// fresh (the raw error message stays in session history).
					{ type: "context_edit", targetId: failed.entryId, replacement: null },
				],
				continue: true,
			};
		}
	});
}

export default function modelFallbackExtension(pi: ExtensionAPI): void {
	if (!gateExtension("model-fallback", PLATFORM_SUPPORT)) return;
	registerChainWalker(pi);
}
