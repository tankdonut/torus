/**
 * Outbound Telegram delivery for the gateway: the channel sink that replaces
 * the scheduler's log sink when the Telegram channel is live, plus the route
 * bridge reply frames take into the chat.
 *
 * Destinations: the scheduler resolves a job's `topic-env` variable and
 * passes the value as the sink's `target` — a numeric topic id. A target may
 * also name an entry of the spec's `topics` map (the poller handle's
 * resolved map, passed in at boot). A topic send goes to the first
 * configured group chat with the numeric id as `message_thread_id` (a
 * deployment's topics live in one supergroup, and that group must be in
 * `channel.groups` for the poller anyway). A missing target delivers to the
 * default chat target — the agent-base announce shape: no thread, main
 * chat. `no-deliver` jobs never reach this module: the scheduler gates them
 * out and pushes nothing.
 *
 * Reply frames: `deliverReply` is the minimal-viable conversation route —
 * the settled reply text goes to the default chat target, the first entry
 * of `dmAllowlist` (a DM chat id equals the user id).
 * Conversation-to-peer mapping (replies following the chat they came from)
 * is a later task.
 *
 * Media cap: this sink is text-only — it never sends documents, photos, or
 * any other media (media rides a later task's surface). The one cap that
 * applies is Telegram's 4096-character message bound: payloads above it are
 * truncated to the bound with an ellipsis suffix ("…"), so a send never
 * fails for length. JavaScript string length counts UTF-16 code units,
 * which overcounts astral characters, so the truncation is conservative
 * against Telegram's Unicode-code-point bound.
 *
 * Fail-closed discipline: the sink seam is synchronous, so sends run
 * detached — a rejected send surfaces as a named stderr line (the same
 * background-failure discipline the scheduler and the poller use), never a
 * silent drop. Destinations that cannot be resolved (no host chat for a
 * topic, no default DM peer, a target that is neither numeric nor a
 * resolved topic name) surface the same way instead of a pretended
 * delivery. A synchronous throw from a sink call keeps its existing
 * coherence with the scheduler: the fire path maps it into the job's
 * failure-alert machinery.
 *
 * Inert fallback: constructed with a spec whose `botToken` is null (the
 * loader's defined inert-channel state), the handle delegates announce and
 * alert to the log sink and logs undelivered replies — a half-configured
 * channel keeps today's log behavior, and the boot's inert check keeps the
 * scheduler on the log sink regardless.
 *
 * No log line ever carries the bot token: error text is scrubbed against it
 * before logging, the same belt-and-braces the poller applies.
 */

import { Bot } from "grammy";
import { type DeliverySink, LOG_SINK } from "./scheduler.ts";
import type { ChannelSpec } from "./spec.ts";

/** Telegram's message text bound; payloads above it are truncated. */
const TEXT_LIMIT = 4096;

/** Suffix marking a truncated payload. */
const TRUNCATION_SUFFIX = "…";

/** A direct topic target is the numeric topic id (`message_thread_id`). */
const NUMERIC_TARGET = /^\d+$/;

export interface TelegramDeliveryOptions {
	/** The loaded spec's `channel` section. */
	config: ChannelSpec;
	/**
	 * Resolved topic targets from the poller handle (`startTelegram`'s
	 * `topics`: topic name → numeric topic id). A sink target that names a
	 * topic resolves through this map; direct numeric targets bypass it.
	 */
	topics?: Record<string, string>;
	/**
	 * Pre-built Bot the sink sends through. Tests inject a Bot whose API is
	 * intercepted via `bot.api.config.use`, so nothing touches the network.
	 * Production omits this and builds a Bot from `botToken` — delivery
	 * never polls, the Bot is only an API client here.
	 */
	api?: Bot;
}

/**
 * The gateway's outbound delivery handle: the scheduler's `DeliverySink`
 * over Telegram plus the route bridge reply frames take.
 */
