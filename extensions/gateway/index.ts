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
 * 6. Start the spec's Telegram channel behind the inert check (`telegram.ts`
 *    poller, `delivery.ts` sink): a live channel replaces the scheduler's
 *    log sink with the delivery sink and routes the agent session's bridge
 *    reply frames through delivery, and routes its approval frames through
 *    `session.ts` routeApprovalRequest — the Telegram callback transport
 *    plus the approval store (approvals.json under the data root), denying
 *    fail-closed at every failure path; an inert channel (no bot token) or
 *    an absent channel section keeps everything on the log sink.
 * 7. Read the unified config's `gateway` section (port, bind, drain budget)
 *    with defaults (4748 on 127.0.0.1, drain budget 30000ms; serve owns
 *    4747), once per boot, never per request.
 * 8. Bind the HTTP listener (`http.ts`): GET `/health`.
 *
 * The listener keeps the process alive; the launcher's SIGINT/SIGTERM
 * handlers call `close()` on the returned handle, which runs the bounded
 * drain: the listener closes first (ingress stops before anything else),
 * the scheduler's timers clear and its in-flight delegations get the
 * `gateway.drainBudgetMs` budget to settle (leftovers are abandoned and
 * named at the budget), then the Telegram poller and the agent session
 * close.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { readSection } from "../config/loader.ts";
import { type RawAgentSpec, writeAgentConfig } from "./agent-config.ts";
import { ApprovalStore } from "./approvals.ts";
import { parseAutomationsDir } from "./automations-spec.ts";
import { dispatchInbound, type GatewayCommandExecutor } from "./commands.ts";
import { startTelegramDelivery, type TelegramDeliveryHandle } from "./delivery.ts";
import { type GatewayHttpHandle, listenGateway } from "./http.ts";
import { resolveModels } from "./models.ts";
import { createProgressController } from "./progress.ts";
import { type DeliverySink, type SchedulerHandle, startScheduler } from "./scheduler.ts";
import { seedContent } from "./seed.ts";
import { type GatewaySessionHandle, routeApprovalRequest, spawnGatewaySession } from "./session.ts";
import {
	type AgentSpec,
	type AutomationsSpec,
	loadAgentSpec,
	resolveStreamingConfig,
} from "./spec.ts";
import { startTelegram, type TelegramHandle } from "./telegram.ts";

const DEFAULT_GATEWAY_PORT = 4748;
const DEFAULT_GATEWAY_BIND = "127.0.0.1";
const DEFAULT_DRAIN_BUDGET_MS = 30_000;

interface GatewayConfig {
	port: number;
	bind: string;
	drainBudgetMs: number;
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
		drainBudgetMs:
			typeof raw.drainBudgetMs === "number" &&
			Number.isFinite(raw.drainBudgetMs) &&
			raw.drainBudgetMs >= 0
				? raw.drainBudgetMs
				: DEFAULT_DRAIN_BUDGET_MS,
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
	drainBudgetMs: number,
	sink?: DeliverySink,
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
		sink,
		cwd: data,
		statePath: path.join(data, "scheduler-state.json"),
		defaults: { model: automations.model, tools: automations.defaultTools },
		// The drain budget is the scheduler's close grace: in-flight fires
		// get the budget to settle, leftovers are abandoned.
		closeGraceMs: drainBudgetMs,
	});
	process.stdout.write(
		`torus gateway: scheduler started (${jobs.length} automation job${jobs.length === 1 ? "" : "s"})\n`,
	);
	return scheduler;
}

/** The channel wiring a live or inert Telegram channel contributes to the boot. */
interface ChannelWiring {
	/** The poller handle; `close()` stops long-polling. Present even when inert. */
	telegram: TelegramHandle;
	/** The delivery sink; present only when the channel is live. */
	delivery?: TelegramDeliveryHandle;
	/** The agent session; present only when the channel is live. */
	session?: GatewaySessionHandle;
}

/**
 * Start the spec's Telegram channel behind the inert check: the poller, and
 * — when the channel is live (a bot token is configured) — the delivery
 * sink that replaces the scheduler's log sink plus the agent session whose
 * reply frames route through delivery. An inert channel keeps everything on
 * the log sink: the same behavior as a spec without a channel section.
 */
