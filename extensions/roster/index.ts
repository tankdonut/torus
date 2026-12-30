import {
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { clickable } from "../clickable.ts";
import { knobBoolean, knobNumber, parseZeroDisables } from "../config/knobs.ts";
import {
	concurrencyWarning,
	type DelegationOutcome,
	fireDelegationsBackground,
	formatFallbackNote,
	reconcileOrphanedDelegations,
	runDelegation,
	withWarning,
} from "../delegation.ts";
import { formatCost, pruneScratch, scratchDir, sleep } from "../fsutil.ts";
import {
	AGENTS,
	DELEGATABLE,
	dispatchToolWarning,
	plannedRunModel,
	rosterText,
} from "../personas.ts";

export type {
	BackgroundRunDescriptor,
	DelegationOutcome,
	DelegationSnapshot,
	FallbackEvent,
} from "../delegation.ts";
// The delegation engine and the persona/agent-definition helpers are root
// modules now; roster re-exports the names its own API and tests address.
export {
	_drivenDelegationsForTesting,
	announceText,
	concurrencyWarning,
	consumeEventLine,
	fireDelegationsBackground,
	formatFallbackNote,
	reconcileOrphanedDelegations,
	resolveSkillPaths,
	runDelegation,
	withWarning,
} from "../delegation.ts";
export { dispatchToolWarning, plannedRunModel, rosterText } from "../personas.ts";

import { gateExtension, type PlatformSupport } from "../platform.ts";
import { flattenPreview, formatDuration, shortModel, statusGlyphText } from "../theme-kit.ts";
import { cmdUsage } from "../torus-status.ts";

// The chain-model helpers live in providers (the chain-routing module) so every
// chain consumer resolves through one availability + cooldown-filtered helper;
// roster re-exports the names its own API and tests address.
export {
	availableModels,
	isModelMemoFailed,
	markModelFailed,
	resetFailureMemoForTesting,
	resolveModels,
	resolveRequestedModel,
} from "../models/index.ts";

import {
	type DelegationRecord,
	delegationStopRequest,
	listDelegations,
	RECORD_TEXT_CAP,
	readFullRecordText,
	recoverSession,
	registryShutdown,
	setCurrentSession,
	setCustomSender,
	setSessionPersona,
	steerDelegation,
	stopDelegation,
} from "../registry.ts";
import { drainWakeSpool, wakeGateAgentSettled, wakeGateAgentStart } from "../wake-gate.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
	deps: [{ name: "tmux", required: false, note: "optional delegation panes and fleet views" }],
};

const _STDERR_CAP = 64 * 1024;

const QUIESCE_TIMEOUT_MS = 600_000;
const QUIESCE_POLL_MS = 500;

const rosterTool = defineTool({
	name: "torus_roster",
	label: "Torus Roster",
	description:
		"List torus agents, their model fallback chains, which providers currently have credentials, and per-model concurrency caps (max parallel runs)",
	parameters: Type.Object({}),
	async execute() {
		return {
			content: [{ type: "text", text: rosterText() }],
			details: { agents: DELEGATABLE.length },
		};
	},
});

