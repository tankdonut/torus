/**
 * The session-side approval gate: a `tool_call` handler that blocks gated
 * tool calls until an external approver answers an approval card.
 *
 * The gate runs INSIDE the session; the parts that talk to humans live in
 * the gateway process — the Telegram callback transport
 * (`extensions/gateway/delivery.ts`) and the approval store
 * (`extensions/gateway/approvals.ts`, the single deadline owner). The two
 * processes exchange frames over the bridge socket this extension binds
 * (`extensions/gateway-agent/index.ts`): the session sends `approval`
 * frames carrying the card, the gateway answers with `decision` frames.
 *
 * Config comes from the per-agent agent dir's `gateway-agent.json` (written
 * by the gateway boot) — the same file the workspace-memory extension
 * reads, with the same inert posture: a missing file, a missing approvals
 * section, or an empty `gatedTools` list registers NOTHING and every tool
 * call passes through untouched. A present-but-malformed file throws; the
 * registrar catches, warns once on stderr, and stays inert.
 *
 * On a gated call the handler builds the card (title = the tool name plus a
 * short JSON-escaped object hint; description = the arguments rendered as
 * capped `key=jsonValue` pairs, so agent prose can neither break the card's
 * line nor spoof its chrome — the grow-approval-gate lesson), ships it as
 * one `approval` frame, and awaits the correlated `decision` frame. The
 * deny/timeout reasons always come from the gateway: the store owns the
 * deadline, so the session never decides semantically — it only enforces a
 * transport-level safety so a lost frame cannot hang the tool call forever
 * (that safety's reason says the gateway did not respond). Fail-closed
 * throughout: an unreachable bridge, a store error, a missing topic — the
 * call blocks with the reason the failure produced. `allow-once` returns
 * undefined and the tool executes untouched.
 */

