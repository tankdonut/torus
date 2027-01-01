/**
 * Fail-closed loader for the per-agent gateway spec file.
 *
 * The spec declares one deployed agent's boot differences: model wiring, the
 * chat channel, memory search, MCP servers, approvals, automations, and seed
 * content sources. Loading is strict and fail-closed:
 *
 * - Any unknown key at any nesting level aborts the load. Every error message
 *   starts with the JSON path of the offending node (`mcp[2].url: ...`);
 *   file-level failures (missing file, unparseable JSON) are prefixed with the
 *   file path instead.
 * - Every value string resolves two tokens in a single pass (replacement text
 *   is never re-scanned): `{env:NAME}` substitutes from the environment
 *   mapping the caller passes (missing NAME is an error naming it) and
 *   `{data}` substitutes the agent data root. Any other brace content, or an
 *   unclosed brace, is an error. Strings that name environment variables
 *   (`if_env` items, `apiKeyEnv`, `topicEnv`) and map keys are identifiers,
 *   not templates: they are validated but never token-resolved.
 * - `if_env`-guarded entries (mcp servers, list fields given as entry objects)
 *   resolve lazily: an unsatisfied guard leaves the entry inert — dropped from
 *   the loaded spec and reported in `warnings` — and its value tokens are never
 *   resolved. List entries additionally support `split_csv` (comma-split via
 *   the shared splitList; a configured CSV that yields nothing is an error
 *   naming the referenced env variable) and `merge` (union with the entry's
 *   stored list, stored order first).
 * - `channel.botToken` is the defined presence exception: a `{env:VAR}`
 *   reference to an unset variable yields a warning and an inert channel
 *   (`botToken: null`) so the gateway stays healthy without credentials.
 *   Every other unguarded missing environment variable is a hard error.
 *
 * Secret values never appear in errors or warnings — only variable names.
 */

import { readFileSync } from "node:fs";
import { splitList } from "../fsutil.ts";

/** The only specVersion this loader understands; anything else is rejected before any other check. */
const SPEC_VERSION_SUPPORTED = 1;

const SINGLE_ENV_TOKEN = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** Settled streaming defaults; `resolveStreamingConfig` copies from here. */
const STREAMING_DEFAULTS: ResolvedStreaming = {
	mode: "off",
	labels: ["Working"],
	maxLines: 8,
	maxLineChars: 120,
	toolProgress: false,
};

const ROOT_KEYS: readonly string[] = [
	"specVersion",
	"agent",
	"model",
	"channel",
	"memory",
	"mcp",
	"approvals",
	"automations",
	"seed",
];
const AGENT_KEYS: readonly string[] = ["name"];
const MODEL_KEYS: readonly string[] = ["primary", "fallbacks", "compatible"];
const COMPATIBLE_KEYS: readonly string[] = ["name", "baseUrl", "apiKeyEnv"];
const CHANNEL_KEYS: readonly string[] = [
	"botToken",
	"dmAllowlist",
	"groups",
	"topics",
	"mediaMaxMb",
	"streaming",
];
const GROUP_KEYS: readonly string[] = ["requireMention", "allowFrom"];
const TOPIC_KEYS: readonly string[] = ["topicEnv"];
const STREAMING_KEYS: readonly string[] = ["mode", "progress"];
const STREAMING_PROGRESS_KEYS: readonly string[] = [
	"label",
	"labels",
	"maxLines",
	"maxLineChars",
	"toolProgress",
];
const MEMORY_KEYS: readonly string[] = ["search"];
const SEARCH_KEYS: readonly string[] = ["enabled", "extraPaths"];
const MCP_KEYS: readonly string[] = [
	"name",
	"command",
	"url",
	"args",
	"env",
	"headers",
	"if_env",
	"timeout",
];
const APPROVALS_KEYS: readonly string[] = ["gatedTools", "timeoutMs", "topicEnv", "severity"];
const AUTOMATIONS_KEYS: readonly string[] = ["dir", "model", "defaultTools"];
const SEED_KEYS: readonly string[] = ["workspace", "skills", "docs"];
const LIST_ENTRY_KEYS: readonly string[] = ["value", "if_env", "split_csv", "merge", "stored"];

/** Raised for every spec validation failure; the message always starts with the offending node's JSON path. */
export class SpecError extends Error {
	path: string;

	constructor(path: string, message: string) {
		super(`${path}: ${message}`);
		this.name = "SpecError";
		this.path = path;
	}
}

