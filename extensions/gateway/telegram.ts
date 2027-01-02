/**
 * Telegram channel poller: one grammY long-poll bot per gateway, fed by the
 * loaded spec's `channel` section. Every inbound message passes a fail-closed
 * policy layer before it reaches the caller's `onInbound` sink:
 *
 * - DMs (`chat.type === "private"`) deliver only when the sender's numeric id
 *   is on `dmAllowlist`.
 * - Groups and supergroups deliver only when the chat id has a `groups` entry,
 *   the sender's id is in that entry's `allowFrom` (an empty allowFrom admits
 *   nobody — fail-closed), and, when the entry sets `requireMention`, the bot
 *   is mentioned in the text or caption (`@username` entity or `text_mention`
 *   against the bot's own user).
 * - Senders without a `from` (anonymous group posts) cannot pass an allowlist
 *   and are ignored; chat kinds other than `private`/`group`/`supergroup`
 *   (channels, bots' channel posts) are ignored.
 *
 * Media cap: a photo/document/video/audio message carrying a `file_size`
 * larger than `mediaMaxMb` MB (default 20) is dropped with one logged line.
 * The refusal is a drop, not an API reply — outbound delivery is a later
 * task's concern, and replying would burn the same delivery surface. A file
 * without a known `file_size` cannot be proven oversize and is admitted
 * (Telegram's own 20 MB `getFile` download bound still applies downstream).
 * Messages without text or caption (stickers, bare media) are ignored: the
 * bridge inject frame requires non-empty text, so such updates could only
 * bounce later. A caption counts as the media message's text.
 *
 * Callback transport: outbound cards carry inline keyboard buttons whose
 * callback_data serializes as `<correlationId>:<value>` under one pending
 * interaction per card. A callback_query update is an answer to our own
 * button, so it bypasses the message policy's mention and media gates — but
 * its sender still validates against the same allowlists (the DM allowlist
 * in private chats, the group entry's `allowFrom` in groups; an empty
 * allowFrom admits nobody), and a callback from a sender the message policy
 * would reject gets the spin-stop answer and a drop. Callbacks naming no
 * pending waiter — never ours, malformed, or already aged out — are
 * answered and dropped the same way. Pending interactions age out at the
 * caller-provided deadline and settle as the timeout denial, the
 * fail-closed default the approval gate consumes.
 *
 * Forum topics: a message in a supergroup with topics enabled carries its
 * `message_thread_id`, which rides into the source metadata as `topicId`.
 * The spec's `topics` map (`topicEnv` names) resolves through `process.env`
 * once at start; each target whose env variable is unset (or not a numeric
 * id) is inert — logged, and omitted from the handle's `topics` map that
 * outbound delivery reads.
 *
 * Inert start: a null or empty `botToken` is the loader's defined presence
 * exception — the poller returns an inert handle without constructing a Bot
 * and the gateway stays healthy. Otherwise the bot long-polls; polling and
 * middleware errors are logged, never fatal to the gateway (grammY retries
 * failed `getUpdates` batches with backoff on its own, and the bot's error
 * handler logs middleware failures without stopping the loop). At start the
 * bot also registers the gateway's native commands (`/new`, `/reset`,
 * `/status`) with Telegram's command menu; a registration failure costs one
 * scrubbed line, never the boot.
 *
 * No log line ever carries the bot token: error text is scrubbed against it
 * before logging (grammY additionally redacts tokens in API errors unless
 * `sensitiveLogs` is enabled, which it never is here).
 */

import { Bot, type BotError } from "grammy";
import type { Chat, Message, MessageEntity, User } from "grammy/types";
import type { ChannelSpec } from "./spec.ts";

/** Media cap when the spec does not pin one; matches Telegram's `getFile` bound. */
const DEFAULT_MEDIA_MAX_MB = 20;

const BYTES_PER_MB = 1024 * 1024;

const TOPIC_ID_PATTERN = /^\d+$/;

/** Source metadata of one policy-passing message; the shape delivery and approval tasks route on. */
export interface TelegramInboundSource {
	/** Channel discriminator, always `"telegram"`. */
	channel: "telegram";
	/** Numeric id of the chat the message arrived in (a DM chat equals the sender's user id). */
	chatId: string;
	/** `"dm"` for private chats, `"group"` for groups and supergroups. */
	chatKind: "dm" | "group";
	/** Numeric Telegram user id of the sender. */
	senderId: string;
	/** Best-effort display name: first name plus last name when present. */
	senderName: string;
	/** Forum topic id when the message carries one (`message_thread_id`). */
	topicId?: string;
}