import { existsSync, readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Per-agent settings file the gateway boot writes into the agent dir. */
const CONFIG_FILE = "gateway-agent.json";

/** Approval deadline when the config pins none (matches the transport's fallback). */
export const DEFAULT_TIMEOUT_MS = 120_000;

/** Card severity when the config pins none. */
export const DEFAULT_SEVERITY = "warning";

/**
 * Block reason for a deny frame that carries no reason of its own; the
 * gateway's routing sets the same text on explicit operator denies (the
 * two constants are kept in lockstep by hand — cross-entry imports are
 * barred).
 */
export const DEFAULT_DENY_REASON = "denied by the approver";

/** The card payload; operator-facing plain text only, never secret values. */
export interface ApprovalCard {
	title: string;
	description: string;
	severity: string;
}

/** An operator decision as the session receives it. */
export type ApprovalDecisionValue = "allow-once" | "deny";

export interface ApprovalDecision {
	decision: ApprovalDecisionValue;
	/** Denial text from the gateway (store timeout, transport failure, operator). */
	reason?: string;
}

/** The request the gate ships to the gateway as one `approval` frame. */
export interface ApprovalTransportRequest {
	card: ApprovalCard;
	toolCallId: string;
	timeoutMs: number;
	topicEnv?: string;
}

/**
 * The gate's view of the bridge: ship one approval request toward the
 * gateway. Throws when the bridge cannot carry it (not bound, no connected
 * client, frame over the size cap); the thrown message becomes the block
 * reason. Decision frames flow back the way they came in — the registrar
 * wires the bridge's inbound `decision` frames into the returned handle.
 */
export interface ApprovalGateTransport {
	sendApproval(request: ApprovalTransportRequest): void;
}

/** The gate's parsed config from `gateway-agent.json`. */
export interface ApprovalsGateConfig {
	gatedTools: string[];
	timeoutMs: number;
	/** Env variable naming the topic target the gateway posts cards to. */
	topicEnv?: string;
	/** Card severity override; the default applies when unset. */
	severity?: string;
}

/** The registered gate's inbound side: decision frames land here. */
export interface ApprovalGateHandle {
	/**
	 * Feed one decision frame from the gateway. `correlationId` is the
	 * session's toolCallId echoed back (the only correlation handle the
	 * session holds; the gateway's internal store and callback ids never
	 * cross the bridge). Unknown, late, or already timed-out ids are ignored.
	 */
	handleDecision(decision: {
		correlationId: string;
		decision: ApprovalDecisionValue;
		reason?: string;
	}): void;
	/** Drop every pending waiter (session start/shutdown). */
	reset(): void;
}

/** RegisterApprovalGate's injected environment: parsed config plus transport. */
export interface ApprovalGateDeps {
	config: ApprovalsGateConfig;
	transport: ApprovalGateTransport;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read the gate's config from the per-agent settings file. Returns null on
 * the inert path (missing file, absent approvals section, absent or empty
 * `gatedTools`); throws on the fail-loud path (present file that is
 * malformed or mistyped) so the registrar can warn once and stay inert —
 * the workspace-memory extension's exact posture over the same file.
 */
export function readApprovalsGateConfig(agentDir: string): ApprovalsGateConfig | null {
	const file = `${agentDir}/${CONFIG_FILE}`;
	if (!existsSync(file)) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`${CONFIG_FILE} is not valid JSON: ${String(error)}`);
	}
	if (!isRecord(parsed)) throw new Error(`${CONFIG_FILE} must contain a JSON object`);
	const approvals = parsed["approvals"];
	if (!isRecord(approvals)) return null; // no approvals section: inert
	const gatedTools = approvals["gatedTools"];
	if (gatedTools === undefined || gatedTools === null) return null;
	if (!Array.isArray(gatedTools) || !gatedTools.every((item) => typeof item === "string")) {
		throw new Error(`${CONFIG_FILE}: approvals.gatedTools must be an array of strings`);
	}
	const tools = gatedTools.filter((item) => (item as string).length > 0);
	if (tools.length === 0) return null; // empty gatedTools: inert
	const timeoutMs = approvals["timeoutMs"];
	if (
		timeoutMs !== undefined &&
		(typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
	) {
		throw new Error(`${CONFIG_FILE}: approvals.timeoutMs must be a positive number`);
	}
	const topicEnv = approvals["topicEnv"];
	if (topicEnv !== undefined && (typeof topicEnv !== "string" || topicEnv.length === 0)) {
		throw new Error(`${CONFIG_FILE}: approvals.topicEnv must be a non-empty string`);
	}
	const severity = approvals["severity"];
	if (severity !== undefined && (typeof severity !== "string" || severity.length === 0)) {
		throw new Error(`${CONFIG_FILE}: approvals.severity must be a non-empty string`);
	}
	return {
		gatedTools: tools,
		timeoutMs: timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : timeoutMs,
		...(topicEnv === undefined ? {} : { topicEnv }),
		...(severity === undefined ? {} : { severity }),
	};
}

const VALUE_RENDER_CAP = 120;
const DESCRIPTION_CAP = 1000;
const TITLE_HINT_CAP = 48;

/**
 * Render one argument value JSON-escaped and capped: raw strings could
 * inject newlines or spoof card chrome, and a blind slice once let an
 * over-long value push content past the cut.
 */
function renderValue(value: unknown): string {
	const text = JSON.stringify(value) ?? String(value);
	return text.length > VALUE_RENDER_CAP ? `${text.slice(0, VALUE_RENDER_CAP - 3)}...` : text;
}

/** The first non-empty string argument, JSON-escaped and capped: the object hint. */
function titleHint(input: Record<string, unknown>): string | undefined {
	for (const value of Object.values(input)) {
		if (typeof value === "string" && value.length > 0) {
			const text = JSON.stringify(value);
			return text.length > TITLE_HINT_CAP ? `${text.slice(0, TITLE_HINT_CAP - 3)}...` : text;
		}
	}
	return undefined;
}

function buildApprovalCard(
	toolName: string,
	input: Record<string, unknown>,
	severity: string | undefined,
): ApprovalCard {
	const hint = titleHint(input);
	const title = hint === undefined ? `Approve: ${toolName}` : `Approve: ${toolName} ${hint}`;
	const parameters = Object.entries(input)
		.map(([key, value]) => `${key}=${renderValue(value)}`)
		.join(", ");
	const parameterText =
		parameters.length === 0
			? "no parameters"
			: `Parameters: ${parameters}`.slice(0, DESCRIPTION_CAP);
	return {
		title,
		description: `The agent wants to call ${toolName}. ${parameterText}`,
		severity: severity ?? DEFAULT_SEVERITY,
	};
}

/**
 * Register the approval gate on one session. Returns the gate's inbound
 * handle (decision frames land on `handleDecision`), or undefined when the
 * config is inert — in which case nothing registers and every tool call
 * passes through untouched. The gate keeps no timeout clock of its own
 * beyond the transport-level safety below: the gateway's approval store is
 * the single deadline owner and its denial reasons ride the decision frame.
 */
export function registerApprovalGate(
	pi: ExtensionAPI,
	deps: ApprovalGateDeps,
): ApprovalGateHandle | undefined {
	const { config, transport } = deps;
	if (config.gatedTools.length === 0) return undefined;
	const gated = new Set(config.gatedTools);
	const waiters = new Map<string, (decision: ApprovalDecision) => void>();

	// A pending waiter never spans a session replacement: drop them all.
	pi.on("session_start", () => waiters.clear());
	pi.on("session_shutdown", () => waiters.clear());

	pi.on("tool_call", async (event) => {
		if (event.type !== "tool_call") return undefined;
		if (!gated.has(event.toolName)) return undefined;
		const card = buildApprovalCard(
			event.toolName,
			event.input as Record<string, unknown>,
			config.severity,
		);
		const request: ApprovalTransportRequest = {
			card,
			toolCallId: event.toolCallId,
			timeoutMs: config.timeoutMs,
			...(config.topicEnv === undefined ? {} : { topicEnv: config.topicEnv }),
		};
		try {
			transport.sendApproval(request);
		} catch (error) {
			// Bridge unreachable or the frame undeliverable: fail closed with
			// the connection reason, never silently allow.
			return { block: true, reason: error instanceof Error ? error.message : String(error) };
		}
		// Await the decision frame for up to timeoutMs as a transport-level
		// safety only — a lost frame must not hang the tool call forever.
		// The semantic deadline is the gateway store's, and its denial
		// reason arrives inside the decision frame.
		const decision = await new Promise<ApprovalDecision | undefined>((resolve) => {
			waiters.set(event.toolCallId, resolve);
			setTimeout(() => {
				if (waiters.get(event.toolCallId) === resolve) waiters.delete(event.toolCallId);
				resolve(undefined);
			}, config.timeoutMs);
		});
		if (decision === undefined) {
			return {
				block: true,
				reason: `gateway did not respond within ${config.timeoutMs}ms (the approval store owns the decision deadline)`,
			};
		}
		if (decision.decision === "allow-once") return undefined;
		return { block: true, reason: decision.reason ?? DEFAULT_DENY_REASON };
	});

	return {
		handleDecision(decision) {
			const waiter = waiters.get(decision.correlationId);
			if (waiter === undefined) return; // late, stray, or past the safety window
			waiters.delete(decision.correlationId);
			waiter({
				decision: decision.decision,
				...(decision.reason === undefined ? {} : { reason: decision.reason }),
			});
		},
		reset() {
			waiters.clear();
		},
	};
}
