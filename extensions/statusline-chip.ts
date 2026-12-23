/**
 * The torus statusline chip store, promoted out of the ui entry so other
 * entries set chips without importing a manifest entry's internals. The map
 * rides globalThis under a `Symbol.for` key (the sanctioned pattern in
 * shared-state.ts), so every module root writes the same store; the
 * `torus-statusline` widget in `extensions/ui` renders it.
 */

/** The torus statusline chips; undefined removes a chip. */
export const CHIPS_KEY = Symbol.for("torus.statusline.chips.v1");
/** The statusline widget's repaint hook, installed at widget creation. */
export const CHIPS_REPAINT_KEY = Symbol.for("torus.statusline.repaint.v1");

function chipsStore(): Map<string, string> {
	const store = globalThis as Record<symbol, unknown>;
	let chips = store[CHIPS_KEY] as Map<string, string> | undefined;
	if (chips === undefined) {
		chips = new Map();
		store[CHIPS_KEY] = chips;
	}
	return chips;
}

/** Test/interop accessor: the live chip map (key → pre-styled text). */
export function torusChips(): Map<string, string> {
	return chipsStore();
}

/** Set or clear one torus statusline chip; repaints the widget when one is mounted. */
export function setTorusChip(key: string, text: string | undefined): void {
	const chips = chipsStore();
	if (text === undefined) chips.delete(key);
	else chips.set(key, text);
	const repaint = (globalThis as Record<symbol, unknown>)[CHIPS_REPAINT_KEY] as
		| (() => void)
		| undefined;
	repaint?.();
}
