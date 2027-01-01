/**
 * torus — workspace memory search (manifest entry).
 *
 * Registers the `memory_search` tool over the deployed agent's workspace
 * docs and journal trees. The roots come from the per-agent settings file
 * the gateway boot writes (`gateway-agent.json` in the agent dir, section
 * `memory.roots.docs` / `memory.roots.journal`), so the tool only exists
 * where a deployment actually carries searchable workspace material.
 *
 * Two failure paths stay distinct:
 *
 * - Disabled (inert): the settings file is missing, the `memory` or
 *   `memory.roots` section is absent, or both root slots are unset. The
 *   flag shape is "absent roots = no tool": nothing registers and nothing
 *   prints.
 * - Fail-closed: the file exists but is malformed JSON, a root slot is
 *   mistyped or relative, or a root escapes the agent data dir. The read
 *   throws, one stderr warning prints, and nothing registers.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isInside } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { searchWorkspace } from "./search.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
};

/** Per-agent settings file the gateway boot writes into the agent dir. */
const CONFIG_FILE = "gateway-agent.json";

type WorkspaceMemoryToolDetails = { hits?: number };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read the search roots from the per-agent settings file. Returns null on
 * the disabled path (missing file, absent sections, unset slots); throws
 * on the fail-closed path (present file that is malformed, mistyped, or
 * names a root outside the agent's data dir). Error strings name the
 * config slot, never the configured value.
 */
export function readSearchRoots(agentDir: string, dataDir: string): string[] | null {
	const file = path.join(agentDir, CONFIG_FILE);
	if (!existsSync(file)) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`${CONFIG_FILE} is not valid JSON: ${String(error)}`);
	}
	if (!isRecord(parsed)) throw new Error(`${CONFIG_FILE} must contain a JSON object`);
	const memory = parsed["memory"];
	if (!isRecord(memory)) return null; // no memory section: disabled
	const roots = memory["roots"];
	if (!isRecord(roots)) return null; // the disabled flag: absent roots = no tool
	const found: string[] = [];
	for (const slot of ["docs", "journal"] as const) {
		const value = roots[slot];
		if (value === undefined || value === null || value === "") continue; // slot unset
		if (typeof value !== "string") {
			throw new Error(`${CONFIG_FILE}: memory.roots.${slot} must be a string`);
		}
		if (!path.isAbsolute(value)) {
			throw new Error(`${CONFIG_FILE}: memory.roots.${slot} must be an absolute path`);
		}
		// isInside resolves the target's parent chain, so probe with a virtual
		// file inside the root: the root itself then resolves through its own
		// realpath and a symlinked root escaping the data dir is caught.
		if (!isInside(dataDir, path.join(value, "workspace-memory-probe"))) {
			throw new Error(`${CONFIG_FILE}: memory.roots.${slot} escapes the agent data dir`);
		}
		found.push(value);
	}
	if (found.length === 0) return null; // every slot unset: disabled
	return found;
}

function buildSearchTool(roots: string[]) {
	return defineTool({
		name: "memory_search",
		label: "Memory Search",
		description:
			"Keyword search over the deployed agent's workspace docs and journal trees. " +
			"Returns ranked hits, newest-favoring on ties, each carrying the file path, " +
			"a short preview, and a score. Use it to ground answers in the agent's own material.",
		parameters: Type.Object({
			query: Type.String({ description: "Keywords to search for" }),
			limit: Type.Optional(Type.Number({ description: "Maximum hits to return (default 8)" })),
		}),
		outputSchema: Type.Object({
			hits: Type.Optional(
				Type.Array(
					Type.Object({
						path: Type.Optional(Type.String()),
						preview: Type.Optional(Type.String()),
						score: Type.Optional(Type.Number()),
					}),
				),
			),
		}),
		async execute(_toolCallId, params) {
			const hits = searchWorkspace({ roots, query: params.query, limit: params.limit });
			if (hits.length === 0) {
				return {
					content: [{ type: "text", text: `no workspace docs match "${params.query}"` }],
					details: { hits: 0 } as WorkspaceMemoryToolDetails,
					structuredContent: { hits: [] },
				};
			}
			const text = hits.map((hit) => `- ${hit.path}\n  ${hit.preview}`).join("\n");
			return {
				content: [{ type: "text", text }],
				details: { hits: hits.length } as WorkspaceMemoryToolDetails,
				structuredContent: { hits },
			};
		},
	});
}

export default function workspaceMemoryExtension(pi: ExtensionAPI): void {
	if (!gateExtension("workspace-memory", PLATFORM_SUPPORT)) return;
	const agentDir = process.env["PI_CODING_AGENT_DIR"] ?? path.join(homedir(), ".pi", "agent");
	let roots: string[];
	try {
		const found = readSearchRoots(agentDir, path.dirname(agentDir));
		if (!found) return; // disabled: absent config or roots, silently inert
		roots = found;
	} catch (error) {
		// fail-closed: present-but-invalid config registers nothing, one warning
		process.stderr.write(`[torus: workspace-memory] memory_search disabled: ${String(error)}\n`);
		return;
	}
	pi.registerTool(buildSearchTool(roots));
}