const delegateTool = defineTool({
	name: "torus_delegate",
	label: "Torus Delegate",
	description:
		"Delegate a single self-contained task to a torus agent (spawned engine subagent, JSON mode). Task text must carry all context the agent needs.",
	parameters: Type.Object({
		agent: Type.String({ description: `Agent name: ${DELEGATABLE.map((a) => a.name).join(", ")}` }),
		task: Type.String({ description: "Full task text, including any required context" }),
		handle: Type.Optional(
			Type.String({
				description:
					"Short @handle nickname for this run, shown in fleet views, tmux pane title, and statusline (e.g. scout)",
			}),
		),
		skills: Type.Optional(
			Type.Array(
				Type.String({
					description:
						"Skill name from pi's discovered skills (.pi/skills, ~/.pi/agent/skills, torus package pi.skills) or .agents/skills, or a file/directory path under one of those skill roots",
				}),
				{
					maxItems: 8,
				},
			),
		),
		cwd: Type.Optional(
			Type.String({ description: "Working directory for the subagent (default: current)" }),
		),
		model: Type.Optional(
			Type.String({
				description:
					"Model for this run: 'primary' or 'fast' (chain shorthands) or an exact id like zai/glm-5.4 — starts the chain walk there, falls back down the agent's chain on no-work failures",
			}),
		),
		background: Type.Optional(
			Type.Boolean({
				description:
					"Return immediately instead of blocking: the result arrives later as a torus.delegation-result wake marker (batched with other pending wakes when busy); read the full output with torus_results. Use it when nothing further in this turn depends on the result — fire the run and keep working; block when the next step does.",
			}),
		),
	}),
	// Machine-readable shape of successful results (codemode scripts receive
	// this instead of the text content). Every field optional; failures and
	// pre-flight rejections set no structuredContent.
	outputSchema: Type.Object({
		ok: Type.Optional(Type.Boolean()),
		text: Type.Optional(Type.String()),
		delegationId: Type.Optional(Type.String()),
		model: Type.Optional(Type.String()),
		turns: Type.Optional(Type.Number()),
		background: Type.Optional(Type.Boolean()),
		usage: Type.Optional(
			Type.Object({
				input: Type.Optional(Type.Number()),
				output: Type.Optional(Type.Number()),
				cacheRead: Type.Optional(Type.Number()),
				cacheWrite: Type.Optional(Type.Number()),
				cost: Type.Optional(Type.Number()),
			}),
		),
	}),
	renderCall(args, theme) {
		const handle = args.handle?.trim().replace(/^@+/, "");
		const skillsBadge = args.skills?.length
			? theme.fg("dim", ` [+${args.skills.length} skill${args.skills.length > 1 ? "s" : ""}]`)
			: "";
		return clickable(
			[
				new Text(
					theme.fg("toolTitle", theme.bold("delegate ")) +
						(handle ? theme.fg("accent", `@${handle} `) : "") +
						theme.fg("accent", args.agent) +
						skillsBadge +
						theme.fg("dim", ` "${flattenPreview(args.task, 60)}"`),
					0,
					0,
				),
			],
			// No delegation id exists at call time — click opens the fleet list.
			undefined,
		);
	},
	renderResult(result, { expanded, isPartial }, theme, context) {
		const details = (result.details ?? {}) as Record<string, unknown>;
		const agent = typeof details["agent"] === "string" ? details["agent"] : "?";
		const model = typeof details["model"] === "string" ? shortModel(details["model"]) : "?";
		const usage = (details["usage"] ?? {}) as Record<string, unknown>;
		const delegationId =
			typeof details["delegationId"] === "string" ? details["delegationId"] : undefined;
		const turns =
			typeof details["turns"] === "number"
				? details["turns"]
				: typeof usage["turns"] === "number"
					? usage["turns"]
					: undefined;

		if (isPartial) {
			const streaming = result.content.some(
				(block) => block.type === "text" && block.text.trim().length > 0,
			);
			const state = streaming
				? `working${turns === undefined ? "" : ` · turn ${turns}`}`
				: "starting";
			return clickable(
				[new Text(theme.fg("warning", `delegate ${agent} (${model}): ${state}`), 0, 0)],
				delegationId,
			);
		}

		const exitCode = typeof details["exitCode"] === "number" ? details["exitCode"] : 0;
		const inTok = typeof usage["input"] === "number" ? usage["input"] : 0;
		const outTok = typeof usage["output"] === "number" ? usage["output"] : 0;
		const cost = formatCost(
			typeof usage["cost"] === "number" ? usage["cost"] : undefined,
			inTok + outTok > 0,
		);
		const status =
			context?.isError === true || exitCode !== 0
				? theme.fg("error", exitCode !== 0 ? `exit ${exitCode}` : "failed")
				: theme.fg("success", "done");
		const headline =
			theme.fg("toolTitle", theme.bold("delegate ")) +
			theme.fg("accent", agent) +
			theme.fg(
				"dim",
				` (${model}) · ${status} · ${turns ?? "?"} turns · ${inTok}/${outTok} tok${cost ? ` · ${cost}` : ""}`,
			);

		if (!expanded) return clickable([new Text(headline, 0, 0)], delegationId);
		const body = result.content
			.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
			.map((block) => block.text)
			.join("\n")
			.slice(0, 2000);
		return clickable([new Text(`${headline}\n${theme.fg("dim", body)}`, 0, 0)], delegationId);
	},
	async execute(_toolCallId, params, _signal, onUpdate, ctx) {
		const handle = params.handle?.trim().replace(/^@+/, "") ?? null;
		const label = handle ? `@${handle}` : params.agent;
		// Live start signal: a transcript marker cannot render until this tool
		// call returns (engine defers mid-turn custom messages), so onUpdate
		// leads. Live fleet state rides the strip and browser, not per-run
		// statusline chips.
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: `${statusGlyphText("started")} ${label} · running` }],
				details: {},
			});
		}
		const capWarning = concurrencyWarning([plannedRunModel(params.agent, params.model)]);
		const capAndToolWarning =
			[capWarning, dispatchToolWarning(params.agent, params.task)]
				.filter((w): w is string => typeof w === "string")
				.join("\n\n") || undefined;
		let backgroundNote = "";
		if (params.background === true) {
			if (
				!knobBoolean(
					"TORUS_DELEGATE_BACKGROUND",
					"roster",
					"delegateBackground",
					true,
					parseZeroDisables,
				)
			) {
				backgroundNote =
					"(background requested but disabled via TORUS_DELEGATE_BACKGROUND=0 — ran blocking)\n\n";
			} else {
				fireDelegationsBackground([
					{
						agent: params.agent,
						handle,
						start: () =>
							runDelegation(
								params.agent,
								params.task,
								params.cwd,
								undefined,
								ctx.sessionManager.getSessionId(),
								handle,
								params.skills ?? null,
								false,
								false,
								{ model: params.model ?? null },
							),
					},
				]);
				// One settle so startDelegation's registry record exists for the id
				// echo; the run itself is fire-and-forget.
				await sleep(100);
				const record = handle ? listDelegations().find((r) => r.handle === handle) : undefined;
				return {
					content: [
						{
							type: "text",
							text: withWarning(
								`background delegation started — ${label} (${params.agent})${record ? ` · id ${record.id}` : ""}. You'll be woken when the run finishes or fails: the result arrives as a torus.delegation-result wake marker (batched with other pending wakes when busy). Don't poll or wait for it — end the turn or keep working, then read the full output with torus_results.`,
								capAndToolWarning,
							),
						},
					],
					details: {
						background: true,
						agent: params.agent,
						handle,
						...(record ? { delegationId: record.id } : {}),
					},
					structuredContent: {
						background: true,
						ok: true,
						...(record ? { delegationId: record.id } : {}),
					},
				};
			}
		}
		// Live fallback notes: a chain-walk rejection burns seconds with no
		// snapshot arriving, so the notes lead each update — otherwise the tool
		// block reads frozen. They also trail the final text via the outcome.
		const fallbackNotes: string[] = [];
		let outcome: DelegationOutcome;
		outcome = await runDelegation(
			params.agent,
			params.task,
			params.cwd,
			(snapshot) => {
				if (!onUpdate) return;
				const preview =
					snapshot.text.length > 1500 ? `${snapshot.text.slice(0, 1500)}...` : snapshot.text;
				const body =
					preview ||
					`(working · turns ${snapshot.turns} · ${snapshot.usage.input}→${snapshot.usage.output} tok)`;
				const text = fallbackNotes.length > 0 ? `${fallbackNotes.join("\n")}\n${body}` : body;
				onUpdate({
					content: [{ type: "text", text }],
					details: {
						agent: params.agent,
						delegationId: snapshot.delegationId,
						turns: snapshot.turns,
						usage: snapshot.usage,
					},
				});
			},
			ctx.sessionManager.getSessionId(),
			handle,
			params.skills ?? null,
			// No start marker: it defers until this call returns and would land
			// as a duplicate of the call line above. The tool block is the surface.
			false,
			undefined,
			{
				model: params.model ?? null,
				onFallback: (event) => fallbackNotes.push(formatFallbackNote(event)),
			},
		);
		if (!outcome.ok) {
			// Exit-code failures render red through details.exitCode; engine-signaled
			// model errors and dead tails fail with exit 0, so isError is what flips
			// their tool block red while the text keeps the partial work.
			const failedCleanExit = outcome.details.exitCode === 0;
			return {
				content: [
					{ type: "text", text: withWarning(backgroundNote + outcome.text, capAndToolWarning) },
				],
				details: outcome.details,
				...(failedCleanExit ? { isError: true } : {}),
			};
		}
		const usage = (outcome.details.usage ?? {}) as Record<string, unknown>;
		const num = (v: unknown): number => (typeof v === "number" ? v : 0);
		return {
			content: [
				{ type: "text", text: withWarning(backgroundNote + outcome.text, capAndToolWarning) },
			],
			details: outcome.details,
			structuredContent: {
				ok: true,
				text: outcome.text,
				...(outcome.delegationId ? { delegationId: outcome.delegationId } : {}),
				...(typeof outcome.details.model === "string" ? { model: outcome.details.model } : {}),
				...(typeof outcome.details.turns === "number" ? { turns: outcome.details.turns } : {}),
				usage: {
					input: num(usage["input"]),
					output: num(usage["output"]),
					cacheRead: num(usage["cacheRead"]),
					cacheWrite: num(usage["cacheWrite"]),
					cost: num(usage["cost"]),
				},
			},
		};
	},
});

