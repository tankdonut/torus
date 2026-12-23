/**
 * torus — mouse-region wrappers shared by the delegation surfaces in the
 * transcript: left-click opens the fleet browser on that delegation (list view
 * when no id), hover bolds. Promoted out of the notify entry so the roster
 * entry wraps its own tool blocks without importing a manifest entry.
 */

import { type Component, MouseRegion, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { FLEET_OPENER } from "./registry.ts";

type FleetOpener = (delegationId?: string) => void;

function opener(): FleetOpener | undefined {
	return (globalThis as Record<symbol, unknown>)[FLEET_OPENER] as FleetOpener | undefined;
}

/** Single hovered marker across the transcript: a move over one clears the last. */
let hoveredMarker: { hovered: boolean } | null = null;

/**
 * Mouse-region wrapper shared by every delegation surface in the transcript
 * (markers here, the torus_delegate tool block in roster): left-click opens
 * the fleet browser on that delegation (list view when no id), hover bolds.
 */
export function clickable(lines: Component[], delegationId: string | undefined): Component {
	const state = { hovered: false };
	const inner = new (class implements Component {
		render(width: number): string[] {
			return lines
				.flatMap((component) => component.render(width))
				.map((line) => (state.hovered ? `\x1b[1m${line}\x1b[22m` : line));
		}
		invalidate(): void {}
	})();
	return new MouseRegion(inner, (event) => {
		if (event.type === "move") {
			if (hoveredMarker && hoveredMarker !== state) hoveredMarker.hovered = false;
			state.hovered = true;
			hoveredMarker = state;
			return undefined;
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		const open = opener();
		if (open) {
			open(delegationId);
			return { handled: true };
		}
		return undefined;
	});
}

/**
 * Per-line click routing for multi-line markers: each logical line carries its
 * own fleet target (id opens that run's detail, null the list, undefined
 * nothing). Lines wrap at the render width, so targets track rendered rows.
 */
export function clickableLines(
	lines: string[],
	targets: Array<string | null | undefined>,
): Component {
	const state = { hovered: false };
	let rowTargets: Array<string | null | undefined> = [];
	const inner = new (class implements Component {
		render(width: number): string[] {
			const rows: string[] = [];
			rowTargets = [];
			for (const [index, line] of lines.entries()) {
				for (const row of wrapTextWithAnsi(line, Math.max(1, width))) {
					rows.push(state.hovered ? `\x1b[1m${row}\x1b[22m` : row);
					rowTargets.push(targets[index]);
				}
			}
			return rows;
		}
		invalidate(): void {}
	})();
	return new MouseRegion(inner, (event) => {
		if (event.type === "move") {
			if (hoveredMarker && hoveredMarker !== state) hoveredMarker.hovered = false;
			state.hovered = true;
			hoveredMarker = state;
			return undefined;
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		const target = rowTargets[event.y];
		if (target === undefined) return undefined;
		const open = opener();
		if (!open) return undefined;
		open(target ?? undefined);
		return { handled: true };
	});
}
