/**
 * Automation job parser for the gateway's per-agent automations directory.
 *
 * An automation job is one markdown file: a `--- ... ---` header naming the
 * job and its schedule, followed by the prompt body the agent runs when the
 * schedule fires. Parsing is strict and fail-closed — every violation throws
 * an `AutomationError` naming the file and the offending field:
 *
 * - The header keys are exactly `name`, `every`, `cron`, `deliver`,
 *   `topic-env`, `tools`, `model`, `trigger-script`. Unknown keys and
 *   repeated keys are errors (repeated keys are collected by the strict
 *   frontmatter mode instead of silently overwriting).
 * - Exactly one schedule is required: `every` (a duration like `15m`,
 *   `1h30m`, `0.25h` — minutes and hours, compounded in that order) or
 *   `cron` (a 5-field vixie expression, shape-checked here and validated
 *   through croner; no next-run computation). Setting both, or neither,
 *   is an error.
 * - `deliver` is exactly `announce` or `no-deliver`. `topic-env` names the
 *   environment variable carrying the announce thread; `tools` is a
 *   comma-separated tool allow-list; `model` is free text. All three are
 *   optional; a present-but-empty value is an error.
 * - `trigger-script` is rejected with an explicit unsupported error — the
 *   surface is not implemented here, and being silently ignored would arm
 *   a job that behaves differently from its file.
 * - The body is everything after the header, collapsed to one canonical
 *   line. `{{JOURNAL}}` and `{{DOCS}}` resolve to the workspace paths the
 *   caller provides, in a single pass (replacement text is never
 *   re-scanned); any other `{{TOKEN}}` is an error naming the token.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Cron } from "croner";
import { parseFrontmatterStrict } from "../frontmatter.ts";

/** The only header keys an automation job may carry. */
const HEADER_KEYS: ReadonlySet<string> = new Set([
	"name",
	"every",
	"cron",
	"deliver",
	"topic-env",
	"tools",
	"model",
	"trigger-script",
]);

const DELIVER_MODES: ReadonlySet<string> = new Set(["announce", "no-deliver"]);

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;

/** Contiguous duration tokens: integer or decimal amount, minutes or hours. */
const DURATION_TOKEN = /(\d+(?:\.\d+)?)(m|h)/g;

/** Cron fields count for the 5-field vixie shape (croner itself also accepts 6-field). */
const CRON_FIELD_COUNT = 5;

/** Any braced token; known tokens resolve, everything else is an error. */
const BODY_TOKEN = /\{\{\s*([^{}]+?)\s*\}\}/g;

export class AutomationError extends Error {
	file: string;
	field: string;

	constructor(file: string, field: string, message: string) {
		super(`${file}: ${field}: ${message}`);
		this.name = "AutomationError";
		this.file = file;
		this.field = field;
	}
}

export type AutomationSchedule =
	{ kind: "every"; everyMs: number } | { kind: "cron"; cron: string };

export interface AutomationJob {
	name: string;
	schedule: AutomationSchedule;
	deliver: "announce" | "no-deliver";
	/** Environment variable name carrying the announce thread; unset when the header omits `topic-env`. */
	topicEnv?: string;
	tools: string[];
	model?: string;
	/** Prompt body after the header, collapsed to one line with workspace tokens resolved. */
	body: string;
}

export interface ParseAutomationOptions {
	journalPath: string;
	docsPath: string;
	/** Label used in error messages; the directory parser passes the file name, inline text defaults to "automation". */
	fileName?: string;
}

/** Parse a duration like `15m`, `1h30m`, or `0.25h` into whole milliseconds; null when the value is not a positive duration. */
function parseEveryMs(value: string): number | null {
	let totalMs = 0;
	let pos = 0;
	for (const match of value.matchAll(DURATION_TOKEN)) {
		if ((match.index ?? 0) !== pos) return null;
		totalMs += Number(match[1]) * (match[2] === "h" ? MS_PER_HOUR : MS_PER_MINUTE);
		pos = (match.index ?? 0) + match[0].length;
	}
	if (pos === 0 || pos !== value.length || totalMs <= 0) return null;
	const rounded = Math.round(totalMs);
	if (rounded < 1) return null;
	return rounded;
}

function requireField(fields: Map<string, string>, file: string, key: string): string {
	const value = fields.get(key);
	if (value === undefined) throw new AutomationError(file, key, `missing header key "${key}"`);
	return value;
}

