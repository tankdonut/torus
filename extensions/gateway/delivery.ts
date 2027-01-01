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
 * Reply frames: `deliverReply` routes the settled reply to the chat — and
 * forum topic, when the conversation carries one — it came from, using the
 * frame's source target; only a source that does not resolve (missing or
 * empty chat id, non-numeric topic id) falls back to the default chat
 * target, the first entry of `dmAllowlist` (a DM chat id equals the user
 * id), with one named line per fallback.
 *
 * Media cap: this sink is text-only — it never sends documents, photos, or
 * any other media (media rides a later task's surface). The one cap that
 * applies is Telegram's 4096-character message bound: payloads above it are
 * truncated to the bound with an ellipsis suffix ("…"), so a send never
 * fails for length. JavaScript string length counts UTF-16 code units,
 * which overcounts astral characters, so the truncation is conservative
 * against Telegram's Unicode-code-point bound.
 *
 * Inline buttons: `sendWithButtons` posts one message with inline keyboard
 * rows and registers a pending interaction in the poller handle's callback
 * registry — the same registry the poller's `callback_query` handler
 * resolves, so a button press settles the card's waiter. Buttons serialize
 * as `<correlationId>:<value>` callback_data, bounded by Telegram's 64-byte
 * (UTF-8) cap: a button over it is dropped with a named line — never
 * truncated — and a card whose buttons all drop still sends text-only, its
 * pending interaction aging out to the timeout denial. The caller awaits
 * `waitForCallback(correlationId)`, which settles with the chosen value or,
 * at the deadline, with the timeout denial (fail-closed). The deadline is
 * the caller's (`deadlineMs` — the approval gate passes the store's, the
 * single deadline owner) with the spec's `approvals.timeoutMs` as the
 * fallback; a send without a callback registry would produce buttons that
 * answer nothing, so it is skipped with a named line instead.
 *
 * Message refs: the handle's ref-returning `send` resolves the target the
 * same way the sink path does, then awaits the grammY Message so the caller
 * holds the delivery's coordinates and can `deleteMessage(ref)` later.
 * Skips resolve with a named reason instead; send failures keep the sink
 * path's surfaces — one scrubbed stderr line, then the rejection carries
 * to the awaiting caller.
 *
 * Progress cards: `sendCard` is the ref-returning send marked silent (a
 * running turn's status never pings the chat), `editCard` rewrites a
 * delivered card in place (the "message is not modified" race resolves
 * "unchanged" without a log, anything else one scrubbed line and
 * "failed"), and `deleteMessage` reports whether the Telegram side
 * accepted the delete, so the card's cleanup can retry once. `sendTyping`
 * fires one typing-indicator beat into a conversation. All four serve the
 * progress controller (progress.ts), which owns the lifecycle; every card
 * path stays best-effort and never throws into the reply flow.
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
import type { InlineKeyboardMarkup } from "grammy/types";
import { type DeliverySink, LOG_SINK } from "./scheduler.ts";
import type { ChannelSpec } from "./spec.ts";
import type { CallbackOutcome, TelegramCallbacks } from "./telegram.ts";

/** Telegram's message text bound; payloads above it are truncated. */
const TEXT_LIMIT = 4096;

/** Suffix marking a truncated payload. */
const TRUNCATION_SUFFIX = "…";

/** Telegram's callback_data bound in bytes (UTF-8); buttons over it are dropped, never truncated. */
const CALLBACK_DATA_LIMIT_BYTES = 64;

/** A direct topic target is the numeric topic id (`message_thread_id`). */
const NUMERIC_TARGET = /^\d+$/;

/** Deadline fallback when neither the caller nor the spec's approvals section pins one. */
const DEFAULT_CALLBACK_DEADLINE_MS = 120_000;

/** One inline button: the label renders, the value rides callback_data and resolves the waiter. */
export interface CallbackButton {
	label: string;
	value: string;
}

/** Options bag of `sendWithButtons` beyond text, target, and buttons. */
export interface SendWithButtonsOptions {
	/**
	 * How long the pending interaction ages out at, in milliseconds: after
	 * this, its waiter settles with the timeout denial. The caller owns the
	 * deadline; the default is the spec's `approvals.timeoutMs`.
	 */
	deadlineMs?: number;
}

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
	/**
	 * The poller handle's callback registry (`startTelegram`'s `callbacks`):
	 * the pending-interaction map the poller's `callback_query` handler
	 * resolves against. `sendWithButtons` registers into it; without it, a
	 * card's buttons could never be answered, so the send is skipped.
	 */
	callbacks?: TelegramCallbacks;
	/**
	 * The spec's `approvals.timeoutMs`, passed in at boot: the deadline
	 * fallback when a `sendWithButtons` caller passes no `deadlineMs`.
	 */
	approvalsTimeoutMs?: number;
}

