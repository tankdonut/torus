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
 * handler logs middleware failures without stopping the loop).
 *
 * No log line ever carries the bot token: error text is scrubbed against it
 * before logging (grammY additionally redacts tokens in API errors unless
 * `sensitiveLogs` is enabled, which it never is here).
 */

import { Bot, type BotError } from "grammy";
import type { Message, MessageEntity, User } from "grammy/types";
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

/** Handle returned by `startTelegram`; `close()` is idempotent and settles polling. */
export interface TelegramHandle {
	/** True when no credentials are configured: nothing was constructed and nothing polls. */
	inert: boolean;
	/** Topic targets resolved at start (topic name → numeric topic id); inert targets are omitted. */
	topics: Record<string, string>;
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
	if (token === null || token === "") {
		log("channel inert: no bot token configured (gateway stays healthy)");
		return { inert: true, topics, close: async () => {} };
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
		close: async () => {
			if (closed) return;
			closed = true;
			await bot.stop();
			await startPromise;
		},
	};
}