const RESULTS_LIST_CAP = 15;

/** Status filter values for the torus_results list: exactly the record statuses the list prints. */
const RESULTS_STATUS_FILTER = ["running", "done", "failed"] as const;

/** Resolve an id to its record: exact match, else a unique prefix (the list renders 8-char id previews). */
function findRecordById(records: DelegationRecord[], id: string): DelegationRecord | undefined {
	const exact = records.find((r) => r.id === id);
	if (exact) return exact;
	const prefixed = records.filter((r) => r.id.startsWith(id));
	return prefixed.length === 1 ? prefixed[0] : undefined;
}

const resultsTool = defineTool({
	name: "torus_results",
	label: "Torus Results",
	description:
		"Read back delegation results (read-only): with id, one run's stored output — status, duration, turns, cost, log path, and the full text tail; without id, the most recent delegations, optionally narrowed to one status (running, done, or failed)",
	parameters: Type.Object({
		id: Type.Optional(
			Type.String({
				description:
					"Delegation id from a torus_delegate/torus_fanout/torus_chain echo or wake marker (exact id or a unique prefix); omit to list recent runs",
			}),
		),
		status: Type.Optional(
			Type.Union(
				RESULTS_STATUS_FILTER.map((s) => Type.Literal(s)),
				{
					description:
						"List only records with this status (running | done | failed); applies only when listing, not with id",
				},
			),
		),
	}),
	// Machine-readable shape of the single-record path; list and unknown-id
	// results set no structuredContent (same contract as torus_delegate).
	outputSchema: Type.Object({
		id: Type.Optional(Type.String()),
		status: Type.Optional(Type.String()),
		agent: Type.Optional(Type.String()),
		handle: Type.Optional(Type.String()),
		text: Type.Optional(Type.String()),
		turns: Type.Optional(Type.Number()),
		cost: Type.Optional(Type.Number()),
		logFile: Type.Optional(Type.String()),
		durationMs: Type.Optional(Type.Number()),
		outcomeVerdict: Type.Optional(Type.String()),
	}),
	async execute(_toolCallId, params) {
		if (params.id !== undefined && params.status !== undefined) {
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: "status filters the list; it cannot combine with an id — pass one or the other",
					},
				],
				details: {},
			};
		}
		const records = listDelegations();
		if (params.id === undefined) {
			const filtered =
				params.status === undefined ? records : records.filter((r) => r.status === params.status);
			if (filtered.length === 0) {
				const text =
					params.status === undefined
						? "no delegation records yet"
						: `no ${params.status} delegation records${records.length > 0 ? ` (${records.length} total)` : " yet"}`;
				return { content: [{ type: "text", text }], details: {} };
			}
			const lines = filtered.slice(0, RESULTS_LIST_CAP).map((record) => {
				const who = record.handle ? `@${record.handle}` : record.agent;
				const age = formatDuration((record.finishedAt ?? Date.now()) - record.startedAt);
				return `${who} · ${record.agent} · ${record.status} · ${age} · ${record.id.slice(0, 8)}…`;
			});
			const listDetails: Record<string, unknown> = {
				listed: lines.length,
				...(params.status === undefined ? {} : { filter: params.status }),
			};
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: listDetails,
			};
		}
		const record = findRecordById(records, params.id);
		if (!record) {
			return {
				isError: true,
				content: [{ type: "text", text: `no delegation record with id ${params.id}` }],
				details: {},
			};
		}
		// The registry keeps only a bounded head of the final text; the complete
		// text is read back from the delegation log. The in-memory copy wins when
		// it is known complete (live runs, short finals); when only the capped
		// slice survives, its loss is called out instead of ending mid-report.
		const text =
			record.status === "running" || record.textTruncated === false
				? record.text
				: (readFullRecordText(record) ??
					(record.textTruncated
						? `${record.text}\n\n[torus roster] stored text truncated at ${RECORD_TEXT_CAP} chars; the rest lives only in the log above`
						: record.text));
		const durationMs = (record.finishedAt ?? Date.now()) - record.startedAt;
		const cost = formatCost(record.cost, record.tokensIn + record.tokensOut > 0);
		const header = [
			`status: ${record.status}`,
			`agent: ${record.agent}`,
			`handle: ${record.handle ? `@${record.handle}` : "(none)"}`,
			`duration: ${formatDuration(durationMs)}`,
			`turns: ${record.turns}`,
			`cost: ${cost || "(none)"}`,
			`log: ${record.logFile}`,
		].join("\n");
		const recordDetails: Record<string, unknown> = { delegationId: record.id };
		return {
			content: [{ type: "text", text: `${header}\n\ntext:\n${text || "(no text stored)"}` }],
			details: recordDetails,
			structuredContent: {
				id: record.id,
				status: record.status,
				agent: record.agent,
				handle: record.handle ?? "",
				text,
				turns: record.turns,
				cost: record.cost,
				logFile: record.logFile,
				durationMs,
				...(record.outcomeVerdict !== undefined ? { outcomeVerdict: record.outcomeVerdict } : {}),
			},
		};
	},
});

