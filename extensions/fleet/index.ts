/**
 * torus — the ambient fleet strip entry.
 *
 * The strip component, its liveness probe, and the widget key live in
 * `extensions/fleet-strip.ts` (a non-entry module the ui entry also imports);
 * this entry registers the widget and the alt+N shortcuts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createFleetStrip, FLEET_WIDGET_KEY, opener, stableRunning } from "../fleet-strip.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	deps: [{ name: "tmux", required: false, note: "optional delegation panes and fleet views" }],
};

const SLOT_KEYS = [
	"alt+1",
	"alt+2",
	"alt+3",
	"alt+4",
	"alt+5",
	"alt+6",
	"alt+7",
	"alt+8",
	"alt+9",
] as const;

export function registerFleetWidget(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setWidget(FLEET_WIDGET_KEY, (tui, theme) => createFleetStrip(tui, theme));
	});
	for (const [index, key] of SLOT_KEYS.entries()) {
		pi.registerShortcut(key, {
			description: `Open torus fleet detail on running agent ${index + 1}`,
			handler: async (ctx) => {
				if (!ctx.hasUI) return;
				const record = stableRunning()[index];
				if (!record) return;
				opener()?.(record.id);
			},
		});
	}
}

export default function fleetExtension(pi: ExtensionAPI): void {
	if (!gateExtension("fleet", PLATFORM_SUPPORT)) return;
	registerFleetWidget(pi);
}