export interface TelegramDeliveryHandle extends DeliverySink {
	/** Deliver one bridge reply frame to the default chat target. */
	deliverReply(text: string): void;
}

/** One resolved outbound destination: the chat, plus the topic thread when target is a topic. */
interface Destination {
	chatId: string;
	threadId?: number;
}

function log(message: string): void {
	process.stderr.write(`torus gateway delivery: ${message}\n`);
}

/**
 * Truncate to Telegram's message bound with the documented ellipsis suffix:
 * a payload over 4096 characters loses its tail but always fits one
 * message.
 */
function truncate(text: string): string {
	if (text.length <= TEXT_LIMIT) return text;
	return text.slice(0, TEXT_LIMIT - TRUNCATION_SUFFIX.length) + TRUNCATION_SUFFIX;
}

/** The first configured group chat hosts a deployment's topics. */
function firstGroupChat(config: ChannelSpec): string | undefined {
	return Object.keys(config.groups)[0];
}

/** The default chat target: the first allowlisted DM peer (chat id = user id). */
function defaultDestination(config: ChannelSpec): Destination | undefined {
	const peer = config.dmAllowlist[0];
	return peer === undefined ? undefined : { chatId: peer };
}

export function startTelegramDelivery(options: TelegramDeliveryOptions): TelegramDeliveryHandle {
	const { config, topics = {} } = options;
	const token = config.botToken;
	if (token === null || token === "") {
		// Inert channel: the log sink stays the wired implementation.
		return {
			announce: LOG_SINK.announce,
			alert: LOG_SINK.alert,
			deliverReply: (text) => {
				log(`reply undelivered (channel inert): ${truncate(text)}`);
			},
		};
	}

	const bot = options.api ?? new Bot(token);
	// Belt-and-braces token redaction on top of grammY's default.
	const scrub = (text: string): string => text.split(token).join("[redacted]");

	function send(destination: Destination, text: string): void {
		const payload = truncate(text);
		const thread =
			destination.threadId === undefined ? undefined : { message_thread_id: destination.threadId };
		try {
			void bot.api.sendMessage(destination.chatId, payload, thread).catch((error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				log(`send failed: ${scrub(message)}`);
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log(`send failed: ${scrub(message)}`);
		}
	}

	/**
	 * Resolve one sink target and send: numeric → topic in the first
	 * configured group; a configured topic name → its resolved id, same
	 * path; empty or missing → the default chat target. Unresolvable
	 * destinations surface as a named line instead of a pretended send.
	 */
	function deliverTo(target: string | undefined, text: string): void {
		const name = target ?? "";
		if (name !== "" && NUMERIC_TARGET.test(name)) {
			const host = firstGroupChat(config);
			if (host === undefined) {
				log(`send skipped: topic target "${name}" has no configured group chat to deliver in`);
				return;
			}
			send({ chatId: host, threadId: Number(name) }, text);
			return;
		}
		if (name !== "") {
			const threadId = topics[name];
			if (threadId === undefined) {
				log(
					`send skipped: target "${name}" is neither a numeric topic id nor a resolved topic name`,
				);
				return;
			}
			const host = firstGroupChat(config);
			if (host === undefined) {
				log(`send skipped: topic "${name}" has no configured group chat to deliver in`);
				return;
			}
			send({ chatId: host, threadId: Number(threadId) }, text);
			return;
		}
		const destination = defaultDestination(config);
		if (destination === undefined) {
			log("send skipped: no target and no default DM peer configured");
			return;
		}
		send(destination, text);
	}

	// MINIMAL VIABLE conversation route: every settled reply lands on the
	// default chat target — the first `dmAllowlist` entry. Replies following
	// the chat they came from is a later task's mapping.
	const deliverReply = (text: string): void => deliverTo(undefined, text);

	return {
		announce: (text, target) => deliverTo(target, text),
		alert: (_cause, text, target) => deliverTo(target, text),
		deliverReply,
	};
}