type LiveTarget = { record: DelegationRecord } | { error: string };

type LiveAction = "steer" | "stop";

/** Member records are excluded: a second prompt stream or kill would race the supervisor's cycle, so mail is their only route. */
function findLiveTarget(
	records: DelegationRecord[],
	handle: string | undefined,
	id: string | undefined,
	action: LiveAction,
): LiveTarget {
	const wanted = handle?.trim().replace(/^@+/, "") || undefined;
	if (wanted !== undefined && id !== undefined) {
		return { error: "handle and id each name the run; pass one or the other" };
	}
	if (wanted !== undefined) {
		const matches = records.filter(
			(r) =>
				r.status === "running" &&
				!r.id.includes("/") &&
				r.handle?.toLowerCase() === wanted.toLowerCase(),
		);
		const match = matches[0];
		if (!match) {
			return {
				error: `no running delegation with handle @${wanted} (torus_results with status running lists the live runs)`,
			};
		}
		if (matches.length > 1) {
			const list = matches.map((r) => r.id.slice(0, 8)).join(", ");
			return {
				error: `@${wanted} names ${matches.length} running delegations (${list}); ${action} one by id`,
			};
		}
		return { record: match };
	}
	if (id === undefined) {
		return { error: `name the run to ${action}: pass its handle or its delegation id` };
	}
	const record = findRecordById(records, id);
	if (!record) return { error: `no delegation record with id ${id}` };
	const label = record.handle ? `@${record.handle}` : record.id;
	if (record.id.includes("/")) {
		return {
			error:
				action === "stop"
					? `${label} is a team member; stop a member from the fleet view (x) or the whole team with team_delete`
					: `${label} is a team member; members take mail through team_msg, not a steer`,
		};
	}
	if (record.status !== "running") {
		const verb = action === "stop" ? "be stopped" : "take a steer";
		return {
			error: `${label} is not running (status: ${record.status}); only a running delegation can ${verb}`,
		};
	}
	return { record };
}

