/**
 * torus — the torus statusline's shared write/read surface, promoted out of
 * the ui entry so the goal, prompts, roster, and automode entries push chips
 * and repaint without importing a manifest entry.
 *
 * The goal/permission chip setters, the persona colors, the model/effort
 * state, and the composite `torus` segment builder (buildStatus +
 * refreshTorusStatus) live here; the ui entry imports this module back for its
 * widget bodies and event handlers. Module-local state stays module-local:
 * each manifest entry loads its own instance, so a non-ui instance renders no
 * mcp chip (registered count zero) exactly as before the move.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fleetRowLive } from "./fleet-strip.ts";
import { mcpStatusText } from "./mcp-status.ts";
import { BUILTIN_PROVIDER_ENV_KEYS, providerAvailabilities } from "./models/index.ts";
import { sessionPersona } from "./registry.ts";
import {
	GOAL_CHIP_KEY,
	LSP_TEXT_KEY,
	MODEL_STATE_KEY,
	PERMISSION_KEY,
	setSharedState,
	sharedState,
} from "./shared-state.ts";
import { setTorusChip } from "./statusline-chip.ts";
import { padStatusHead } from "./text.ts";

export const STATUS_KEY = "torus";

/** Test/interop hook: set the model+effort state the statusline renders. */
export function setStatusModel(model: string | undefined, effort: string | undefined): void {
	const state = modelState();
	state.model = model;
	state.effort = effort;
	state.provider = undefined;
}

/**
 * One usage-error dialect for every registerCommand site: a usage error is
 * `Usage: /<name> <spec>` (capital U, no extension prefix) surfaced through
 * ctx.ui.notify at ERROR level; any non-usage failure is `<extension>:
 * <message>` at error/warning by severity.
 */
export function cmdUsage(command: string, argsSpec: string): string {
	return `Usage: ${command} ${argsSpec}`;
}

/**
 * Goal banner payload pushed by the goal extension: state plus the collapsed
 * objective head. Complete/unset drops the banner; the statusline itself never
 * carries the goal (it dominated the line), the banner widget does. Lives on
 * shared state, not a module local: pi loads each manifest entry with its own
 * module root, so the goal extension's push and the ui entry's banner read are
 * different instances of this file.
 */
export interface GoalChip {
	status: "active" | "paused";
	head: string;
}

export function goalChip(): GoalChip | undefined {
	return sharedState<GoalChip | undefined>(GOAL_CHIP_KEY, () => undefined);
}

/** Permission-mode chip state pushed by the automode extension. */
type PermissionChip = { kind: "default" | "auto" | "bypass"; degraded: boolean };

function permissionChip(): PermissionChip | undefined {
	return (globalThis as Record<symbol, unknown>)[PERMISSION_KEY] as PermissionChip | undefined;
}

/**
 * Prod hook for the automode extension. The chip is always on, in the sbx:
 * style: dim `perm:default`, green `perm:auto` (amber `perm:auto·ask` once the
 * circuit breaker degrades the session to asking), red `perm:bypass` for the
 * whole startup-locked session so the missing guards stay visible. Toggle
 * rides `/automode auto|default`.
 */
export function setStatusPermission(mode: "auto" | "default" | "bypass", degraded = false): void {
	setSharedState(PERMISSION_KEY, {
		kind: mode,
		degraded: mode === "auto" && degraded,
	});
}

/**
 * Persona colors are raw RGB (truecolor) rather than theme keys: distinct
 * keys can resolve to identical colors in a theme (observed collisions made
 * personas indistinguishable), and raw values keep the editor border and the
 * statusline chip exactly in sync on every surface.
 */
export const PERSONA_COLORS: Record<string, [number, number, number]> = {
	leader: [86, 182, 194],
	builder: [80, 250, 123],
	explorer: [241, 196, 15],
	librarian: [189, 147, 249],
	reviewer: [255, 85, 85],
	critic: [255, 140, 0],
	dreamer: [255, 121, 198],
	looker: [142, 200, 255],
};