/** A delivered message's coordinates: the ref `deleteMessage` takes. */
export interface MessageRef {
	chatId: string;
	messageId: number;
}

/**
 * A send target: the string form keeps the sink path's resolution (a
 * numeric topic id or a configured topic name, delivered in the first
 * configured group chat — the announce/alert semantics); the object form is
 * a reply's source — the chat, and forum topic when present, the
 * conversation came from — resolved directly, with no group-chat
 * indirection.
 */
export type SendTarget = string | { chatId: string; topicId?: string };

/**
 * One ref-returning send's outcome: the delivered message's ref — what a
 * later `deleteMessage` call needs — or a named skip (unresolvable
 * destination, inert channel). Send failures are not skips: they keep the
 * sink path's surfaces (one scrubbed stderr line, then the rejection).
 */
export type SendResult =
	{ kind: "sent"; chatId: string; messageId: number } | { kind: "skipped"; reason: string };

/**
 * The gateway's outbound delivery handle: the scheduler's `DeliverySink`
 * over Telegram plus the route bridge reply frames take.
 */
export interface TelegramDeliveryHandle extends DeliverySink {
	/**
	 * Deliver one bridge reply frame: with the conversation's source it
	 * lands in that chat and forum topic; without one, on the default chat
	 * target.
	 */
	deliverReply(text: string, target?: SendTarget): void;
	/**
	 * Post one message with inline keyboard rows and register a pending
	 * interaction for its buttons. Returns the correlation id to await with
	 * `waitForCallback`, or undefined when the send was skipped (no registry,
	 * unanswerable buttons, unresolvable destination).
	 */
	sendWithButtons(
		text: string,
		target: string | undefined,
		buttons: CallbackButton[][],
		options?: SendWithButtonsOptions,
	): { correlationId: string } | undefined;
	/**
	 * Settle with the chosen callback value, or with the timeout denial once
	 * the interaction's deadline expires; undefined for an unknown or stale
	 * correlation id. `timeoutMs` caps the wait itself without touching the
	 * deadline.
	 */
	waitForCallback(correlationId: string, timeoutMs?: number): Promise<CallbackOutcome> | undefined;
	/**
	 * Send one message to a target (a string resolves as the sink path
	 * does; a source object routes directly) and resolve the delivered
	 * message's ref, so a later step can delete it. A skip resolves with a
	 * named reason; a send failure keeps the sink's failure surfaces — one
	 * scrubbed stderr line, then rejection.
	 */
	send(text: string, target?: SendTarget): Promise<SendResult>;
	/**
	 * Send one silent message to a target: the progress card's creation
	 * send. The ref-returning send's resolution and surfaces with
	 * `disable_notification` set — a running turn's status never pings the
	 * chat it runs in.
	 */
	sendCard(text: string, target: SendTarget): Promise<SendResult>;
	/**
	 * Edit one delivered card's text in place, truncating like every send.
	 * A Telegram-side rejection the card can absorb (the edit raced an
	 * identical content) resolves "unchanged"; anything else logs one
	 * scrubbed line and resolves "failed" — the controller counts those
	 * toward its failure stop. Never throws.
	 */
	editCard(ref: MessageRef, text: string): Promise<"edited" | "unchanged" | "failed">;
	/**
	 * Delete one previously delivered message by ref. Never throws: a
	 * Telegram-side failure (the message already gone, an unknown message)
	 * surfaces as one scrubbed stderr line and the promise resolves false;
	 * an accepted delete resolves true.
	 */
	deleteMessage(ref: MessageRef): Promise<boolean>;
	/**
	 * Fire one typing-indicator beat (`sendChatAction("typing")`) into a
	 * target — the chat, and forum topic when present — so the chat's
	 * typing hint stays alive while a turn runs. Never throws
	 * synchronously; a send failure rejects with the pre-scrubbed cause,
	 * the signal the keepalive's mute policy (progress.ts) logs once per
	 * loop. The handle logs nothing itself.
	 */
	sendTyping(target: SendTarget): Promise<void>;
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

/** A keyboard we send must be answerable: non-empty rows, every button labeled and valued. */
function validButtons(buttons: CallbackButton[][]): boolean {
	if (buttons.length === 0) return false;
	return buttons.every(
		(row) => row.length > 0 && row.every((button) => button.label !== "" && button.value !== ""),
	);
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
	const callbacks = options.callbacks;
	const approvalsTimeoutMs = options.approvalsTimeoutMs ?? DEFAULT_CALLBACK_DEADLINE_MS;
	const token = config.botToken;
	if (token === null || token === "") {
		// Inert channel: the log sink stays the wired implementation.
		return {
			announce: LOG_SINK.announce,
			alert: LOG_SINK.alert,
			deliverReply: (text) => {
				log(`reply undelivered (channel inert): ${truncate(text)}`);
			},
			sendWithButtons: (_text, _target, _buttons) => {
				log("send skipped: callback buttons need a live channel");
				return undefined;
			},
			waitForCallback: () => undefined,
			send: (_text, _target) => {
				log("send skipped: channel inert");
				return Promise.resolve({ kind: "skipped", reason: "channel inert" });
			},
			sendCard: (_text, _target) => {
				log("send skipped: channel inert");
				return Promise.resolve({ kind: "skipped", reason: "channel inert" });
			},
			editCard: () => Promise.resolve("failed"),
			deleteMessage: () => Promise.resolve(true),
			sendTyping: () => Promise.resolve(),
		};
	}

	const bot = options.api ?? new Bot(token);
	// Belt-and-braces token redaction on top of grammY's default.
	const scrub = (text: string): string => text.split(token).join("[redacted]");

	/** One outbound sendMessage: truncation, thread/markup/silent options, the API call. */
	function dispatch(
		destination: Destination,
		text: string,
		markup?: InlineKeyboardMarkup,
		silent?: boolean,
	) {
		const payload = truncate(text);
		const options: {
			message_thread_id?: number;
			reply_markup?: InlineKeyboardMarkup;
			disable_notification?: true;
		} = {};
		if (destination.threadId !== undefined) options.message_thread_id = destination.threadId;
		if (markup !== undefined) options.reply_markup = markup;
		if (silent === true) options.disable_notification = true;
		return bot.api.sendMessage(destination.chatId, payload, options);
	}

	function send(destination: Destination, text: string, markup?: InlineKeyboardMarkup): void {
		try {
			void dispatch(destination, text, markup).catch((error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				log(`send failed: ${scrub(message)}`);
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log(`send failed: ${scrub(message)}`);
		}
	}

	/**
	 * The ref-returning send: the sink path's destination resolution and
	 * truncation, but the grammY Message is awaited so the caller holds the
	 * delivery's coordinates. A skip resolves with a named reason; a send
	 * failure keeps the sink's surfaces — one scrubbed stderr line, then
	 * the rejection carries.
	 */
	async function sendRef(text: string, target?: SendTarget, silent = false): Promise<SendResult> {
		const destination = resolveDestination(target);
		if (destination === undefined) {
			return { kind: "skipped", reason: "unresolvable destination" };
		}
		try {
			const message = await dispatch(destination, text, undefined, silent);
			return { kind: "sent", chatId: destination.chatId, messageId: message.message_id };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log(`send failed: ${scrub(message)}`);
			throw error;
		}
	}

	/**
	 * The progress card's creation send: the ref-returning send's target
	 * resolution, truncation, and failure surfaces, marked silent — a card
	 * announces work, it never pings.
	 */
	function sendCard(text: string, target: SendTarget): Promise<SendResult> {
		return sendRef(text, target, true);
	}

	/**
	 * Edit one delivered card's text in place: the same truncation, with the
	 * ref carrying the coordinates (an edit needs no thread options). The
	 * "message is not modified" race resolves "unchanged" with no log; other
	 * rejections log one scrubbed line and resolve "failed". Never throws.
	 */
	async function editCard(
		ref: MessageRef,
		text: string,
	): Promise<"edited" | "unchanged" | "failed"> {
		try {
			await bot.api.editMessageText(ref.chatId, ref.messageId, truncate(text));
			return "edited";
		} catch (error) {
			const cause = error instanceof Error ? error.message : String(error);
			if (cause.toLowerCase().includes("message is not modified")) return "unchanged";
			log(`card edit failed: ${scrub(cause)}`);
			return "failed";
		}
	}

	/**
	 * Delete one previously delivered message by ref. Never throws: a
	 * Telegram-side failure — the message already gone, an unknown message —
	 * surfaces as one scrubbed stderr line and the promise resolves false;
	 * an accepted delete resolves true.
	 */
	async function deleteMessage(ref: MessageRef): Promise<boolean> {
		try {
			await bot.api.deleteMessage(ref.chatId, ref.messageId);
			return true;
		} catch (error) {
			const cause = error instanceof Error ? error.message : String(error);
			log(`message delete failed: ${scrub(cause)}`);
			return false;
		}
	}

	/**
	 * Fire one typing-indicator beat: `sendChatAction("typing")` into the
	 * target's chat, with the thread when the target carries a topic. Never
	 * throws synchronously; the rejection carries the pre-scrubbed cause —
	 * scrubbing happens here where the token is known, and the keepalive's
	 * mute policy (progress.ts) owns the logging. The handle logs nothing.
	 */
	async function sendTyping(target: SendTarget): Promise<void> {
		const destination = resolveDestination(target);
		if (destination === undefined) {
			throw new Error("unresolvable destination");
		}
		try {
			const other: { message_thread_id?: number } = {};
			if (destination.threadId !== undefined) other["message_thread_id"] = destination.threadId;
			await bot.api.sendChatAction(destination.chatId, "typing", other);
		} catch (error) {
			const cause = error instanceof Error ? error.message : String(error);
			throw new Error(scrub(cause));
		}
	}

	/**
	 * Resolve one send target. A source object routes directly: the chat it
	 * names, with the numeric topic id as the thread when one is present; a
	 * missing or empty chat id, or a non-numeric topic id, is unresolvable
	 * and falls back to the default chat target with one named line. A
	 * string target keeps the sink path's resolution: numeric → topic in
	 * the first configured group; a configured topic name → its resolved
	 * id, same path; empty or missing → the default chat target.
	 * Unresolvable destinations surface as a named line instead of a
	 * pretended send.
	 */
	function resolveDestination(target: SendTarget | undefined): Destination | undefined {
		if (typeof target === "object") {
			const chatId = typeof target.chatId === "string" ? target.chatId : "";
			const topicId = target.topicId;
			if (chatId !== "" && (topicId === undefined || NUMERIC_TARGET.test(topicId))) {
				return { chatId, ...(topicId === undefined ? {} : { threadId: Number(topicId) }) };
			}
			log(
				`reply target unresolved for chat ${chatId === "" ? "unknown" : chatId}, using default target`,
			);
			const fallback = defaultDestination(config);
			if (fallback === undefined) {
				log("send skipped: no target and no default DM peer configured");
				return undefined;
			}
			return fallback;
		}
		const name = target ?? "";
		if (name !== "" && NUMERIC_TARGET.test(name)) {
			const host = firstGroupChat(config);
			if (host === undefined) {
				log(`send skipped: topic target "${name}" has no configured group chat to deliver in`);
				return undefined;
			}
			return { chatId: host, threadId: Number(name) };
		}
		if (name !== "") {
			const threadId = topics[name];
			if (threadId === undefined) {
				log(
					`send skipped: target "${name}" is neither a numeric topic id nor a resolved topic name`,
				);
				return undefined;
			}
			const host = firstGroupChat(config);
			if (host === undefined) {
				log(`send skipped: topic "${name}" has no configured group chat to deliver in`);
				return undefined;
			}
			return { chatId: host, threadId: Number(threadId) };
		}
		const destination = defaultDestination(config);
		if (destination === undefined) {
			log("send skipped: no target and no default DM peer configured");
			return undefined;
		}
		return destination;
	}

	function deliverTo(target: SendTarget | undefined, text: string): void {
		const destination = resolveDestination(target);
		if (destination === undefined) return;
		send(destination, text);
	}

	/**
	 * Post one message with inline keyboard rows and register a pending
	 * interaction for its buttons: each button serializes as
	 * `<correlationId>:<value>` callback_data, the poller's callback_query
	 * handler parses it back, and `waitForCallback` settles with the chosen
	 * value — or with the timeout denial once the deadline expires with no
	 * callback. Without a callback registry, a card's buttons could never be
	 * answered, so the send is skipped rather than pretended. Telegram caps
	 * callback_data at 64 bytes (UTF-8, not characters): a button over the
	 * cap is dropped with a named line — never truncated — a row it empties
	 * goes with it, and a card whose every button drops sends text-only, its
	 * interaction left to age out to the timeout denial.
	 */
	function sendWithButtons(
		text: string,
		target: string | undefined,
		buttons: CallbackButton[][],
		options?: SendWithButtonsOptions,
	): { correlationId: string } | undefined {
		if (callbacks === undefined) {
			log("send skipped: no callback registry configured");
			return undefined;
		}
		if (!validButtons(buttons)) {
			log("send skipped: callback buttons must be non-empty rows of labeled, valued buttons");
			return undefined;
		}
		const destination = resolveDestination(target);
		if (destination === undefined) return undefined;
		const deadlineMs = options?.deadlineMs ?? approvalsTimeoutMs;
		const { correlationId } = callbacks.register(deadlineMs);
		const rows: InlineKeyboardMarkup["inline_keyboard"] = [];
		for (const row of buttons) {
			const kept = row.flatMap((button) => {
				const callbackData = `${correlationId}:${button.value}`;
				if (Buffer.byteLength(callbackData, "utf8") > CALLBACK_DATA_LIMIT_BYTES) {
					log("callback button dropped: callback_data exceeds 64 bytes");
					return [];
				}
				return [{ text: button.label, callback_data: callbackData }];
			});
			if (kept.length > 0) rows.push(kept);
		}
		send(destination, text, rows.length > 0 ? { inline_keyboard: rows } : undefined);
		return { correlationId };
	}

	const waitForCallback = (
		correlationId: string,
		timeoutMs?: number,
	): Promise<CallbackOutcome> | undefined => callbacks?.wait(correlationId, timeoutMs);

	// The conversation route: a reply lands in the chat — and forum topic —
	// its turn's source names; only an unresolvable source falls back to
	// the default chat target, the first `dmAllowlist` entry.
	const deliverReply = (text: string, target?: SendTarget): void => deliverTo(target, text);

	return {
		announce: (text, target) => deliverTo(target, text),
		alert: (_cause, text, target) => deliverTo(target, text),
		deliverReply,
		sendWithButtons,
		waitForCallback,
		send: sendRef,
		sendCard,
		editCard,
		deleteMessage,
		sendTyping,
	};
}
