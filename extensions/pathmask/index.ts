/**
 * torus — pathmask extension.
 *
 * Display-only masking of long torus-owned paths in built-in tool headers.
 * Each built-in is re-registered under its own name with a renderCall that
 * runs the engine's own renderer and rewrites only the printable text of the
 * header through maskText ($TORUS_STATE_DIR, the worktree roots, TORUS_HOME
 * and the OS home collapse, in the absolute or ~-shortened form the engine
 * prints). The terminal sequences the engine wrote stay byte-for-byte, so its
 * presentation is kept: title colors, read's `:line-range`, its compact skill
 * and docs forms, hyperlinks, the write streaming preview, and the shell row
 * timer. Results are not overridden. edit renders its own shell, so both of
 * its slots delegate to the engine's renderers and only the header line of
 * the Box they share is rewritten.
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
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text } from "@earendil-works/pi-tui";
import { registerBashTool } from "../bash-spawn.ts";
import { knobBoolean, parseZeroDisables } from "../config/knobs.ts";
import { maskText } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { rewritePlainRuns } from "../text.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	note: "display-only tool-header path masking",
};

/** Any built-in `create*ToolDefinition` result; each carries its own parameter schema. */
type BuiltInDefinition = ReturnType<
	| typeof createReadToolDefinition
	| typeof createWriteToolDefinition
	| typeof createBashToolDefinition
	| typeof createPowerShellToolDefinition
	| typeof createGrepToolDefinition
	| typeof createFindToolDefinition
	| typeof createLsToolDefinition
>;

/**
 * One call shape for every built-in renderCall, whose argument and context
 * types differ per tool; `never` keeps the wrapper assignable to each of them.
 */
type EngineRenderCall = (args: never, theme: Theme, context: never) => Component;

type EditDefinition = ReturnType<typeof createEditToolDefinition>;

/** The edit definition with the renderers `createEditToolDefinition` spreads in. */
type EditDefinitionWithRenderers = EditDefinition &
	Required<Pick<EditDefinition, "renderCall" | "renderResult">>;

/** The text an engine renderer just set on its Text component; pi-tui keeps the field private, it is read only to mask it. */
const textOf = (component: Text): string => (component as unknown as { text: string }).text;

function maskHeader(text: string, cwd: string): string {
	return rewritePlainRuns(text, (run) => maskText(run, cwd));
}

/**
 * The definition with its renderCall masked: the engine's renderer builds the
 * header, then only its path text is rewritten. `firstLineOnly` leaves the
 * lines under the header alone: the write renderer streams the file's own
 * content there, and a file's text keeps its real paths.
 */
function maskedCall<T extends BuiltInDefinition>(
	definition: T,
	cwd: string,
	options: { firstLineOnly?: boolean } = {},
): T {
	const engine = definition.renderCall as EngineRenderCall;
	const renderCall: EngineRenderCall = (args, theme, context) => {
		const component = engine(args, theme, context);
		if (component instanceof Text) {
			const text = textOf(component);
			const newline = options.firstLineOnly ? text.indexOf("\n") : -1;
			const header = newline === -1 ? text : text.slice(0, newline);
			component.setText(maskHeader(header, cwd) + (newline === -1 ? "" : text.slice(newline)));
		}
		return component;
	};
	return { ...definition, renderCall };
}

/**
 * Rewrite the header line of the edit row's Box, the first child the engine's
 * renderer adds. Everything else in that Box (its success/error background,
 * the streamed diff preview) stays the engine's.
 */
function maskEditHeader(component: unknown, cwd: string): void {
	const header = component instanceof Box ? component.children[0] : undefined;
	if (header instanceof Text) header.setText(maskHeader(textOf(header), cwd));
}

export function registerPathmask(pi: ExtensionAPI): void {
	if (!knobBoolean("TORUS_PATHMASK", "pathmask", "enabled", true, parseZeroDisables)) return;
	const cwd = process.cwd();

	pi.registerTool(maskedCall(createReadToolDefinition(cwd), cwd));
	pi.registerTool(maskedCall(createWriteToolDefinition(cwd), cwd, { firstLineOnly: true }));
	// The bash tool registers through the shared bash-spawn module: the
	// masked renderCall rides the first registration, and the toolchain
	// extension's spawn-env contributor joins the same slot later.
	const bash = maskedCall(createBashToolDefinition(cwd), cwd);
	registerBashTool(pi, cwd, { renderCall: bash.renderCall });
	// pi activates powershell only on win32.
	if (process.platform === "win32") {
		pi.registerTool(maskedCall(createPowerShellToolDefinition(cwd), cwd));
	}
	pi.registerTool(maskedCall(createGrepToolDefinition(cwd), cwd));
	pi.registerTool(maskedCall(createFindToolDefinition(cwd), cwd));
	pi.registerTool(maskedCall(createLsToolDefinition(cwd), cwd));

	// edit renders its own shell, so its success/error color is the background
	// of the Box the engine's renderers build and share through context.state:
	// a Text header here would leave the result renderer without that Box.
	const edit = createEditToolDefinition(cwd) as EditDefinitionWithRenderers;
	pi.registerTool({
		...edit,
		renderCall(args, theme, context) {
			const component = edit.renderCall(args, theme, context);
			context.state["pathmaskCallComponent"] = component;
			maskEditHeader(component, cwd);
			return component;
		},
		renderResult(result, options, theme, context) {
			const component = edit.renderResult(result, options, theme, context);
			// The engine's result renderer rebuilds the header from the raw path
			// when the row settles with an error, so the Box is masked again here.
			maskEditHeader(context.state["pathmaskCallComponent"], cwd);
			return component;
		},
	});
}

export default function pathmaskExtension(pi: ExtensionAPI): void {
	if (!gateExtension("pathmask", PLATFORM_SUPPORT)) return;
	registerPathmask(pi);
}
