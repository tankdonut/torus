/**
 * torus — shared bash tool registration and spawn-environment hook.
 *
 * Both the `pathmask` and `toolchain` entries register the session's single
 * `bash` tool through this module. Its state lives on the `torus.bash-spawn.v1`
 * slot (see shared-state.ts: each manifest entry loads with its own module
 * root, so module-level state would fork per entry). The slot holds the
 * environment contributors and a first-registration flag: the first
 * `registerBashTool` call wins and later calls are no-ops, while the
 * registered `spawnHook` reads the slot's contributors live at every spawn, so
 * a contributor that joins after registration is still honored.
 */

import type { BashSpawnContext, BashSpawnHook } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BASH_SPAWN_KEY, sharedState } from "./shared-state.ts";

/**
 * One spawn-environment contributor: return the spawn env with its change
 * applied, built as a new object — never mutating the env it was given.
 */
export type BashSpawnContributor = (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;

interface BashSpawnSlot {
	contributors: BashSpawnContributor[];
	registered: boolean;
}

function slot(): BashSpawnSlot {
	return sharedState<BashSpawnSlot>(BASH_SPAWN_KEY, () => ({
		contributors: [],
		registered: false,
	}));
}

/** Add a spawn-environment contributor to the shared slot. */
export function setBashSpawnContributor(contributor: BashSpawnContributor): void {
	const state = slot();
	if (!state.contributors.includes(contributor)) state.contributors.push(contributor);
}

/** The definition with the renderers `createBashToolDefinition` spreads in. */
type BashToolDefinition = ReturnType<typeof createBashToolDefinition>;

/** The renderer overrides a first registration may carry (pathmask's masked renderCall). */
export type BashToolOverrides = Partial<Pick<BashToolDefinition, "renderCall" | "renderResult">>;

/**
 * Register the session's `bash` tool ONCE through the shared slot: the first
 * call wins, any later call is a no-op (the flag exists for the pathmask-off
 * case, where the toolchain entry's call is the first). The registered hook
 * applies every contributor on the slot to the spawn context's env LIVE at
 * each spawn, building a new context and env and never mutating the ones it
 * was given. Overrides ride the first registration only.
 */
export function registerBashTool(
	pi: ExtensionAPI,
	cwd: string,
	overrides?: BashToolOverrides,
): void {
	const state = slot();
	if (state.registered) return;
	state.registered = true;
	const spawnHook: BashSpawnHook = (context: BashSpawnContext) => {
		let env: NodeJS.ProcessEnv = context.env;
		for (const contributor of slot().contributors) env = contributor(env);
		return { command: context.command, cwd: context.cwd, env };
	};
	const definition = createBashToolDefinition(cwd, { spawnHook });
	// The engine closes over its own copy of the hook; the property carries the
	// same function so tests and tools can observe the seam directly.
	const registered = { ...definition, spawnHook, ...overrides } as typeof definition & {
		spawnHook: BashSpawnHook;
	};
	pi.registerTool(registered);
}