/** Call-time target: the handle when given, else the id. */
function callTarget(args: { handle?: string; id?: string }, theme: Theme): string {
	const handle = typeof args.handle === "string" ? args.handle.trim().replace(/^@+/, "") : "";
	return theme.fg("accent", handle ? `@${handle}` : String(args.id ?? "?"));
}

/** Result-time target: the handle when the run had one, else its 8-character id preview. */
function resultTarget(result: { details?: unknown }): {
	delegationId: string | undefined;
	label: string;
} {
	const details = (result.details ?? {}) as Record<string, unknown>;
	const delegationId =
		typeof details["delegationId"] === "string" ? details["delegationId"] : undefined;
	const label =
		typeof details["handle"] === "string"
			? `@${details["handle"]}`
			: delegationId
				? `${delegationId.slice(0, 8)}…`
				: "?";
	return { delegationId, label };
}

const steerTool = defineTool({
	name: "torus_steer",
	label: "Torus Steer",
	description:
		"Steer a running delegation mid-run by its handle or delegation id: the message queues into the child and is delivered after its current turn finishes its tool calls, before its next model call (the same path the operator's @handle input and the fleet browser's s key use); the run keeps going and settles as usual",
	parameters: Type.Object({
		handle: Type.Optional(
			Type.String({
				description:
					"Handle of the running delegation, with or without the leading @ (the handle given to torus_delegate/torus_fanout/torus_chain); pass exactly one of handle or id",
			}),
		),
		id: Type.Optional(
			Type.String({
				description:
					"Delegation id from a dispatch echo, a torus_results list, or a wake marker (exact id or a unique prefix); pass exactly one of handle or id",
			}),
		),
		message: Type.String({
			description:
				"The steer text: the course correction the child applies from its next model call",
		}),
	}),
	outputSchema: Type.Object({
		id: Type.Optional(Type.String()),
		handle: Type.Optional(Type.String()),
		delivered: Type.Optional(Type.Boolean()),
	}),
	renderCall(args, theme) {
		return clickable(
			[
				new Text(
					theme.fg("toolTitle", theme.bold("steer ")) +
						callTarget(args, theme) +
						" " +
						theme.fg("dim", `"${flattenPreview(String(args.message ?? ""), 60)}"`),
					0,
					0,
				),
			],
			// The id is known only once execute resolves the target; click opens the fleet list.
			undefined,
		);
	},
	renderResult(result, { isPartial }, theme, context) {
		const { delegationId, label } = resultTarget(result);
		if (isPartial) {
			return clickable(
				[new Text(theme.fg("warning", `steer ${label}: sending`), 0, 0)],
				delegationId,
			);
		}
		const outcome =
			context?.isError === true
				? theme.fg("error", "not delivered")
				: theme.fg("success", "queued");
		return clickable(
			[
				new Text(
					theme.fg("toolTitle", theme.bold("steer ")) +
						theme.fg("accent", label) +
						theme.fg("dim", " · ") +
						outcome,
					0,
					0,
				),
			],
			delegationId,
		);
	},
	async execute(_toolCallId, params) {
		const found = findLiveTarget(listDelegations(), params.handle, params.id, "steer");
		if ("error" in found) {
			return { isError: true, content: [{ type: "text", text: found.error }], details: {} };
		}
		const { record } = found;
		const label = record.handle ? `@${record.handle}` : record.agent;
		const details: Record<string, unknown> = { delegationId: record.id, agent: record.agent };
		if (record.handle) details["handle"] = record.handle;
		if (!steerDelegation(record.id, params.message)) {
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: `${label} is not accepting input right now (run settling, between turns, or a run without a steer channel such as an ACP agent); retry mid-turn`,
					},
				],
				details,
			};
		}
		return {
			content: [
				{
					type: "text",
					text: `steered ${label} · ${record.agent} run · turn ${record.turns}\nqueued for the child's next model call; the child's disposition (queued, handled, or rejected) lands in the fleet view's action feed (alt+t) and the run's log`,
				},
			],
			details,
			structuredContent: {
				id: record.id,
				...(record.handle ? { handle: record.handle } : {}),
				delivered: true,
			},
		};
	},
});