function startChannel(spec: AgentSpec, data: string, specPath: string): ChannelWiring | undefined {
	const config = spec.channel;
	if (config === undefined) return undefined;
	// The approval store: the single deadline owner for approval cards.
	// Pending records from a previous run are denied at boot (crash
	// recovery), so an undecided card never silently survives a restart;
	// the same recovery denies them before each supervisor respawn and
	// deliberate restart, wired to the session below.
	const approvals = new ApprovalStore(path.join(data, "approvals.json"));
	const recoverApprovals = (): number => {
		const denied = approvals.recoverOnBoot();
		if (denied.length > 0) {
			process.stdout.write(
				`torus gateway: approval recovery denied ${denied.length} pending approval${denied.length === 1 ? "" : "s"}\n`,
			);
		}
		return denied.length;
	};
	recoverApprovals();
	let session: GatewaySessionHandle | undefined;
	let delivery: TelegramDeliveryHandle | undefined;
	const telegram = startTelegram({
		config,
		onInbound: (update) => {
			if (session === undefined || delivery === undefined) {
				process.stderr.write(
					`torus gateway: inbound telegram ${update.source.chatKind} from ${update.source.chatId} dropped (session not started yet)\n`,
				);
				return;
			}
			// The poller's policy layer has already admitted this update; the
			// intercept runs the native commands (which never compose an
			// inject) and falls everything else through to the agent.
			const live = session;
			return dispatchInbound(update, {
				session: live,
				delivery,
				status: () => ({
					uptimeMs: Math.round(process.uptime() * 1000),
					queueDepth: live.queueDepth(),
					pendingApprovals: approvals.pendingCount(),
					sessionAgeMs: Math.max(0, Date.now() - live.startedAt()),
				}),
				token: config.botToken ?? undefined,
			} satisfies GatewayCommandExecutor);
		},
	});
	if (telegram.inert) return { telegram };
	delivery = startTelegramDelivery({ config, topics: telegram.topics });
	// The progress card controller: built from the resolved streaming config
	// and the delivery handle's card surface. Mode "off" constructs it inert
	// (one named line, zero API calls); mode "progress" gates, edits, and
	// deletes one silent card per conversation around the reply path — the
	// reply routing below is untouched, the controller only observes settle.
	// Reply frames: the session's bridge posts `{type:"reply", text, target?}`
	// frames to the gateway socket; the spawner's `onReply` hands each
	// settled reply to delivery, whose source routing lands it in the chat
	// and forum topic the conversation came from — the default target only
	// when the source does not resolve. The same client carries the
	// session's approval frames; every failure path denies fail-closed
	// inside routeApprovalRequest, and a routing throw still answers the
	// session with a deny decision.
	session = spawnGatewaySession({
		data,
		specPath,
		socketPath: path.join(data, "bridge.sock"),
		onReply: (text, target) => delivery.deliverReply(text, target),
		notifier: delivery,
		progress: createProgressController({
			config: resolveStreamingConfig(config),
			handle: delivery,
		}),
		onApproval: (frame, respond) => {
			void routeApprovalRequest(frame, { delivery, store: approvals, respond }).catch((error) => {
				const reason = error instanceof Error ? error.message : String(error);
				process.stderr.write(`torus gateway: approval routing failed: ${reason}\n`);
				respond({
					type: "decision",
					correlationId: frame.toolCallId,
					decision: "deny",
					reason: `approval routing failed: ${reason}`,
				});
			});
		},
		recoverApprovals,
	});
	process.stdout.write("torus gateway: telegram channel live (delivery + reply route active)\n");
	return { telegram, delivery, session };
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

/** The surfaces shutdown closes, in drain order: listener, scheduler, channel. */
export interface GatewayCloseSurfaces {
	/** The HTTP listener; closed first so ingress stops before the drain. */
	listener: { close(): Promise<void> };
	/** The scheduler handle, when the spec declared automations. */
	scheduler?: Pick<SchedulerHandle, "close" | "inFlight">;
	/** The Telegram poller, when the spec declared a channel. */
	telegram?: { close(): Promise<void> };
	/** The agent session, when the channel is live. */
	session?: { stop(): Promise<void> };
}

/**
 * The bounded drain: log the budget, settle the scheduler (timers cleared,
 * in-flight fires awaited up to the budget, which is the close grace the
 * boot wired), then log the outcome. A fire still in flight at the budget
 * is abandoned and named; the exit never hangs on one.
 */
async function drainScheduler(
	scheduler: Pick<SchedulerHandle, "close" | "inFlight"> | undefined,
	drainBudgetMs: number,
): Promise<void> {
	process.stdout.write(`torus gateway: drain started (budget ${drainBudgetMs}ms)\n`);
	try {
		if (scheduler !== undefined) await scheduler.close();
	} finally {
		const abandoned = scheduler?.inFlight() ?? 0;
		process.stdout.write(
			abandoned > 0
				? `torus gateway: abandoned ${abandoned} in-flight delegation${abandoned === 1 ? "" : "s"} at budget ${drainBudgetMs}ms\n`
				: `torus gateway: drained in time (budget ${drainBudgetMs}ms)\n`,
		);
	}
}

/**
 * The SIGTERM path: stop accepting first (the listener closes before
 * anything else), then drain the scheduler within the budget, then tear
 * down the channel surfaces. Every later step runs even when an earlier
 * one throws.
 */
export async function closeGateway(
	surfaces: GatewayCloseSurfaces,
	drainBudgetMs: number,
): Promise<void> {
	try {
		await surfaces.listener.close();
	} finally {
		try {
			await drainScheduler(surfaces.scheduler, drainBudgetMs);
		} finally {
			try {
				await surfaces.telegram?.close();
			} finally {
				await surfaces.session?.stop();
			}
		}
	}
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
	// Delegation children inherit the gateway's env: pointing them here makes
	// the per-agent mcp.json and models.json visible to every automation fire.
	process.env["PI_CODING_AGENT_DIR"] = path.join(data, "agent");
	const agentConfig = writeAgentConfig(
		JSON.parse(readFileSync(specPath, "utf8")) as RawAgentSpec,
		path.join(data, "agent"),
	);
	if (spec.model.compatible.length > 0) {
		resolveModels(spec, { env: process.env, agentDir: path.join(data, "agent") });
	}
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
	const channel = startChannel(spec, data, specPath);
	const scheduler =
		spec.automations === undefined
			? undefined
			: startAutomationScheduler(spec.automations, data, config.drainBudgetMs, channel?.delivery);
	const handle = await listenGateway({
		port: options.port ?? config.port,
		bind: options.bind ?? config.bind,
	});
	process.stdout.write(`torus gateway listening on http://${handle.bind}:${handle.port}\n`);
	return {
		port: handle.port,
		bind: handle.bind,
		close: () =>
			closeGateway(
				{ listener: handle, scheduler, telegram: channel?.telegram, session: channel?.session },
				config.drainBudgetMs,
			),
	};
}
