/**
 * torus — pathmask extension.
 *
 * Display-only masking of long torus-owned paths in built-in tool headers.
 * Each built-in is re-registered under its own name with an overridden
 * renderCall that renders maskPath()'d paths and maskText()'d commands
 * ($TORUS_STATE, worktree roots, and the OS home collapse); the engine
 * resolves omitted slots to the built-in renderers, so results keep pi's own
 * presentation (line counts, diffs, expandable output). The write streaming
 * preview is renderCall-owned and gives way to the short header. edit renders
 * its own shell, so both of its slots delegate to the built-in renderers and
 * only rewrite the header of the Box they own (success/error background,
 * streamed diff preview).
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
	type EditToolInput,
	type ExtensionAPI,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { knobBoolean, parseZeroDisables } from "../config/knobs.ts";
import { maskPath, maskText } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	note: "display-only tool-header path masking",
};

type EditDefinition = ReturnType<typeof createEditToolDefinition>;

/** The edit definition with the renderers `createEditToolDefinition` spreads in. */
type EditDefinitionWithRenderers = EditDefinition &
	Required<Pick<EditDefinition, "renderCall" | "renderResult">>;

/** Masked path text for a header, or "..." when the arg is absent. */
function headerPath(raw: unknown, cwd: string): string {
	return typeof raw === "string" && raw.length > 0 ? maskPath(raw, cwd) : "...";
}

function editHeader(args: EditToolInput, theme: Theme, cwd: string): string {
	let text = `${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("accent", headerPath(args.path, cwd))}`;
	const ops = Array.isArray(args.edits) ? args.edits.length : 1;
	if (ops > 0) text += theme.fg("dim", ` (${ops} edit${ops === 1 ? "" : "s"})`);
	return text;
}

/**
 * Rewrite the header line of the edit row's Box, the first child the built-in
 * renderer adds. Everything else in that Box (its success/error background,
 * the streamed diff preview) stays the engine's.
 */
function maskEditHeader(component: unknown, args: EditToolInput, theme: Theme, cwd: string): void {
	const header = component instanceof Box ? component.children[0] : undefined;
	if (header instanceof Text) header.setText(editHeader(args, theme, cwd));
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

	// edit renders its own shell, so its success/error color is the background
	// of the Box the built-in renderers build and share through context.state:
	// a Text header here would leave the result renderer without that Box.
	const edit = createEditToolDefinition(cwd) as EditDefinitionWithRenderers;
	pi.registerTool({
		...edit,
		renderCall(args, theme, context) {
			const component = edit.renderCall(args, theme, context);
			context.state["pathmaskCallComponent"] = component;
			maskEditHeader(component, args, theme, cwd);
			return component;
		},
		renderResult(result, options, theme, context) {
			const component = edit.renderResult(result, options, theme, context);
			// The built-in result renderer rebuilds the header from the raw path
			// when the row settles with an error, so the Box is masked again here.
			maskEditHeader(context.state["pathmaskCallComponent"], context.args, theme, cwd);
			return component;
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