/** One compatible-endpoint model source (OpenAI-compatible `baseUrl`, credential named by `apiKeyEnv`). */
export interface ModelCompatibleEndpoint {
	name: string;
	baseUrl: string;
	apiKeyEnv: string;
}

export interface ModelSpec {
	primary: string;
	fallbacks: string[];
	compatible: ModelCompatibleEndpoint[];
}

export interface ChannelGroupSpec {
	requireMention: boolean;
	allowFrom: string[];
}

export interface ChannelTopicSpec {
	topicEnv: string;
}

/** `channel.streaming.progress`: presentation knobs for progress streaming. */
export interface StreamingProgressSpec {
	/** A single label, `false` to hide the label, or unset for the label pool. */
	label?: string | false;
	/** Label pool used when `label` is unset; the default pool is `["Working"]`. */
	labels?: string[];
	/** Maximum rendered progress lines. */
	maxLines?: number;
	/** Maximum characters per rendered progress line. */
	maxLineChars?: number;
	/** Whether tool activity surfaces in the progress stream. */
	toolProgress?: boolean;
}

/** `channel.streaming`: progress streaming config; `mode` defaults to "off". */
export interface StreamingSpec {
	mode?: "off" | "progress";
	progress?: StreamingProgressSpec;
}

export interface ChannelSpec {
	/** Resolved token, or `null` when the channel is inert (no credentials configured or the referenced env variable is unset). */
	botToken: string | null;
	dmAllowlist: string[];
	groups: Record<string, ChannelGroupSpec>;
	topics: Record<string, ChannelTopicSpec>;
	mediaMaxMb?: number;
	/** Present only when the spec declares it; defaults settle through `resolveStreamingConfig`. */
	streaming?: StreamingSpec;
}

/** Streaming config with every default settled; the shape session-side consumers read. */
export interface ResolvedStreaming {
	mode: "off" | "progress";
	/** The label pool; an empty pool hides the label (the renderer decides how). */
	labels: string[];
	maxLines: number;
	maxLineChars: number;
	toolProgress: boolean;
}

export interface MemorySearchSpec {
	enabled: boolean;
	extraPaths: string[];
}

export interface MemorySpec {
	search?: MemorySearchSpec;
}

export interface McpEntrySpec {
	name: string;
	command?: string;
	url?: string;
	args: string[];
	env: Record<string, string>;
	headers: Record<string, string>;
	timeout?: number;
}

export interface ApprovalsSpec {
	gatedTools: string[];
	timeoutMs?: number;
	topicEnv?: string;
	severity?: string;
}

export interface AutomationsSpec {
	dir?: string;
	model?: string;
	defaultTools: string[];
}

export interface SeedSpec {
	workspace?: string;
	skills: string[];
	docs: string[];
}

export interface AgentSpec {
	specVersion: number;
	agent: { name: string };
	model: ModelSpec;
	channel?: ChannelSpec;
	memory?: MemorySpec;
	mcp: McpEntrySpec[];
	approvals?: ApprovalsSpec;
	automations?: AutomationsSpec;
	seed?: SeedSpec;
}

export interface LoadAgentSpecOptions {
	/** The agent data root every `{data}` token resolves to. */
	data: string;
	/**
	 * The environment `{env:NAME}` tokens and `if_env` guards resolve against.
	 * Defaults to a snapshot of `process.env`.
	 */
	env?: Record<string, string | undefined>;
}

export interface LoadedAgentSpec {
	spec: AgentSpec;
	/** Inert guarded entries and other non-fatal reconciliation notices; never carries resolved secret values. */
	warnings: string[];
}

interface LoadCtx {
	data: string;
	env: Record<string, string>;
	resolve(raw: string, path: string): string;
}

function fail(path: string, message: string): never {
	throw new SpecError(path, message);
}