export function personaFg(persona: string, text: string): string {
	const rgb = PERSONA_COLORS[persona];
	if (!rgb) return text;
	const [r, g, b] = rgb;
	return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

/**
 * Current model / effort / provider, seeded from ctx and kept fresh via
 * events. Lives on shared state, not module locals: a rebind (/reload,
 * /resume) re-imports this file, and instance locals would drop the last
 * real model — the reloaded chip would paint with no model segment and both
 * providers dim until some later event re-seeded (a reload whose
 * session_start carries the engine's transient "unknown" model never
 * re-seeds here). The chip store already survives rebinds the same way.
 */
type ModelState = { model?: string; effort?: string; provider?: string };
export function modelState(): ModelState {
	return sharedState(MODEL_STATE_KEY, () => ({}));
}

/** MCP connected/registered counts; refreshed on session_start + turn_start and by the ui entry's settle-poll. */
let mcpCounts = { connected: 0, registered: 0 };

/** Write path for the ui entry's event-fed refresh; the counts stay module-local (see the header note). */
export function setMcpCounts(connected: number, registered: number): void {
	mcpCounts = { connected, registered };
}

/** Read path for the ui entry's settle-poll liveness check. */
export function mcpCountsLive(): { connected: number; registered: number } {
	return mcpCounts;
}

/** Test/interop hook: set the MCP counts and goal chip the status surfaces render. */
export function setStatusExtras(
	mcp: { connected: number; registered: number } | null,
	goal: GoalChip | null,
): void {
	mcpCounts = mcp ?? { connected: 0, registered: 0 };
	setSharedState(GOAL_CHIP_KEY, goal);
}

/** Prod hook for the goal extension: replace the rendered goal chip payload. */
export function setStatusGoal(goal: GoalChip | undefined): void {
	setSharedState(GOAL_CHIP_KEY, goal);
}

function lspText(): string | undefined {
	return (globalThis as Record<symbol, unknown>)[LSP_TEXT_KEY] as string | undefined;
}

function shortModelId(id: string): string {
	const slash = id.indexOf("/");
	return slash === -1 ? id : id.slice(slash + 1);
}

type AppTheme = ExtensionContext["ui"]["theme"];
export type StatusPainter = Pick<AppTheme, "fg" | "bold">;

export function buildStatus(theme?: StatusPainter): string {
	const available = providerAvailabilities();
	const engine = process.env["TORUS_ENGINE"] ?? "pi";
	// The chip lists every credentialed chain provider, with the provider the
	// session's current model runs on emphasized — after a chain fallback
	// (zai → opencode-go → radius) the line shows which leg is live, not just what's
	// configured.
	const { model, effort, provider } = modelState();
	const activeProvider = provider ?? (model?.includes("/") ? model.split("/")[0] : undefined);
	const providerParts = Object.keys(BUILTIN_PROVIDER_ENV_KEYS)
		.filter((p) => available[p])
		.map((p) =>
			p === activeProvider
				? theme
					? theme.fg("accent", theme.bold(p))
					: p
				: theme
					? theme.fg("dim", p)
					: p,
		);
	const providers = providerParts.length
		? providerParts.join(theme ? theme.fg("dim", "|") : "|")
		: theme
			? theme.fg("dim", "no-keys")
			: "no-keys";
	const persona = sessionPersona();

	const sep = theme ? theme.fg("dim", " · ") : " · ";
	// the ring glyph echoes the torus mark; the head pads to the band's shared
	// column so this row's separator lines up with the fleet and goal rows',
	// but only while those rows share the band (alone, the pad is dead columns).
	// Liveness reads registry and goal state, not the strip's last render, so
	// every row agrees within one repaint pass.
	const styleBrand = (head: string) => (theme ? theme.fg("accent", theme.bold(head)) : head);
	const brand =
		goalChip() !== undefined || fleetRowLive()
			? padStatusHead("◉ torus", styleBrand)
			: styleBrand("◉ torus");

	const segments = [brand];
	// identity block: persona, model, and thinking effort share the persona
	// color so the active configuration reads as one group; model ids are
	// shortened ("zai/glm-4.7" -> "glm-4.7") to keep the line short
	const modelText = model ? shortModelId(model) : undefined;
	if (persona) {
		segments.push(personaFg(persona, persona));
		if (modelText) segments.push(personaFg(persona, modelText));
		if (effort) segments.push(personaFg(persona, effort));
	} else if (modelText) {
		segments.push(theme ? theme.fg("dim", modelText) : modelText);
	}
	segments.push(providers);
	// the stock engine is the norm — tag the line only when overridden
	if (engine !== "pi") {
		segments.push(theme ? theme.fg("dim", `[${engine}]`) : `[${engine}]`);
	}
	const permission = permissionChip();
	if (permission) {
		const text =
			permission.kind === "bypass"
				? "perm:bypass"
				: permission.kind === "default"
					? "perm:default"
					: permission.degraded
						? "perm:auto·ask"
						: "perm:auto";
		const color =
			permission.kind === "bypass"
				? "error"
				: permission.kind === "default"
					? "dim"
					: permission.degraded
						? "warning"
						: "success";
		segments.push(theme ? theme.fg(color, text) : text);
	}
	const mcpText = mcpStatusText(mcpCounts.connected, mcpCounts.registered);
	if (mcpText) {
		const color = mcpCounts.connected > 0 ? "success" : "warning";
		segments.push(theme ? theme.fg(color, mcpText) : mcpText);
	}
	// the absorbed pi-lsp status: pre-styled (SGR baked in), rendered right after
	// the mcp count so the two health chips read as one group
	const lsp = lspText();
	if (lsp) segments.push(lsp);
	// the objective never rides this line (it dominated it): an active goal
	// paints the torus-goal banner widget instead, so its absence here is design
	return segments.join(sep);
}

/**
 * Single render path for the torus statusline key. Live ctx wins over the
 * cached model/effort: other manifest entries (prompts, goal) repaint through
 * their own module instance of this file, where the event-fed cache never
 * receives model_select — and same-model persona switches emit no event at
 * all — so any stale cache would paint a model the engine already left.
 */
export function refreshTorusStatus(ctx: ExtensionContext): void {
	// The "unknown" placeholder is skipped: during rebinds (/reload, /resume)
	// the live ctx can briefly carry it before the model registry reloads, and
	// caching it would paint a phantom model chip until the next model_select.
	const id = ctx.model?.id;
	if (id !== undefined && id !== "unknown") {
		const state = modelState();
		state.model = id;
		state.provider = ctx.model?.provider;
	}
	const state = modelState();
	state.effort = ctx.thinkingLevel ?? state.effort;
	setTorusChip(STATUS_KEY, buildStatus(ctx.ui.theme));
}
