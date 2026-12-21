/**
 * torus — pathmask extension.
 *
 * Display-only masking of long torus-owned paths in built-in tool headers.
 * Each built-in is re-registered under its own name with an overridden
 * renderCall that renders maskPath()'d paths and maskText()'d commands
 * ($TORUS_STATE, worktree roots, and the OS home collapse); the engine
 * resolves omitted slots to the built-in renderers, so results keep pi's own
 * presentation (line counts, diffs, expandable output). Only the streaming
 * edit/write previews are renderCall-owned and give way to the short header.
 * TORUS_PATHMASK=0 disables. Model-facing tool output is never touched.
 */

import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { knobBoolean, parseZeroDisables } from "../config/knobs.ts";
import { maskPath, maskText } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	note: "display-only tool-header path masking",
};

/** Masked path text for a header, or "..." when the arg is absent. */
function headerPath(raw: unknown, cwd: string): string {
	return typeof raw === "string" && raw.length > 0 ? maskPath(raw, cwd) : "...";
}

/** The built-in shell renderCall also starts the row timer; keep that alive. */
function startTimer(context: { executionStarted?: boolean; state: Record<string, unknown> }): void {
	if (context.executionStarted && context.state["startedAt"] === undefined) {
		context.state["startedAt"] = Date.now();
		context.state["endedAt"] = undefined;
	}
}

export function registerPathmask(pi: ExtensionAPI): void {
	if (!knobBoolean("TORUS_PATHMASK", "pathmask", "enabled", true, parseZeroDisables)) return;
	const cwd = process.cwd();

	pi.registerTool({
		...createReadToolDefinition(cwd),
		renderCall(args, theme) {
			let text = `${theme.fg("toolTitle", theme.bold("read"))} ${theme.fg("accent", headerPath(args.path, cwd))}`;
			const parts: string[] = [];
			if (args.offset !== undefined && args.offset !== null)
				parts.push(`offset=${String(args.offset)}`);
			if (args.limit !== undefined && args.limit !== null)
				parts.push(`limit=${String(args.limit)}`);
			if (parts.length > 0) text += theme.fg("dim", ` (${parts.join(", ")})`);
			return new Text(text, 0, 0);
		},
	});

	pi.registerTool({
		...createEditToolDefinition(cwd),
		renderCall(args, theme) {
			let text = `${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("accent", headerPath(args.path, cwd))}`;
			const ops = Array.isArray(args.edits) ? args.edits.length : 1;
			if (ops > 0) text += theme.fg("dim", ` (${ops} edit${ops === 1 ? "" : "s"})`);
			return new Text(text, 0, 0);
		},
	});

	pi.registerTool({
		...createWriteToolDefinition(cwd),
		renderCall(args, theme) {
			let text = `${theme.fg("toolTitle", theme.bold("write"))} ${theme.fg("accent", headerPath(args.path, cwd))}`;
			if (typeof args.content === "string") {
				text += theme.fg("dim", ` (${args.content.length} chars)`);
			}
			return new Text(text, 0, 0);
		},
	});

	// Shell headers mask the command string itself: paths typed into commands
	// (cd, git -C, node scripts) are where the longest lines occur.
	const shells: Array<{ definition: ReturnType<typeof createBashToolDefinition>; prompt: string }> =
		[{ definition: createBashToolDefinition(cwd), prompt: "$" }];
	if (process.platform === "win32") {
		shells.push({ definition: createPowerShellToolDefinition(cwd), prompt: "PS>" });
	}
	for (const { definition, prompt } of shells) {
		pi.registerTool({
			...definition,
			renderCall(args, theme, context) {
				startTimer(context);
				const command = typeof args.command === "string" ? args.command : "";
				const display = command.length > 0 ? maskText(command, cwd) : "...";
				let text = `${theme.fg("toolTitle", theme.bold(`${prompt} `))}${theme.fg("accent", display)}`;
				if (args.timeout) text += theme.fg("muted", ` (timeout ${String(args.timeout)}s)`);
				return new Text(text, 0, 0);
			},
		});
	}

	pi.registerTool({
		...createGrepToolDefinition(cwd),
		renderCall(args, theme) {
			const pattern = typeof args.pattern === "string" ? args.pattern : "";
			let text = `${theme.fg("toolTitle", theme.bold("grep"))} ${theme.fg("accent", `/${pattern}/`)}`;
			text += theme.fg(
				"toolOutput",
				` in ${maskPath(typeof args.path === "string" && args.path ? args.path : ".", cwd)}`,
			);
			if (typeof args.glob === "string" && args.glob)
				text += theme.fg("toolOutput", ` (${args.glob})`);
			if (args.limit !== undefined) text += theme.fg("toolOutput", ` limit ${String(args.limit)}`);
			return new Text(text, 0, 0);
		},
	});

	pi.registerTool({
		...createFindToolDefinition(cwd),
		renderCall(args, theme) {
			const pattern = typeof args.pattern === "string" ? args.pattern : "";
			let text = `${theme.fg("toolTitle", theme.bold("find"))} ${theme.fg("accent", pattern)}`;
			text += theme.fg(
				"toolOutput",
				` in ${maskPath(typeof args.path === "string" && args.path ? args.path : ".", cwd)}`,
			);
			if (args.limit !== undefined)
				text += theme.fg("toolOutput", ` (limit ${String(args.limit)})`);
			return new Text(text, 0, 0);
		},
	});

	pi.registerTool({
		...createLsToolDefinition(cwd),
		renderCall(args, theme) {
			let text = `${theme.fg("toolTitle", theme.bold("ls"))} ${theme.fg("accent", headerPath(args.path || ".", cwd))}`;
			if (args.limit !== undefined)
				text += theme.fg("toolOutput", ` (limit ${String(args.limit)})`);
			return new Text(text, 0, 0);
		},
	});
}

export default function pathmaskExtension(pi: ExtensionAPI): void {
	if (!gateExtension("pathmask", PLATFORM_SUPPORT)) return;
	registerPathmask(pi);
}