function childPath(path: string, key: string): string {
	return path === "" ? key : `${path}.${key}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectObject(
	value: unknown,
	path: string,
	allowed: readonly string[] | null,
): Record<string, unknown> {
	if (!isObject(value)) fail(path, "expected a JSON object");
	if (allowed !== null) {
		for (const key of Object.keys(value)) {
			if (!allowed.includes(key)) {
				fail(childPath(path, key), `unknown key "${key}" (expected one of ${allowed.join(", ")})`);
			}
		}
	}
	return value;
}

function expectArray(value: unknown, path: string): unknown[] {
	if (!Array.isArray(value)) fail(path, "expected a JSON array");
	return value;
}

function expectString(value: unknown, path: string, opts?: { nonEmpty?: boolean }): string {
	if (typeof value !== "string") fail(path, "expected a string");
	if (opts?.nonEmpty === true && value.length === 0) fail(path, "expected a non-empty string");
	return value;
}

function expectBool(value: unknown, path: string): boolean {
	if (typeof value !== "boolean") fail(path, "expected a boolean");
	return value;
}

function expectNumber(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "expected a number");
	return value;
}

function expectPositiveNumber(value: unknown, path: string): number {
	const num = expectNumber(value, path);
	if (num <= 0) fail(path, "expected a positive number");
	return num;
}

function expectPositiveInteger(value: unknown, path: string): number {
	const num = expectNumber(value, path);
	if (!Number.isInteger(num) || num <= 0) fail(path, "expected a positive integer");
	return num;
}

function expectStringArray(value: unknown, path: string, opts?: { nonEmpty?: boolean }): string[] {
	return expectArray(value, path).map((item, i) => expectString(item, `${path}[${i}]`, opts));
}

function expectStringMap(value: unknown, path: string): Record<string, string> {
	const obj = expectObject(value, path, null);
	for (const [key, item] of Object.entries(obj)) {
		if (typeof item !== "string") fail(`${path}.${key}`, "expected a string");
	}
	return obj as Record<string, string>;
}

function snapshotProcessEnv(): Record<string, string | undefined> {
	return { ...process.env };
}

function cleanEnv(source: Record<string, string | undefined>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (value !== undefined) out[key] = value;
	}
	return out;
}

/**
 * Single-pass token resolution: `{env:NAME}` from the env mapping, `{data}`
 * from the data root. Replacement text is never re-scanned; any other brace
 * content, or an unclosed brace, is an error.
 */
function resolveString(
	raw: string,
	data: string,
	env: Record<string, string>,
	path: string,
): string {
	let out = "";
	let i = 0;
	for (;;) {
		const open = raw.indexOf("{", i);
		if (open === -1) return `${out}${raw.slice(i)}`;
		out += raw.slice(i, open);
		const close = raw.indexOf("}", open + 1);
		if (close === -1) fail(path, `unclosed brace in ${JSON.stringify(raw)}`);
		const token = raw.slice(open, close + 1);
		const envMatch = SINGLE_ENV_TOKEN.exec(token);
		const envName = envMatch?.[1];
		if (envName !== undefined) {
			const value = env[envName];
			if (value === undefined) fail(path, `environment variable ${envName} is not set`);
			out += value;
		} else if (token === "{data}") {
			out += data;
		} else {
			fail(path, `unknown template token ${token} (expected {env:NAME} or {data})`);
		}
		i = close + 1;
	}
}

/** Env variable names referenced by `{env:NAME}` tokens in a raw string. */
function envNamesIn(raw: string): string[] {
	const names: string[] = [];
	for (const match of raw.matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
		const name = match[1];
		if (name !== undefined) names.push(name);
	}
	return names;
}

function unionLists(stored: string[], items: string[]): string[] {
	const out = [...stored];
	for (const item of items) {
		if (!out.includes(item)) out.push(item);
	}
	return out;
}

/**
 * A list-typed field accepts a plain JSON array of strings (each item
 * token-resolved eagerly) or an entry object `{value, if_env?, split_csv?,
 * merge?, stored?}`: the entry's items come from `value` (split via splitList
 * under `split_csv`), an unsatisfied `if_env` guard leaves the entry inert
 * (field falls back to the stored list, warning emitted), and `merge` unions
 * the entry's items with the stored list instead of replacing it.
 */
function resolveListField(
	value: unknown,
	path: string,
	ctx: LoadCtx,
	warnings: string[],
): string[] {
	if (Array.isArray(value)) {
		return value.map((item, i) =>
			ctx.resolve(expectString(item, `${path}[${i}]`), `${path}[${i}]`),
		);
	}
	const obj = expectObject(value, path, LIST_ENTRY_KEYS);
	const stored =
		obj["stored"] === undefined
			? []
			: expectStringArray(obj["stored"], `${path}.stored`).map((item, i) =>
					ctx.resolve(item, `${path}.stored[${i}]`),
				);
	const ifEnv =
		obj["if_env"] === undefined
			? []
			: expectStringArray(obj["if_env"], `${path}.if_env`, { nonEmpty: true });
	const missing = ifEnv.filter((name) => ctx.env[name] === undefined);
	if (missing.length > 0) {
		warnings.push(`${path}: inert: if_env unsatisfied (missing ${missing.join(", ")})`);
		return stored;
	}
	const splitCsv =
		obj["split_csv"] === undefined ? false : expectBool(obj["split_csv"], `${path}.split_csv`);
	const merge = obj["merge"] === undefined ? false : expectBool(obj["merge"], `${path}.merge`);
	const rawValue = obj["value"];
	let items: string[];
	if (splitCsv) {
		const raw = expectString(rawValue, `${path}.value`);
		const resolved = ctx.resolve(raw, `${path}.value`);
		items = splitList(resolved);
		if (items.length === 0) {
			const names = envNamesIn(raw);
			const hint = names.length > 0 ? ` (environment variable ${names.join(", ")})` : "";
			fail(`${path}.value`, `split_csv produced no non-empty items${hint}`);
		}
	} else if (typeof rawValue === "string") {
		items = [ctx.resolve(rawValue, `${path}.value`)];
	} else if (Array.isArray(rawValue)) {
		items = rawValue.map((item, i) =>
			ctx.resolve(expectString(item, `${path}.value[${i}]`), `${path}.value[${i}]`),
		);
	} else {
		fail(`${path}.value`, "expected a string or an array of strings");
	}
	return merge ? unionLists(stored, items) : items;
}

function requireSection(
	root: Record<string, unknown>,
	key: string,
	allowed: readonly string[],
): Record<string, unknown> {
	const value = root[key];
	if (value === undefined) fail(key, "required section is missing");
	return expectObject(value, key, allowed);
}

function resolveCompatible(value: unknown, ctx: LoadCtx): ModelCompatibleEndpoint[] {
	return expectArray(value, "model.compatible").map((item, i) => {
		const path = `model.compatible[${i}]`;
		const obj = expectObject(item, path, COMPATIBLE_KEYS);
		return {
			name: expectString(obj["name"], `${path}.name`, { nonEmpty: true }),
			baseUrl: ctx.resolve(
				expectString(obj["baseUrl"], `${path}.baseUrl`, { nonEmpty: true }),
				`${path}.baseUrl`,
			),
			apiKeyEnv: expectString(obj["apiKeyEnv"], `${path}.apiKeyEnv`, { nonEmpty: true }),
		};
	});
}

function resolveModel(root: Record<string, unknown>, ctx: LoadCtx, warnings: string[]): ModelSpec {
	const obj = requireSection(root, "model", MODEL_KEYS);
	const model: ModelSpec = {
		primary: ctx.resolve(
			expectString(obj["primary"], "model.primary", { nonEmpty: true }),
			"model.primary",
		),
		fallbacks:
			obj["fallbacks"] === undefined
				? []
				: resolveListField(obj["fallbacks"], "model.fallbacks", ctx, warnings),
		compatible: obj["compatible"] === undefined ? [] : resolveCompatible(obj["compatible"], ctx),
	};
	return model;
}

/**
 * `channel.botToken` is the defined presence exception: absent, or a single
 * `{env:VAR}` reference to an unset variable, yields a warning and an inert
 * channel (`botToken: null`) instead of a boot error. Any other string
 * resolves strictly.
 */
function resolveBotToken(
	obj: Record<string, unknown>,
	ctx: LoadCtx,
	warnings: string[],
): string | null {
	const raw = obj["botToken"];
	if (raw === undefined) {
		warnings.push("channel.botToken: not configured; channel inert");
		return null;
	}
	const token = expectString(raw, "channel.botToken");
	const envName = SINGLE_ENV_TOKEN.exec(token)?.[1];
	if (envName !== undefined && ctx.env[envName] === undefined) {
		warnings.push(`channel.botToken: environment variable ${envName} is not set; channel inert`);
		return null;
	}
	return ctx.resolve(token, "channel.botToken");
}

function resolveChannel(value: unknown, ctx: LoadCtx, warnings: string[]): ChannelSpec {
	const obj = expectObject(value, "channel", CHANNEL_KEYS);
	const channel: ChannelSpec = {
		botToken: resolveBotToken(obj, ctx, warnings),
		dmAllowlist:
			obj["dmAllowlist"] === undefined
				? []
				: resolveListField(obj["dmAllowlist"], "channel.dmAllowlist", ctx, warnings),
		groups: {},
		topics: {},
	};
	if (obj["groups"] !== undefined) {
		for (const [id, entry] of Object.entries(expectObject(obj["groups"], "channel.groups", null))) {
			const path = `channel.groups.${id}`;
			const group = expectObject(entry, path, GROUP_KEYS);
			channel.groups[id] = {
				requireMention: expectBool(group["requireMention"], `${path}.requireMention`),
				allowFrom:
					group["allowFrom"] === undefined
						? []
						: resolveListField(group["allowFrom"], `${path}.allowFrom`, ctx, warnings),
			};
		}
	}
	if (obj["topics"] !== undefined) {
		for (const [name, entry] of Object.entries(
			expectObject(obj["topics"], "channel.topics", null),
		)) {
			const path = `channel.topics.${name}`;
			channel.topics[name] = {
				topicEnv: expectString(
					expectObject(entry, path, TOPIC_KEYS)["topicEnv"],
					`${path}.topicEnv`,
					{ nonEmpty: true },
				),
			};
		}
	}
	if (obj["mediaMaxMb"] !== undefined) {
		channel.mediaMaxMb = expectPositiveNumber(obj["mediaMaxMb"], "channel.mediaMaxMb");
	}
	if (obj["streaming"] !== undefined) {
		channel.streaming = resolveStreaming(obj["streaming"], ctx);
	}
	return channel;
}

function resolveStreaming(value: unknown, ctx: LoadCtx): StreamingSpec {
	const obj = expectObject(value, "channel.streaming", STREAMING_KEYS);
	const streaming: StreamingSpec = {};
	if (obj["mode"] !== undefined) {
		const mode = expectString(obj["mode"], "channel.streaming.mode", { nonEmpty: true });
		if (mode !== "off" && mode !== "progress") {
			fail("channel.streaming.mode", `unknown mode "${mode}" (expected "off" or "progress")`);
		}
		streaming.mode = mode;
	}
	if (obj["progress"] !== undefined) {
		const progress = expectObject(
			obj["progress"],
			"channel.streaming.progress",
			STREAMING_PROGRESS_KEYS,
		);
		const out: StreamingProgressSpec = {};
		if (progress["label"] !== undefined) {
			const label = progress["label"];
			if (label === false) {
				out.label = false;
			} else if (typeof label === "string") {
				out.label = ctx.resolve(
					expectString(label, "channel.streaming.progress.label", { nonEmpty: true }),
					"channel.streaming.progress.label",
				);
			} else {
				fail("channel.streaming.progress.label", "expected a string or false");
			}
		}
		if (progress["labels"] !== undefined) {
			out.labels = expectStringArray(progress["labels"], "channel.streaming.progress.labels", {
				nonEmpty: true,
			}).map((item, i) => ctx.resolve(item, `channel.streaming.progress.labels[${i}]`));
		}
		if (progress["maxLines"] !== undefined) {
			out.maxLines = expectPositiveInteger(
				progress["maxLines"],
				"channel.streaming.progress.maxLines",
			);
		}
		if (progress["maxLineChars"] !== undefined) {
			out.maxLineChars = expectPositiveInteger(
				progress["maxLineChars"],
				"channel.streaming.progress.maxLineChars",
			);
		}
		if (progress["toolProgress"] !== undefined) {
			out.toolProgress = expectBool(
				progress["toolProgress"],
				"channel.streaming.progress.toolProgress",
			);
		}
		streaming.progress = out;
	}
	return streaming;
}

/**
 * Resolve a loaded channel's streaming config with every default settled:
 * `mode` defaults to "off", so a spec without a streaming section (or without
 * a channel) resolves exactly as before; a string `label` pins a one-label
 * pool, `label: false` resolves an empty pool (the renderer decides how to
 * hide the label), and `labels` overrides the default pool only when `label`
 * is unset.
 */
export function resolveStreamingConfig(channel: ChannelSpec | undefined): ResolvedStreaming {
	const resolved: ResolvedStreaming = {
		...STREAMING_DEFAULTS,
		labels: [...STREAMING_DEFAULTS.labels],
	};
	const streaming = channel?.streaming;
	if (streaming === undefined) return resolved;
	if (streaming.mode !== undefined) resolved.mode = streaming.mode;
	const progress = streaming.progress;
	if (progress === undefined) return resolved;
	if (progress.label === false) {
		resolved.labels = [];
	} else if (typeof progress.label === "string") {
		resolved.labels = [progress.label];
	} else if (progress.labels !== undefined) {
		resolved.labels = [...progress.labels];
	}
	if (progress.maxLines !== undefined) resolved.maxLines = progress.maxLines;
	if (progress.maxLineChars !== undefined) resolved.maxLineChars = progress.maxLineChars;
	if (progress.toolProgress !== undefined) resolved.toolProgress = progress.toolProgress;
	return resolved;
}

function resolveMemory(value: unknown, ctx: LoadCtx, warnings: string[]): MemorySpec {
	const obj = expectObject(value, "memory", MEMORY_KEYS);
	const memory: MemorySpec = {};
	if (obj["search"] !== undefined) {
		const search = expectObject(obj["search"], "memory.search", SEARCH_KEYS);
		memory.search = {
			enabled: expectBool(search["enabled"], "memory.search.enabled"),
			extraPaths:
				search["extraPaths"] === undefined
					? []
					: resolveListField(search["extraPaths"], "memory.search.extraPaths", ctx, warnings),
		};
	}
	return memory;
}

function resolveMcp(value: unknown, ctx: LoadCtx, warnings: string[]): McpEntrySpec[] {
	return expectArray(value, "mcp").flatMap((item, i) => {
		const path = `mcp[${i}]`;
		const obj = expectObject(item, path, MCP_KEYS);
		const name = expectString(obj["name"], `${path}.name`, { nonEmpty: true });
		const hasCommand = obj["command"] !== undefined;
		const hasUrl = obj["url"] !== undefined;
		if (hasCommand && hasUrl)
			fail(path, "command and url are mutually exclusive (exactly one is required)");
		if (!hasCommand && !hasUrl) fail(path, "command or url is required");
		const ifEnv =
			obj["if_env"] === undefined
				? []
				: expectStringArray(obj["if_env"], `${path}.if_env`, { nonEmpty: true });
		const rawCommand = hasCommand ? expectString(obj["command"], `${path}.command`) : undefined;
		const rawUrl = hasUrl ? expectString(obj["url"], `${path}.url`) : undefined;
		const rawArgs = obj["args"] === undefined ? [] : expectStringArray(obj["args"], `${path}.args`);
		const rawEnv = obj["env"] === undefined ? {} : expectStringMap(obj["env"], `${path}.env`);
		const rawHeaders =
			obj["headers"] === undefined ? {} : expectStringMap(obj["headers"], `${path}.headers`);
		const timeout =
			obj["timeout"] === undefined
				? undefined
				: expectPositiveNumber(obj["timeout"], `${path}.timeout`);
		const missing = ifEnv.filter((guard) => ctx.env[guard] === undefined);
		if (missing.length > 0) {
			warnings.push(`${path} (${name}): inert: if_env unsatisfied (missing ${missing.join(", ")})`);
			return [];
		}
		const entry: McpEntrySpec = {
			name,
			args: rawArgs.map((arg, j) => ctx.resolve(arg, `${path}.args[${j}]`)),
			env: {},
			headers: {},
		};
		if (rawCommand !== undefined) entry.command = ctx.resolve(rawCommand, `${path}.command`);
		if (rawUrl !== undefined) entry.url = ctx.resolve(rawUrl, `${path}.url`);
		for (const [key, item] of Object.entries(rawEnv))
			entry.env[key] = ctx.resolve(item, `${path}.env.${key}`);
		for (const [key, item] of Object.entries(rawHeaders))
			entry.headers[key] = ctx.resolve(item, `${path}.headers.${key}`);
		if (timeout !== undefined) entry.timeout = timeout;
		return [entry];
	});
}

function resolveApprovals(value: unknown, ctx: LoadCtx, warnings: string[]): ApprovalsSpec {
	const obj = expectObject(value, "approvals", APPROVALS_KEYS);
	const approvals: ApprovalsSpec = {
		gatedTools:
			obj["gatedTools"] === undefined
				? []
				: resolveListField(obj["gatedTools"], "approvals.gatedTools", ctx, warnings),
	};
	if (obj["timeoutMs"] !== undefined)
		approvals.timeoutMs = expectPositiveNumber(obj["timeoutMs"], "approvals.timeoutMs");
	if (obj["topicEnv"] !== undefined) {
		approvals.topicEnv = expectString(obj["topicEnv"], "approvals.topicEnv", { nonEmpty: true });
	}
	if (obj["severity"] !== undefined) {
		approvals.severity = expectString(obj["severity"], "approvals.severity", { nonEmpty: true });
	}
	return approvals;
}

function resolveAutomations(value: unknown, ctx: LoadCtx, warnings: string[]): AutomationsSpec {
	const obj = expectObject(value, "automations", AUTOMATIONS_KEYS);
	const automations: AutomationsSpec = {
		defaultTools:
			obj["defaultTools"] === undefined
				? []
				: resolveListField(obj["defaultTools"], "automations.defaultTools", ctx, warnings),
	};
	if (obj["dir"] !== undefined) {
		automations.dir = ctx.resolve(
			expectString(obj["dir"], "automations.dir", { nonEmpty: true }),
			"automations.dir",
		);
	}
	if (obj["model"] !== undefined) {
		automations.model = ctx.resolve(
			expectString(obj["model"], "automations.model", { nonEmpty: true }),
			"automations.model",
		);
	}
	return automations;
}

function resolveSeed(value: unknown, ctx: LoadCtx, warnings: string[]): SeedSpec {
	const obj = expectObject(value, "seed", SEED_KEYS);
	const seed: SeedSpec = {
		skills:
			obj["skills"] === undefined
				? []
				: resolveListField(obj["skills"], "seed.skills", ctx, warnings),
		docs:
			obj["docs"] === undefined ? [] : resolveListField(obj["docs"], "seed.docs", ctx, warnings),
	};
	if (obj["workspace"] !== undefined) {
		seed.workspace = ctx.resolve(
			expectString(obj["workspace"], "seed.workspace", { nonEmpty: true }),
			"seed.workspace",
		);
	}
	return seed;
}

/**
 * Load and validate the per-agent spec file at `specPath`, resolving tokens
 * against `{data, env}`. Fails closed: unknown keys, bad shapes, unresolved
 * tokens, and unguarded missing env variables throw `SpecError` whose message
 * starts with the offending node's JSON path. Non-fatal findings (inert
 * guarded entries, an inert channel) come back in `warnings`.
 */
export function loadAgentSpec(specPath: string, options: LoadAgentSpecOptions): LoadedAgentSpec {
	const warnings: string[] = [];
	const env = cleanEnv(options.env ?? snapshotProcessEnv());
	const data = options.data;
	const ctx: LoadCtx = {
		data,
		env,
		resolve: (raw, path) => resolveString(raw, data, env, path),
	};

	let root: unknown;
	try {
		root = JSON.parse(readFileSync(specPath, "utf8")) as unknown;
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		throw new SpecError(specPath, `cannot read or parse spec file (${reason})`);
	}
	if (!isObject(root)) throw new SpecError(specPath, "spec root must be a JSON object");

	// specVersion is rejected before any other check, even when other keys are invalid too.
	if (root["specVersion"] === undefined) fail("specVersion", "required (expected 1)");
	const version = expectNumber(root["specVersion"], "specVersion");
	if (version !== SPEC_VERSION_SUPPORTED) {
		fail("specVersion", `unsupported specVersion ${version} (expected ${SPEC_VERSION_SUPPORTED})`);
	}

	const rootObj = expectObject(root, "", ROOT_KEYS);

	const agentObj = requireSection(rootObj, "agent", AGENT_KEYS);
	const agent: AgentSpec["agent"] = {
		name: expectString(agentObj["name"], "agent.name", { nonEmpty: true }),
	};
	const model = resolveModel(rootObj, ctx, warnings);
	const mcp = rootObj["mcp"] === undefined ? [] : resolveMcp(rootObj["mcp"], ctx, warnings);

	const spec: AgentSpec = {
		specVersion: version,
		agent,
		model,
		mcp,
	};
	if (rootObj["channel"] !== undefined)
		spec.channel = resolveChannel(rootObj["channel"], ctx, warnings);
	if (rootObj["memory"] !== undefined)
		spec.memory = resolveMemory(rootObj["memory"], ctx, warnings);
	if (rootObj["approvals"] !== undefined)
		spec.approvals = resolveApprovals(rootObj["approvals"], ctx, warnings);
	if (rootObj["automations"] !== undefined)
		spec.automations = resolveAutomations(rootObj["automations"], ctx, warnings);
	if (rootObj["seed"] !== undefined) spec.seed = resolveSeed(rootObj["seed"], ctx, warnings);

	return { spec, warnings };
}