/** Parse one automation job's markdown text into a typed job; throws `AutomationError` naming the file and field on any violation. */
export function parseAutomation(raw: string, opts: ParseAutomationOptions): AutomationJob {
	const file = opts.fileName ?? "automation";
	const header = parseFrontmatterStrict(raw);
	if (!header)
		throw new AutomationError(file, "frontmatter", "automation job requires a --- header block");
	const firstDuplicate = header.duplicateKeys[0];
	if (firstDuplicate !== undefined) {
		const keys = header.duplicateKeys.map((key) => `"${key}"`).join(", ");
		throw new AutomationError(file, firstDuplicate, `duplicate header key(s): ${keys}`);
	}
	const fields = header.fields;
	for (const key of fields.keys()) {
		if (!HEADER_KEYS.has(key)) {
			throw new AutomationError(file, key, `unknown header key "${key}"`);
		}
	}
	if (fields.has("trigger-script")) {
		throw new AutomationError(file, "trigger-script", "trigger-script is not supported");
	}
	for (const [key, value] of fields) {
		if (value === "")
			throw new AutomationError(file, key, `header key "${key}" has an empty value`);
	}

	const name = requireField(fields, file, "name");

	const hasEvery = fields.has("every");
	const hasCron = fields.has("cron");
	if (hasEvery && hasCron) {
		throw new AutomationError(
			file,
			"every",
			`both "every" and "cron" are set — exactly one schedule is required`,
		);
	}
	if (!hasEvery && !hasCron) {
		throw new AutomationError(
			file,
			"every",
			`missing schedule — exactly one of "every" or "cron" is required`,
		);
	}
	let schedule: AutomationSchedule;
	if (hasEvery) {
		const everyValue = requireField(fields, file, "every");
		const everyMs = parseEveryMs(everyValue);
		if (everyMs === null) {
			throw new AutomationError(
				file,
				"every",
				`invalid duration "${everyValue}" — expected forms like 15m, 1h30m or 0.25h`,
			);
		}
		schedule = { kind: "every", everyMs };
	} else {
		const cronValue = requireField(fields, file, "cron");
		if (cronValue.split(/\s+/).length !== CRON_FIELD_COUNT) {
			throw new AutomationError(
				file,
				"cron",
				`invalid cron expression "${cronValue}" — expected 5 space-separated fields`,
			);
		}
		try {
			new Cron(cronValue, { catch: false });
		} catch (reason) {
			const detail = reason instanceof Error ? reason.message : String(reason);
			throw new AutomationError(file, "cron", `invalid cron expression "${cronValue}" (${detail})`);
		}
		schedule = { kind: "cron", cron: cronValue };
	}

	const deliverValue = requireField(fields, file, "deliver");
	if (!DELIVER_MODES.has(deliverValue)) {
		throw new AutomationError(
			file,
			"deliver",
			`invalid deliver mode "${deliverValue}" — expected announce or no-deliver`,
		);
	}
	const deliver = deliverValue as AutomationJob["deliver"];

	const topicEnv = fields.get("topic-env");
	const model = fields.get("model");
	const toolsValue = fields.get("tools");
	const tools =
		toolsValue === undefined
			? []
			: toolsValue
					.split(",")
					.map((part) => part.trim())
					.filter((part) => part !== "");
	if (toolsValue !== undefined && tools.length === 0) {
		throw new AutomationError(file, "tools", `no usable tool names in "${toolsValue}"`);
	}

	const collapsed = header.body.replace(/\s+/g, " ").trim();
	if (collapsed === "") throw new AutomationError(file, "body", "automation body is empty");
	const paths = new Map<string, string>([
		["JOURNAL", opts.journalPath],
		["DOCS", opts.docsPath],
	]);
	const body = collapsed.replace(BODY_TOKEN, (token, tokenName: string) => {
		const resolved = paths.get(tokenName);
		if (resolved === undefined) {
			throw new AutomationError(file, "body", `unknown body token "${token}"`);
		}
		return resolved;
	});

	return { name, schedule, deliver, topicEnv, tools, model, body };
}

export interface ParseAutomationsDirOptions {
	journalPath: string;
	docsPath: string;
}

/** Parse every top-level `.md` file in a directory as one automation job each; duplicate job names across files abort the load. */
export function parseAutomationsDir(
	dir: string,
	opts: ParseAutomationsDirOptions,
): { jobs: AutomationJob[] } {
	const jobs: AutomationJob[] = [];
	const namedIn = new Map<string, string>();
	const files = readdirSync(dir)
		.filter((entry) => entry.endsWith(".md"))
		.sort();
	for (const entry of files) {
		const raw = readFileSync(join(dir, entry), "utf8");
		const job = parseAutomation(raw, { ...opts, fileName: entry });
		const prior = namedIn.get(job.name);
		if (prior !== undefined) {
			throw new AutomationError(
				entry,
				"name",
				`duplicate automation name "${job.name}" (also defined in ${prior})`,
			);
		}
		namedIn.set(job.name, entry);
		jobs.push(job);
	}
	return { jobs };
}
