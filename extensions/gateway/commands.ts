/**
 * The gateway's native command surface: `/new`, `/reset`, and `/status` are
 * intercepted before the agent ever sees them. The poller's policy layer is
 * the authorization — an update only reaches this module after it passed the
 * DM allowlist or the group entry's allowFrom — so nothing here re-checks
 * the sender. Detection is exact-match: the whole text is one of the three
 * commands, with an optional `@botname` suffix (Telegram's groups append it;
 * it carries no routing meaning here and is ignored) and optional trailing
 * whitespace. Unknown slash commands (`/help`, anything else) are not
 * commands: they flow to the agent as ordinary inbound text.
 *
 * `/new` and `/reset` are synonyms: both ride the session supervisor's
 * deliberate restart with `fresh: true` — the stop ladder without the drain
 * (parked messages survive into the new child), pending approvals denied
 * fail-closed first, and no resume path, so the next turn opens a new
 * session file. `/status` answers the gateway's self-report: stable,
 * greppable `key: value` lines over a snapshot the boot composes at command
 * time. Both commands reply to the sender's chat (and forum topic) through
 * the delivery handle's source-target path, and neither ever composes an
 * inject frame.
 */

import type { SendTarget, TelegramDeliveryHandle } from "./delivery.ts";
import type { GatewaySessionHandle } from "./session.ts";
import type { TelegramInbound, TelegramInboundSource } from "./telegram.ts";

/** The response an executed restart sends on success. */
const NEW_SESSION_RESPONSE = "New session started.";

/** The /status report's first line, above the `key: value` fields. */
const STATUS_HEADER = "Gateway status";

/** The v1 last-error line: no structured error surface exists to read yet. */
const LAST_ERROR_LINE = "last error: none recorded";

/**
 * Command detection: the whole text is `/new`, `/reset`, or `/status`, with
 * an optional `@botname` suffix and optional trailing whitespace. Anything
 * else — including `/help` and prefixed text — is not a command.
 */
const COMMAND_PATTERN = /^\/(new|reset|status)(@[A-Za-z0-9_]+)?\s*$/;

/** What the intercept does with one policy-passing update. */
export type GatewayCommandDisposition =
	| { kind: "command"; action: "restart"; response: string }
	| { kind: "command"; action: "status"; response: string }
	| { kind: "not-a-command" };

/** The live numbers a `/status` report renders, snapshotted at command time. */
export interface GatewayStatusData {
	/** Gateway process uptime (ms since the process booted). */
	uptimeMs: number;
	/** Parked injects in the session's turn queue. */
	queueDepth: number;
	/** Undecided approval records in the store. */
	pendingApprovals: number;
	/** Time since the current engine child started (ms). */
	sessionAgeMs: number;
}

/** The surfaces one inbound update executes against; the boot wires the real ones. */
export interface GatewayCommandExecutor {
	/** The live session: non-commands inject through it, restarts ride its primitive. */
	session: Pick<GatewaySessionHandle, "sendInject" | "restart">;
	/** The delivery handle the command responses ride (the source-target path). */
	delivery: Pick<TelegramDeliveryHandle, "send">;
	/** The `/status` snapshot provider; called only when a `/status` executes. */
	status?: () => GatewayStatusData;
	/** The bot token the restart-failure line scrubs against; absent, causes pass verbatim. */
	token?: string;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Belt-and-braces token redaction for the failure line's cause. */
function scrub(text: string, token: string | undefined): string {
	return token === undefined || token === "" ? text : text.split(token).join("[redacted]");
}

/**
 * Human-readable duration: whole hours/minutes/seconds joined with spaces,
 * nonzero units only, `0s` when nothing survived rounding.
 */
function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	const parts: string[] = [];
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0) parts.push(`${minutes}m`);
	if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
	return parts.join(" ");
}

/** The /status self-report: stable, greppable, one `key: value` line per field. */
function statusReport(data: GatewayStatusData): string {
	return [
		STATUS_HEADER,
		`uptime: ${formatDuration(data.uptimeMs)}`,
		`queue depth: ${data.queueDepth}`,
		`pending approvals: ${data.pendingApprovals}`,
		`session age: ${formatDuration(data.sessionAgeMs)}`,
		LAST_ERROR_LINE,
	].join("\n");
}

/**
 * Classify one policy-passing update. `/new` and `/reset` both dispose a
 * fresh restart; `/status` disposes the self-report over the snapshot
 * provider (a missing provider renders the zero report); anything else is
 * not a command and flows to the agent unchanged.
 */
export function handleGatewayCommand(
	text: string,
	// The sender and source ride the pinned call shape for the intercept
	// site's symmetry; authorization is the poller's policy layer, so this
	// surface never reads them.
	_sender: string,
	_source: TelegramInboundSource,
	status?: () => GatewayStatusData,
): GatewayCommandDisposition {
	const match = COMMAND_PATTERN.exec(text);
	if (match === null) return { kind: "not-a-command" };
	if (match[1] === "status") {
		const data = status?.() ?? { uptimeMs: 0, queueDepth: 0, pendingApprovals: 0, sessionAgeMs: 0 };
		return { kind: "command", action: "status", response: statusReport(data) };
	}
	return { kind: "command", action: "restart", response: NEW_SESSION_RESPONSE };
}

/**
 * Fire-and-forget response delivery: the handle keeps its own failure
 * surfaces (one scrubbed stderr line, then the rejection), so the catch
 * only disposes of the rejection itself.
 */
function sendResponse(exec: GatewayCommandExecutor, text: string, target: SendTarget): void {
	exec.delivery.send(text, target).catch(() => {});
}

/**
 * The intercept the boot wires as the poller's `onInbound` (post-policy):
 * a command executes here and never composes an inject frame — a restart
 * is awaited so the poller's update handling completes after the new child
 * is up — while a non-command falls through to today's inject path with
 * the update's text and source, unchanged.
 */
export async function dispatchInbound(
	update: TelegramInbound,
	exec: GatewayCommandExecutor,
): Promise<void> {
	const disposition = handleGatewayCommand(
		update.text,
		update.source.senderId,
		update.source,
		exec.status,
	);
	if (disposition.kind === "not-a-command") {
		exec.session.sendInject(update.text, update.source);
		return;
	}
	const target: SendTarget = {
		chatId: update.source.chatId,
		...(update.source.topicId === undefined ? {} : { topicId: update.source.topicId }),
	};
	if (disposition.action === "status") {
		sendResponse(exec, disposition.response, target);
		return;
	}
	try {
		await exec.session.restart({ fresh: true });
		sendResponse(exec, disposition.response, target);
	} catch (error) {
		sendResponse(exec, `session restart failed: ${scrub(errorText(error), exec.token)}`, target);
	}
}
