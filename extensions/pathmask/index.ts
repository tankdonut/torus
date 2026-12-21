/**
 * torus — pathmask extension.
 *
 * Display-only masking of long torus-owned paths in the built-in read, edit,
 * and write tool headers. Each built-in is re-registered under its own name
 * with an overridden renderCall that renders maskPath()'d paths ($TORUS_STATE,
 * worktree roots, and the OS home collapse); the engine resolves omitted
 * slots to the built-in renderers, so results keep pi's own presentation
 * (line counts, expandable content, settled diffs). Only the streaming
 * edit/write previews are renderCall-owned and give way to the short header.
 * TORUS_PATHMASK=0 disables. Model-facing tool output is never touched.
 */

import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { knobBoolean, parseZeroDisables } from "../config/knobs.ts";
import { maskPath } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	note: "display-only tool-header path masking",
};

/** Masked path text for a header, or "..." when the arg is absent. */
function headerPath(raw: unknown): string {
	return typeof raw === "string" && raw.length > 0 ? maskPath(raw) : "...";
}

export function registerPathmask(pi: ExtensionAPI): void {
	if (!knobBoolean("TORUS_PATHMASK", "pathmask", "enabled", true, parseZeroDisables)) return;
	const cwd = process.cwd();

	const read = createReadToolDefinition(cwd);
	pi.registerTool({
		...read,
		renderCall(args, theme) {
			let text = `${theme.fg("toolTitle", theme.bold("read"))} ${theme.fg("accent", headerPath(args.path))}`;
			const parts: string[] = [];
			if (args.offset !== undefined && args.offset !== null)
				parts.push(`offset=${String(args.offset)}`);
			if (args.limit !== undefined && args.limit !== null)
				parts.push(`limit=${String(args.limit)}`);
			if (parts.length > 0) text += theme.fg("dim", ` (${parts.join(", ")})`);
			return new Text(text, 0, 0);
		},
	});

	const edit = createEditToolDefinition(cwd);
	pi.registerTool({
		...edit,
		renderCall(args, theme) {
			let text = `${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("accent", headerPath(args.path))}`;
			const ops = Array.isArray(args.edits) ? args.edits.length : 1;
			if (ops > 0) text += theme.fg("dim", ` (${ops} edit${ops === 1 ? "" : "s"})`);
			return new Text(text, 0, 0);
		},
	});

	const write = createWriteToolDefinition(cwd);
	pi.registerTool({
		...write,
		renderCall(args, theme) {
			let text = `${theme.fg("toolTitle", theme.bold("write"))} ${theme.fg("accent", headerPath(args.path))}`;
			if (typeof args.content === "string") {
				text += theme.fg("dim", ` (${args.content.length} chars)`);
			}
			return new Text(text, 0, 0);
		},
	});
}

export default function pathmaskExtension(pi: ExtensionAPI): void {
	if (!gateExtension("pathmask", PLATFORM_SUPPORT)) return;
	registerPathmask(pi);
}