/** One update that passed policy: the text (or caption) to deliver plus its source metadata. */
export interface TelegramInbound {
	text: string;
	source: TelegramInboundSource;
}

/** The fixed denial reason a deadline expiry settles a pending interaction with. */
export const CALLBACK_TIMEOUT_REASON = "timeout";

/**
 * The transport's resolution for one pending interaction: the chosen button
 * value, or the timeout denial when the deadline expired before any
 * callback arrived (fail-closed: a timeout never resolves as a choice).
 */
export type CallbackOutcome =
	{ kind: "callback"; value: string } | { kind: "timeout"; reason: typeof CALLBACK_TIMEOUT_REASON };

/** One pending interaction as its producer sees it: the correlation id plus the promise that settles with the outcome. */
export interface CallbackInteraction {
	readonly correlationId: string;
	readonly outcome: Promise<CallbackOutcome>;
}

/**
 * The callback transport's pending-interaction registry: `sendWithButtons`
 * registers one interaction per card, the poller's `callback_query` handler
 * resolves it from the parsed callback_data, and `wait` hands out the
 * outcome promise. One registry per gateway lives on the telegram handle,
 * shared by delivery and the poller.
 */
export interface TelegramCallbacks {
	/**
	 * Register a pending interaction under a fresh correlation id; it ages
	 * out at `deadlineMs`, settling as the timeout denial when no callback
	 * resolved it first.
	 */
	register(deadlineMs: number): CallbackInteraction;
	/**
	 * The outcome promise for a pending interaction, or undefined when the
	 * correlation id is unknown or stale (already settled). `timeoutMs` caps
	 * the wait itself without touching the interaction's own deadline.
	 */
	wait(correlationId: string, timeoutMs?: number): Promise<CallbackOutcome> | undefined;
}

/** Handle returned by `startTelegram`; `close()` is idempotent and settles polling. */
export interface TelegramHandle {
	/** True when no credentials are configured: nothing was constructed and nothing polls. */
	inert: boolean;
	/** Topic targets resolved at start (topic name → numeric topic id); inert targets are omitted. */
	topics: Record<string, string>;
	/** The callback transport's shared pending-interaction registry; inert on a tokenless channel, where nothing polls. */
	callbacks: TelegramCallbacks;
	/** Stop the long-poll loop and settle; safe to call more than once, and a no-op when inert. */
	close(): Promise<void>;
}

/** Options for `startTelegram`; `config` and `onInbound` are required. */
export interface TelegramStartOptions {
	/** The loaded spec's `channel` section. */
	config: ChannelSpec;
	/** Sink for every message that passes policy; a rejection is logged, never fatal. */
	onInbound: (update: TelegramInbound) => void | Promise<void>;
	/**
	 * Pre-built Bot the poller attaches to and runs. Tests inject a Bot whose
	 * API is intercepted through `bot.api.config.use`, so nothing touches the
	 * network. Production omits this and builds a Bot from `botToken`.
	 */
	api?: Bot;
}

function log(message: string): void {
	process.stderr.write(`torus gateway telegram: ${message}\n`);
}

function senderName(user: User): string {
	return user.last_name === undefined ? user.first_name : `${user.first_name} ${user.last_name}`;
}

/**
 * Resolve the spec's `topics` map through `process.env`: each value is the
 * NAME of the env variable holding the numeric topic id. A missing or
 * non-numeric value leaves that target inert — logged, never thrown.
 */
function resolveTopics(config: ChannelSpec): Record<string, string> {
	const resolved: Record<string, string> = {};
	for (const [name, topic] of Object.entries(config.topics)) {
		const value = process.env[topic.topicEnv]?.trim() ?? "";
		if (value === "") {
			log(`topic "${name}" target inert: ${topic.topicEnv} is unset`);
			continue;
		}
		if (!TOPIC_ID_PATTERN.test(value)) {
			log(`topic "${name}" target inert: ${topic.topicEnv} does not hold a numeric topic id`);
			continue;
		}
		resolved[name] = value;
	}
	return resolved;
}

function mentionsBot(
	body: string | undefined,
	entities: MessageEntity[] | undefined,
	me: User,
): boolean {
	if (body === undefined || entities === undefined) return false;
	for (const entity of entities) {
		const fragment = body.slice(entity.offset, entity.offset + entity.length);
		if (entity.type === "mention" && me.username !== undefined && fragment === `@${me.username}`) {
			return true;
		}
		if (entity.type === "text_mention" && entity.user?.id === me.id) return true;
	}
	return false;
}