const stopTool = defineTool({
	name: "torus_stop",
	label: "Torus Stop",
	description:
		"Stop a running delegation by its handle or delegation id: the child is killed and the run settles as interrupted with its partial output kept (read it back with torus_results); a chain walk never retries a stopped run. Use it when steering cannot save the run: a loop, an obsolete task, a superseded run",
	parameters: Type.Object({
		handle: Type.Optional(
			Type.String({
				description:
					"Handle of the running delegation, with or without the leading @; pass exactly one of handle or id",
			}),
		),
		id: Type.Optional(
			Type.String({
				description:
					"Delegation id from a dispatch echo, a torus_results list, or a wake marker (exact id or a unique prefix); pass exactly one of handle or id",
			}),
		),
		reason: Type.Optional(
			Type.String({
				description:
					"Why the run is being stopped; recorded in the run's log and its interrupted outcome",
			}),
		),
	}),
	outputSchema: Type.Object({
		id: Type.Optional(Type.String()),
		handle: Type.Optional(Type.String()),
		stopped: Type.Optional(Type.Boolean()),
	}),
	renderCall(args, theme) {
		const reason =
			typeof args.reason === "string" && args.reason.trim()
				? ` ${theme.fg("dim", `"${flattenPreview(args.reason, 60)}"`)}`
				: "";
		return clickable(
			[
				new Text(
					theme.fg("toolTitle", theme.bold("stop ")) + callTarget(args, theme) + reason,
					0,
					0,
				),
			],
			undefined,
		);
	},
	renderResult(result, { isPartial }, theme, context) {
		const { delegationId, label } = resultTarget(result);
		if (isPartial) {
			return clickable(
				[new Text(theme.fg("warning", `stop ${label}: stopping`), 0, 0)],
				delegationId,
			);
		}
		const outcome =
			context?.isError === true
				? theme.fg("error", "not running")
				: theme.fg("success", "stopping");
		return clickable(
			[
				new Text(
					theme.fg("toolTitle", theme.bold("stop ")) +
						theme.fg("accent", label) +
						theme.fg("dim", " · ") +
						outcome,
					0,
					0,
				),
			],
			delegationId,
		);
	},
	async execute(_toolCallId, params) {
		const found = findLiveTarget(listDelegations(), params.handle, params.id, "stop");
		if ("error" in found) {
			return { isError: true, content: [{ type: "text", text: found.error }], details: {} };
		}
		const { record } = found;
		const label = record.handle ? `@${record.handle}` : record.agent;
		const details: Record<string, unknown> = { delegationId: record.id, agent: record.agent };
		if (record.handle) details["handle"] = record.handle;
		const reason = params.reason?.trim() || undefined;
		if (delegationStopRequest(record.id)) {
			return {
				isError: true,
				content: [{ type: "text", text: `${label} is already stopping` }],
				details,
			};
		}
		if (!stopDelegation(record.id, "lead", reason)) {
			return {
				isError: true,
				content: [
					{ type: "text", text: `${label} is not running right now (settling); nothing to stop` },
				],
				details,
			};
		}
		return {
			content: [
				{
					type: "text",
					text: `stopping ${label} · ${record.agent} run · turn ${record.turns}\nthe run settles as interrupted with its partial output kept; read it back with torus_results once it settles`,
				},
			],
			details,
			structuredContent: {
				id: record.id,
				...(record.handle ? { handle: record.handle } : {}),
				stopped: true,
			},
		};
	},
});

