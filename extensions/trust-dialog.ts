/**
 * torus — shared trust-dialog vocabulary for the two ask-the-user prompts (the
 * sandbox network-trust dialog and the automode command ask). Two local dialog
 * bodies, one vocabulary: option labels, the esc/timeout window, and a
 * durability line telling the user how long their answer lasts and where it is
 * stored. Promoted out of the ui entry so sandbox and automode never import a
 * manifest entry.
 */

import { knobNumber } from "./config/knobs.ts";

export const TRUST_LABELS = {
	once: "Allow once",
	session: "Always allow (this session)",
	project: "Always allow (this project)",
	deny: "Deny",
	custom: "Custom…",
} as const;

/**
 * How long a trust dialog waits for an answer before resolving undefined
 * (esc/timeout). Env and config are read on every call, so a change applies to
 * the next dialog; a non-positive or unparseable value falls back to the
 * two-minute default.
 */
export function trustDialogTimeoutMs(): number {
	const n = knobNumber("TORUS_TRUST_DIALOG_TIMEOUT_MS", "ui", "trustDialogTimeoutMs", 120_000);
	return Number.isFinite(n) && n > 0 ? n : 120_000;
}

/** Durability detail line for a trust dialog: how long the answer lasts, and its store. */
export function trustDurabilityLine(persistent: boolean, store?: string): string {
	return persistent
		? `persists for this project${store !== undefined ? ` · stored in ${store}` : ""}`
		: "session only · resets on restart";
}
