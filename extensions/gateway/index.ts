/**
 * The deployment gateway: one deployed agent's boot surface. `torus gateway`
 * intercepts in the launcher and the process IS the gateway, never an engine
 * session. Boot is fail-loud and ordered; any step throwing aborts the boot,
 * which the launcher maps to a message on stderr and exit 1:
 *
 * 1. Load the agent spec through the fail-closed loader (`spec.ts`); a
 *    `SpecError` message names the offending node's JSON path.
 * 2. Seed content into the data root (`seed.ts`); a `SeedError` names the
 *    offending path. Missing seed sources are a boot error, never a skip.
 * 3. Prepare the per-agent agent dir at `{data}/agent/` (mkdir -p,
 *    idempotent).
 * 4. Write the agent dir's config files (`agent-config.ts`): the engine's
 *    `mcp.json` from the spec's `mcp` section (if_env-unsatisfied servers
 *    dropped, env references kept as `${NAME}` placeholders, never resolved
 *    values) and `gateway-agent.json` for the session-side consumers. A spec
 *    without an `mcp` section writes no `mcp.json`.
 * 5. Parse the spec's automations directory and start the scheduler
 *    (`scheduler.ts`); a missing directory or an unparsable job file aborts
 *    the boot. A spec without an automations section skips this step.
 * 6. Read the unified config's `gateway` section (port, bind) with defaults
 *    (4748 on 127.0.0.1; serve owns 4747), once per boot, never per request.
 * 7. Bind the HTTP listener (`http.ts`): GET `/health`.
 *
 * The listener keeps the process alive; the launcher's SIGINT/SIGTERM
 * handlers call `close()` on the returned handle, which settles the
 * scheduler before closing the listener.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { readSection } from "../config/loader.ts";
import { type RawAgentSpec, writeAgentConfig } from "./agent-config.ts";
import { parseAutomationsDir } from "./automations-spec.ts";
import { type GatewayHttpHandle, listenGateway } from "./http.ts";
import { type SchedulerHandle, startScheduler } from "./scheduler.ts";
import { seedContent } from "./seed.ts";
import { type AutomationsSpec, loadAgentSpec } from "./spec.ts";

const DEFAULT_GATEWAY_PORT = 4748;
const DEFAULT_GATEWAY_BIND = "127.0.0.1";

interface GatewayConfig {
	port: number;
	bind: string;
}

/**
 * House read of the config's "gateway" section, fields falling to their
 * defaults when absent or wrongly typed; a malformed config.json or a
 * non-object gateway section degrades to the defaults with one warning on
 * stderr — loadGatewayConfig runs exactly once, at boot, never per request.
 */
function loadGatewayConfig(): GatewayConfig {
	const section = readSection<Partial<GatewayConfig>>("gateway");
	if (section.warning !== undefined) {
		process.stderr.write(`torus gateway: ${section.warning}\n`);
	}
	const raw = section.value ?? {};
	return {
		port:
			typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 0
				? raw.port
				: DEFAULT_GATEWAY_PORT,
		bind: typeof raw.bind === "string" && raw.bind.length > 0 ? raw.bind : DEFAULT_GATEWAY_BIND,
	};
}

/**
 * Parse the automations directory and start the scheduler over it, with the
 * data dir as the fire cwd, the scheduler state under the data dir, and the
 * spec-level automations values as the per-job defaults. A spec without an
 * automations dir runs no scheduler; a dir that does not exist aborts the
 * boot (a declared but absent surface is a boot error, never a skip).
 */
function startAutomationScheduler(
	automations: AutomationsSpec,
	data: string,
): SchedulerHandle | undefined {
	const dir = automations.dir;
	if (dir === undefined) return undefined;
	if (!existsSync(dir)) {
		throw new Error(`torus gateway: automations dir "${dir}" does not exist`);
	}
	const { jobs } = parseAutomationsDir(dir, {
		journalPath: path.join(data, "workspace", "journal"),
		docsPath: path.join(data, "workspace", "docs"),
	});
	const scheduler = startScheduler({
		jobs,
		cwd: data,
		statePath: path.join(data, "scheduler-state.json"),
		defaults: { model: automations.model, tools: automations.defaultTools },
	});
	process.stdout.write(
		`torus gateway: scheduler started (${jobs.length} automation job${jobs.length === 1 ? "" : "s"})\n`,
	);
	return scheduler;
}

export interface StartGatewayOptions {
	/** Path of the agent spec JSON file. */
	specPath: string;
	/** The agent data root (`{data}`): seed destination and agent-dir parent. */
	data: string;
	/** Listener port override (0 binds an ephemeral port); default from config. */
	port?: number;
	/** Listener bind address override; default from config. */
	bind?: string;
}

/**
 * Boot one gateway and bind its HTTP surface. Resolves with the listener
 * handle once listening; the bound port is on the handle, so callers can
 * point at an ephemeral bind.
 */
export async function startGateway(options: StartGatewayOptions): Promise<GatewayHttpHandle> {
	const { specPath, data } = options;
	const { spec, warnings } = loadAgentSpec(specPath, { data, env: process.env });
	for (const warning of warnings) {
		process.stderr.write(`torus gateway: ${warning}\n`);
	}
	const report = seedContent({ data, spec, specDir: path.dirname(path.resolve(specPath)) });
	mkdirSync(path.join(data, "agent"), { recursive: true });
	const agentConfig = writeAgentConfig(
		JSON.parse(readFileSync(specPath, "utf8")) as RawAgentSpec,
		path.join(data, "agent"),
	);
	const config = loadGatewayConfig();
	for (const conflict of report.conflicts) {
		process.stderr.write(`torus gateway: ${conflict.path}: ${conflict.detail}\n`);
	}
	const mcpCount =
		agentConfig.mcp === undefined ? null : Object.keys(agentConfig.mcp.mcpServers).length;
	const bootSummary = [
		report.seeded.length > 0 ? `seeded ${report.seeded.length}` : null,
		report.replaced.length > 0 ? `replaced ${report.replaced.length}` : null,
		mcpCount !== null ? `mcp ${mcpCount} server${mcpCount === 1 ? "" : "s"}` : null,
	].filter((part) => part !== null);
	process.stdout.write(
		`torus gateway: agent ${spec.agent.name} booted (${bootSummary.length > 0 ? bootSummary.join(", ") : "no seed content"})\n`,
	);
	const scheduler =
		spec.automations === undefined ? undefined : startAutomationScheduler(spec.automations, data);
	const handle = await listenGateway({
		port: options.port ?? config.port,
		bind: options.bind ?? config.bind,
	});
	process.stdout.write(`torus gateway listening on http://${handle.bind}:${handle.port}\n`);
	return {
		port: handle.port,
		bind: handle.bind,
		close: async () => {
			try {
				await scheduler?.close();
			} finally {
				await handle.close();
			}
		},
	};
}