/**
 * The largest known byte size among the message's cap-checked media
 * (photo/document/video/audio), or undefined when the message carries none
 * of those or their sizes are unknown.
 */
function cappedMediaBytes(message: Message): number | undefined {
	const photo = message.photo;
	if (photo !== undefined) return Math.max(0, ...photo.map((part) => part.file_size ?? 0));
	const single = message.document ?? message.video ?? message.audio;
	if (single !== undefined) return single.file_size;
	return undefined;
}

/** One live pending interaction: the outcome promise, its settler, and the deadline timer. */
interface PendingInteraction {
	readonly correlationId: string;
	readonly outcome: Promise<CallbackOutcome>;
	readonly settle: (outcome: CallbackOutcome) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Build the pending-interaction registry shared by delivery's
 * `sendWithButtons` and the poller's `callback_query` handler. Correlation
 * ids carry a per-start salt on top of the sequence number so a card sent
 * before a restart can never answer a card sent after it. Deadline timers
 * are unref'd: an unanswered interaction still ages out at its deadline
 * while the gateway runs, without holding the event loop open on its own.
 */
function createCallbackRegistry(): {
	callbacks: TelegramCallbacks;
	pending: Map<string, PendingInteraction>;
} {
	const pending = new Map<string, PendingInteraction>();
	const runSalt = Math.random().toString(36).slice(2, 8);
	let seq = 0;
	const callbacks: TelegramCallbacks = {
		register(deadlineMs: number): CallbackInteraction {
			seq += 1;
			const correlationId = `cb${seq}-${runSalt}`;
			let settle!: (outcome: CallbackOutcome) => void;
			const outcome = new Promise<CallbackOutcome>((resolve) => {
				settle = resolve;
			});
			const timer = setTimeout(() => {
				pending.delete(correlationId);
				settle({ kind: "timeout", reason: CALLBACK_TIMEOUT_REASON });
			}, deadlineMs);
			timer.unref();
			pending.set(correlationId, { correlationId, outcome, settle, timer });
			return { correlationId, outcome };
		},
		wait(correlationId: string, timeoutMs?: number): Promise<CallbackOutcome> | undefined {
			const entry = pending.get(correlationId);
			if (entry === undefined) return undefined;
			if (timeoutMs === undefined) return entry.outcome;
			return new Promise<CallbackOutcome>((resolve) => {
				const cap = setTimeout(
					() => resolve({ kind: "timeout", reason: CALLBACK_TIMEOUT_REASON }),
					timeoutMs,
				);
				cap.unref();
				void entry.outcome.then((outcome) => {
					clearTimeout(cap);
					resolve(outcome);
				});
			});
		},
	};
	return { callbacks, pending };
}

/**
 * Parse one callback_data payload into its correlation id and chosen value.
 * Buttons we emit always serialize as `<correlationId>:<value>` with a
 * non-empty value; anything else cannot come from our keyboard.
 */
function parseCallbackData(
	data: string | undefined,
): { correlationId: string; value: string } | undefined {
	if (data === undefined) return undefined;
	const separator = data.indexOf(":");
	if (separator <= 0) return undefined;
	const correlationId = data.slice(0, separator);
	const value = data.slice(separator + 1);
	if (value === "") return undefined;
	return { correlationId, value };
}

/**
 * Sender validation for callback answers, mirroring the message policy's
 * allowlists so a foreign actor cannot answer a card it can see: private
 * chats admit the `dmAllowlist`, groups admit only senders in the chat
 * entry's `allowFrom` (an empty allowFrom admits nobody), and a callback
 * without an accessible chat cannot pass at all.
 */
function callbackSenderAllowed(
	chat: Chat | undefined,
	senderId: string,
	config: ChannelSpec,
): boolean {
	if (chat === undefined) return false;
	if (chat.type === "private") return config.dmAllowlist.includes(senderId);
	if (chat.type === "group" || chat.type === "supergroup") {
		const group = config.groups[String(chat.id)];
		return group?.allowFrom.includes(senderId) ?? false;
	}
	return false;
}

/**
 * Start the Telegram poller for one gateway. Returns synchronously: with a
 * token the bot's long-poll loop starts in the background (`close()` stops
 * it), inert when the token is missing. Policy runs before `onInbound` for
 * every update; see the module header for the full contract.
 */
export function startTelegram(options: TelegramStartOptions): TelegramHandle {
	const { config, onInbound } = options;
	const topics = resolveTopics(config);
	const token = config.botToken;
	const { callbacks, pending } = createCallbackRegistry();
	if (token === null || token === "") {
		log("channel inert: no bot token configured (gateway stays healthy)");
		return { inert: true, topics, callbacks, close: async () => {} };
	}

	const bot = options.api ?? new Bot(token);
	const mediaMaxMb = config.mediaMaxMb ?? DEFAULT_MEDIA_MAX_MB;
	const capBytes = mediaMaxMb * BYTES_PER_MB;
	let closed = false;

	// Belt-and-braces token redaction on top of grammY's default (sensitiveLogs off).
	const scrub = (text: string): string => text.split(token).join("[redacted]");

	// Replacing the default handler matters: grammY's default stops the bot on
	// middleware errors, which would make a single failing delivery fatal.
	bot.catch((error: BotError) => {
		const cause = error.error;
		const message = cause instanceof Error ? cause.message : String(cause);
		log(`update handler failed: ${scrub(message)}`);
	});

	// Register the gateway's native commands so the client's command menu
	// offers them (the poller itself intercepts them post-policy). Best-effort:
	// a registration failure costs one scrubbed line, never the boot.
	void bot.api
		.setMyCommands([
			{ command: "new", description: "Start a fresh session" },
			{ command: "reset", description: "Start a fresh session" },
			{ command: "status", description: "Gateway status report" },
		])
		.catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			log(`command registration failed: ${scrub(message)}`);
		});

	bot.on("message", async (ctx) => {
		const message = ctx.message;
		const from = message.from;
		if (from === undefined) return;
		const senderId = String(from.id);
		let chatKind: "dm" | "group";
		if (message.chat.type === "private") {
			if (!config.dmAllowlist.includes(senderId)) return;
			chatKind = "dm";
		} else if (message.chat.type === "group" || message.chat.type === "supergroup") {
			const group = config.groups[String(message.chat.id)];
			if (group === undefined) return;
			const mentioned =
				mentionsBot(message.text, message.entities, ctx.me) ||
				mentionsBot(message.caption, message.caption_entities, ctx.me);
			if (group.requireMention && !mentioned) return;
			if (!group.allowFrom.includes(senderId)) return;
			chatKind = "group";
		} else {
			return;
		}

		const mediaBytes = cappedMediaBytes(message);
		if (mediaBytes !== undefined && mediaBytes > capBytes) {
			log(
				`media dropped: ${mediaBytes} bytes exceeds the ${mediaMaxMb} MB cap (chat ${message.chat.id})`,
			);
			return;
		}

		const text = message.text ?? message.caption;
		if (text === undefined || text === "") return;

		const source: TelegramInboundSource = {
			channel: "telegram",
			chatId: String(message.chat.id),
			chatKind,
			senderId,
			senderName: senderName(from),
		};
		if (message.message_thread_id !== undefined) source.topicId = String(message.message_thread_id);
		await onInbound({ text, source });
	});

	// Callback answers: our buttons serialize callback_data as
	// `<correlationId>:<value>`. An update that names no pending waiter of
	// ours (never ours, malformed, already aged out) or comes from a sender
	// the message policy's allowlists would reject is answered — so Telegram
	// stops rendering the progress spinner — and dropped: an answer that
	// resolves no waiter must not resolve one either. Validation here is
	// identity-only: the mention gate is message-noise policy, not sender
	// identity.
	bot.on("callback_query", (ctx) => {
		const query = ctx.callbackQuery;
		const answer = (): void => {
			void ctx.answerCallbackQuery().catch((error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				log(`callback answer failed: ${scrub(message)}`);
			});
		};
		const parsed = parseCallbackData(query.data);
		const chat = query.message?.chat;
		if (parsed === undefined || !callbackSenderAllowed(chat, String(query.from.id), config)) {
			answer();
			return;
		}
		const entry = pending.get(parsed.correlationId);
		if (entry === undefined) {
			answer();
			return;
		}
		pending.delete(parsed.correlationId);
		clearTimeout(entry.timer);
		entry.settle({ kind: "callback", value: parsed.value });
		answer();
	});

	const startPromise = bot
		.start({
			onStart: (me) => log(`polling started as @${me.username ?? me.id}`),
		})
		.catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			log(`polling stopped: ${scrub(message)}`);
		});

	return {
		inert: false,
		topics,
		callbacks,
		close: async () => {
			if (closed) return;
			closed = true;
			await bot.stop();
			await startPromise;
		},
	};
}