export function registerRoster(pi: ExtensionAPI): void {
	pi.registerTool(rosterTool);
	pi.registerTool(delegateTool);
	pi.registerTool(resultsTool);
	pi.registerTool(steerTool);
	pi.registerTool(stopTool);

	setCustomSender((message, options) => {
		pi.sendMessage({ ...message, display: message.display ?? true }, options);
	});

	// Wake-gate wiring: run boundaries decide whether wake markers are held
	// (mid-run) or flushed straight through (idle). Between a settle and the
	// next start the session is idle, so a flush's triggerTurn marker starts
	// its own run and lands in one turn.
	pi.on("agent_start", () => wakeGateAgentStart());
	pi.on("agent_settled", (_event, ctx) => {
		wakeGateAgentSettled();
		void sweepScratchOnce(ctx);
	});

	pi.on("session_start", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		setCurrentSession(sessionId);
		recoverSession(sessionId);
		void reconcileOrphanedDelegations();
		drainWakeSpool(sessionId);
	});

	pi.on("session_shutdown", (event) => {
		void registryShutdown(event.reason);
	});

	pi.on("turn_start", () => {
		void reconcileOrphanedDelegations();
	});

	pi.registerCommand("roster", {
		description: "Show torus agents, chains, and credentialed providers",
		handler: async (_args, ctx) => {
			ctx.ui.notify(rosterText(), "info");
		},
	});

	for (const agent of AGENTS) {
		const commandNames = [agent.name, ...(agent.commandAliases ?? [])];
		for (const commandName of commandNames) {
			if (agent.mode === "session") {
				pi.registerCommand(commandName, {
					description: `Toggle the ${agent.name} persona for this session (${agent.description}); /${commandName} off clears it`,
					handler: async (args, ctx) => {
						const arg = args.trim();
						if (arg === "off") {
							setSessionPersona(null);
							ctx.ui.notify(`${agent.name} persona off`, "info");
							return;
						}
						if (arg !== "") {
							ctx.ui.notify(cmdUsage(`/${commandName}`, "[off]"), "error");
							return;
						}
						setSessionPersona(agent.name);
						ctx.ui.notify(
							`${agent.name} persona active — orchestrator system prompt applied (delegation via torus_delegate/fanout/chain; /${commandName} off to clear)`,
							"info",
						);
					},
				});
				continue;
			}
			pi.registerCommand(commandName, {
				description: `Delegate to ${agent.name}: ${agent.description}`,
				handler: async (args, ctx) => {
					const task = args.trim();
					if (!task) {
						ctx.ui.notify(cmdUsage(`/${commandName}`, "<task text>"), "error");
						return;
					}
					const parentSession = ctx.sessionManager.getSessionId();
					const outcome = await runDelegation(
						agent.name,
						task,
						undefined,
						undefined,
						parentSession,
					);
					// Wait only on the delegation this command started, matched by id —
					// a concurrent model-driven fanout in the same session no longer
					// holds this command's follow-up hostage.
					const quiesceDeadline = Date.now() + QUIESCE_TIMEOUT_MS;
					while (
						outcome.delegationId !== null &&
						listDelegations().some(
							(r) => r.status === "running" && r.id === outcome.delegationId,
						) &&
						Date.now() < quiesceDeadline
					) {
						await sleep(QUIESCE_POLL_MS);
					}
					const summary =
						outcome.text.length > 4000 ? `${outcome.text.slice(0, 4000)}…` : outcome.text;
					pi.sendUserMessage(
						`[torus delegation] ${agent.name} ${outcome.ok ? "finished" : "failed"}. Full result:\n\n${summary}\n\nRead the result above and continue the session work if this outcome affects it.`,
						{ deliverAs: "followUp" },
					);
				},
			});
		}
	}
}

export default function rosterExtension(pi: ExtensionAPI): void {
	if (!gateExtension("roster", PLATFORM_SUPPORT)) return;
	registerRoster(pi);
}

let scratchSweepStarted = false;

/**
 * Stale-scratch retention sweep, once per process and only after the first
 * run settles: the sweep inspects every scratch entry, and on the
 * session-start path it held the session for the whole walk. Best-effort as
 * before, and fsutil rate-limits it to one sweep a day per scratch root.
 */
async function sweepScratchOnce(ctx: ExtensionContext): Promise<void> {
	if (scratchSweepStarted) return;
	scratchSweepStarted = true;
	try {
		const retentionDays = knobNumber(
			"TORUS_SCRATCH_RETENTION_DAYS",
			"fsutil",
			"scratchRetentionDays",
			14,
		);
		const { removed } = await pruneScratch(scratchDir(), retentionDays);
		if (removed.length > 0) {
			ctx.ui.notify(
				`scratch sweep: removed ${removed.length} stale ${removed.length === 1 ? "entry" : "entries"}`,
				"info",
			);
		}
	} catch {}
}
