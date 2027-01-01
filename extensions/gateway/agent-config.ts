/**
 * Writes the per-agent agent dir's config files at boot (the agent dir lives
 * at `{data}/agent/`, prepared at boot). Two files, both consumed by engine children the
 * gateway spawns with `PI_CODING_AGENT_DIR` pointed at that dir:
 *
 * - `mcp.json` — the engine's MCP server map (`{"mcpServers": {...}}`, shape
 *   per the engine's `docs/mcp.md` and `dist/extensions/mcp/config.js`). Built
 *   from the spec's `mcp[]` entries: a `command` entry maps to the engine's
 *   stdio shape (`command`/`args`/`env`), a `url` entry to the HTTP shape
 *   (`url`/`headers`), `timeout` passes through in seconds.
 * - `gateway-agent.json` — the session-side contract: memory roots (`docs`,
 *   `journal` under `{data}/workspace/`) and the approvals fields the
 *   gateway-agent and workspace-memory extensions read (`gatedTools`,
 *   `timeoutMs`, `topicEnv`).
 *
 * The engine also owns `<agent-dir>/settings.json`; this writer never touches
 * that file — the naming distinction is deliberate.
 *
 * Input is the raw parsed spec file, before the loader reconciles it: boot
 * runs the fail-closed loader (`spec.ts`) first, and the writer re-checks the
 * sections it consumes fail-loud rather than trusting shapes. Value policy:
 *
 * - `{data}` resolves to the agent data root (the agent dir's parent).
 * - `{env:NAME}` (the spec-side reference syntax) is rewritten to `${NAME}`,
 *   the engine's in-session reference syntax, and `${NAME}` passes through
 *   verbatim. Reference values are never resolved here — the engine resolves
 *   them in-session, so resolved secrets never reach disk. Every variable a
 *   reference names must be PRESENT in `process.env`; absence is a boot error
 *   naming the variable, presence only, never the value.
 * - `if_env`-guarded entries with any listed variable missing from
 *   `process.env` are dropped (inert, the loader's semantics — the loader
 *   already warns at boot; this check is the final authority).
 *
 * A spec without an `mcp` section writes no `mcp.json`. A spec without
 * `approvals` writes `gateway-agent.json` with empty approvals and the
 * default memory roots. After writing, the `mcp.json` on disk is re-read and
 * shape-checked against the engine's config rules (server names of letters,
 * digits, `_` and `-`, https urls except on loopback hosts, command entries
 * carrying a command plus an args array, headers and env objects of strings) —
 * a violation fails the boot.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJson } from "../fsutil.ts";

/** Raised for every agent-config failure; the message starts with the offending node's path. */
export class AgentConfigError extends Error {
	path: string;

	constructor(path: string, message: string) {
		super(`${path}: ${message}`);
		this.name = "AgentConfigError";
		this.path = path;
	}
}

/** One `mcp[]` entry as it appears in the raw spec file (pre-loader). */
export interface RawMcpEntry {
	name: string;
	command?: string;
	url?: string;
	args?: string[];
	env?: Record<string, string>;
	headers?: Record<string, string>;
	if_env?: string[];
	/** Per-request timeout in seconds. */
	timeout?: number;
}

/** The spec's `approvals` section as it appears in the raw spec file. */
export interface RawApprovals {
	gatedTools?: string[];
	timeoutMs?: number;
	topicEnv?: string;
	severity?: string;
}

/** The raw spec file sections the writer consumes. */
export interface RawAgentSpec {
	mcp?: RawMcpEntry[];
	approvals?: RawApprovals;
}

/** Engine stdio entry: what the engine reads for a `command` server. */
export interface EngineMcpStdioEntry {
	command: string;
	args: string[];
	env?: Record<string, string>;
	timeout?: number;
}

/** Engine HTTP entry: what the engine reads for a `url` server. */
export interface EngineMcpHttpEntry {
	url: string;
	headers?: Record<string, string>;
	timeout?: number;
}

export type EngineMcpEntry = EngineMcpStdioEntry | EngineMcpHttpEntry;

/** The `gateway-agent.json` payload: memory roots plus the approvals fields session-side consumers read. */
export interface GatewayAgentSettings {
	memory: { roots: { docs: string; journal: string } };
	approvals: { gatedTools: string[]; timeoutMs?: number; topicEnv?: string };
}

/** The two written files' shapes; `mcp` is absent when the spec carries no `mcp` section. */
export interface WrittenAgentConfig {
	mcp?: { mcpServers: Record<string, EngineMcpEntry> };
	settings: GatewayAgentSettings;
}

const ENV_REF_AT = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/;
const SPEC_ENV_AT = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}/;
const DATA_TOKEN = "{data}";
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];
/** The engine's server-name charset — tool names and namespaces are built from it. */
const SERVER_NAME = /^[A-Za-z0-9_-]+$/;

function fail(path: string, message: string): never {
	throw new AgentConfigError(path, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectString(value: unknown, path: string): string {
	if (typeof value !== "string") fail(path, "expected a string");
	return value;
}

function expectStringArray(value: unknown, path: string): string[] {
	if (!Array.isArray(value)) fail(path, "expected a JSON array of strings");
	return value.map((item, i) => expectString(item, `${path}[${i}]`));
}

function expectPositiveNumber(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		fail(path, "expected a positive number");
	}
	return value;
}

/** Whether the env variable is present — presence only, never the value. */
function requireEnv(name: string, path: string): void {
	if (process.env[name] === undefined) {
		fail(path, `environment variable ${name} is not set`);
	}
}

/**
 * Map one spec value to its engine-side form: `{data}` to the data root,
 * `{env:NAME}` to a `${NAME}` reference, `${NAME}` through verbatim — each
 * reference presence-checked against `process.env`. Any other brace content
 * is an error, so a value can never silently reach the engine unresolved.
 */
function mapValue(raw: string, path: string, dataRoot: string): string {
	let out = "";
	let i = 0;
	while (i < raw.length) {
		const rest = raw.slice(i);
		const engineRef = ENV_REF_AT.exec(rest);
		if (engineRef !== null) {
			const name = engineRef[1];
			if (name === undefined) fail(path, "malformed environment reference");
			requireEnv(name, path);
			out += engineRef[0];
			i += engineRef[0].length;
			continue;
		}
		const specRef = SPEC_ENV_AT.exec(rest);
		if (specRef !== null) {
			const name = specRef[1];
			if (name === undefined) fail(path, "malformed environment reference");
			requireEnv(name, path);
			out += `\${${name}}`;
			i += specRef[0].length;
			continue;
		}
		if (rest.startsWith(DATA_TOKEN)) {
			out += dataRoot;
			i += DATA_TOKEN.length;
			continue;
		}
		const ch = rest[0];
		if (ch === "{") {
			const close = raw.indexOf("}", i);
			const token = close === -1 ? rest : raw.slice(i, close + 1);
			fail(
				path,
				`unsupported token ${token} (expected {env:NAME}, {data}, or a \${NAME} reference)`,
			);
		}
		out += ch;
		i += 1;
	}
	return out;
}

function mapStringMap(value: unknown, path: string, dataRoot: string): Record<string, string> {
	if (!isRecord(value)) fail(path, "expected a JSON object with string values");
	const out: Record<string, string> = {};
	for (const [key, item] of Object.entries(value)) {
		out[key] = mapValue(expectString(item, `${path}.${key}`), `${path}.${key}`, dataRoot);
	}
	return out;
}

/** Map the spec's `mcp[]` entries to the engine's keyed server map, dropping guarded-out entries. */
function buildServers(entries: RawMcpEntry[], dataRoot: string): Record<string, EngineMcpEntry> {
	const servers: Record<string, EngineMcpEntry> = {};
	for (const [index, entry] of entries.entries()) {
		const path = `mcp[${index}]`;
		if (!isRecord(entry)) fail(path, "expected a JSON object");
		const name = expectString(entry["name"], `${path}.name`);
		if (name.length === 0) fail(`${path}.name`, "expected a non-empty string");
		if (!SERVER_NAME.test(name)) {
			fail(`${path}.name`, `invalid server name "${name}" (use letters, digits, "_" and "-")`);
		}
		const hasCommand = entry["command"] !== undefined;
		const hasUrl = entry["url"] !== undefined;
		if (hasCommand && hasUrl) {
			fail(path, "command and url are mutually exclusive (exactly one is required)");
		}
		if (!hasCommand && !hasUrl) fail(path, "command or url is required");
		const ifEnv =
			entry["if_env"] === undefined ? [] : expectStringArray(entry["if_env"], `${path}.if_env`);
		const missing = ifEnv.filter((guard) => process.env[guard] === undefined);
		if (missing.length > 0) continue;
		const timeout =
			entry["timeout"] === undefined
				? undefined
				: expectPositiveNumber(entry["timeout"], `${path}.timeout`);
		if (hasCommand) {
			const server: EngineMcpStdioEntry = {
				command: mapValue(
					expectString(entry["command"], `${path}.command`),
					`${path}.command`,
					dataRoot,
				),
				args: (entry["args"] === undefined
					? []
					: expectStringArray(entry["args"], `${path}.args`)
				).map((arg, j) => mapValue(arg, `${path}.args[${j}]`, dataRoot)),
			};
			if (entry["env"] !== undefined)
				server.env = mapStringMap(entry["env"], `${path}.env`, dataRoot);
			if (timeout !== undefined) server.timeout = timeout;
			servers[name] = server;
		} else {
			const server: EngineMcpHttpEntry = {
				url: mapValue(expectString(entry["url"], `${path}.url`), `${path}.url`, dataRoot),
			};
			if (entry["headers"] !== undefined) {
				server.headers = mapStringMap(entry["headers"], `${path}.headers`, dataRoot);
			}
			if (timeout !== undefined) server.timeout = timeout;
			servers[name] = server;
		}
	}
	return servers;
}

/** Build the `gateway-agent.json` payload: default memory roots plus the spec's approvals fields. */
function buildSettings(spec: RawAgentSpec, dataRoot: string): GatewayAgentSettings {
	const settings: GatewayAgentSettings = {
		memory: {
			roots: {
				docs: join(dataRoot, "workspace", "docs"),
				journal: join(dataRoot, "workspace", "journal"),
			},
		},
		approvals: { gatedTools: [] },
	};
	const approvals = spec.approvals;
	if (approvals !== undefined) {
		if (!isRecord(approvals)) fail("approvals", "expected a JSON object");
		const gatedTools = approvals["gatedTools"];
		if (gatedTools !== undefined) {
			if (!Array.isArray(gatedTools) || !gatedTools.every((item) => typeof item === "string")) {
				fail(
					"approvals.gatedTools",
					"expected an array of strings (guarded list entries are resolved by the spec loader; the writer consumes the plain form)",
				);
			}
			settings.approvals.gatedTools = [...gatedTools];
		}
		if (approvals["timeoutMs"] !== undefined) {
			settings.approvals.timeoutMs = expectPositiveNumber(
				approvals["timeoutMs"],
				"approvals.timeoutMs",
			);
		}
		const topicEnv = approvals["topicEnv"];
		if (topicEnv !== undefined) {
			const value = expectString(topicEnv, "approvals.topicEnv");
			if (value.length === 0) fail("approvals.topicEnv", "expected a non-empty string");
			settings.approvals.topicEnv = value;
		}
	}
	return settings;
}

/**
 * Shape-check the written `mcp.json` against the engine's config rules:
 * an object with an `mcpServers` object, server names of letters, digits,
 * `_` and `-` (the engine silently skips entries outside that charset),
 * command entries carrying a command plus an args array of strings, url
 * entries https except on loopback hosts, and headers/env objects of
 * strings. Fails the boot on violation.
 */
function shapeCheckWrittenMcpJson(file: string): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		throw new AgentConfigError(file, `written mcp.json does not re-read (${reason})`);
	}
	if (!isRecord(parsed) || !isRecord(parsed["mcpServers"])) {
		throw new AgentConfigError(file, `expected an object with an "mcpServers" object`);
	}
	for (const [name, entry] of Object.entries(parsed["mcpServers"])) {
		const path = `${file}: server "${name}"`;
		if (!SERVER_NAME.test(name)) {
			throw new AgentConfigError(path, `invalid server name (use letters, digits, "_" and "-")`);
		}
		if (!isRecord(entry)) throw new AgentConfigError(path, "expected a JSON object");
		const hasCommand = typeof entry["command"] === "string";
		const hasUrl = typeof entry["url"] === "string";
		if (hasCommand) {
			const args = entry["args"];
			if (!Array.isArray(args) || !args.every((item) => typeof item === "string")) {
				throw new AgentConfigError(path, "command entry needs an args array of strings");
			}
		} else if (hasUrl) {
			const urlValue = entry["url"];
			if (typeof urlValue !== "string") throw new AgentConfigError(path, "url must be a string");
			const url = urlValue;
			let hostname = "";
			let protocol = "";
			try {
				const parsedUrl = new URL(url);
				hostname = parsedUrl.hostname;
				protocol = parsedUrl.protocol;
			} catch {
				throw new AgentConfigError(path, `url "${url}" is not a valid URL`);
			}
			if (protocol !== "https:" && !(protocol === "http:" && LOOPBACK_HOSTS.includes(hostname))) {
				throw new AgentConfigError(path, `url "${url}" must use https unless the host is loopback`);
			}
		} else {
			throw new AgentConfigError(path, "needs command or url");
		}
		for (const key of ["headers", "env"] as const) {
			const value = entry[key];
			if (value === undefined) continue;
			if (!isRecord(value) || !Object.values(value).every((item) => typeof item === "string")) {
				throw new AgentConfigError(path, `${key} must be an object with string values`);
			}
		}
	}
}

/**
 * Write the agent dir's config files for one deployed agent and return the
 * two written payloads. `agentDir` is the per-agent agent dir prepared by
 * boot (`{data}/agent`); the data root is its parent. Fails closed before
 * anything is written on shape violations or missing referenced variables,
 * and after writing if `mcp.json` violates the engine's config rules.
 */
export function writeAgentConfig(spec: RawAgentSpec, agentDir: string): WrittenAgentConfig {
	const dataRoot = dirname(agentDir);
	const written: WrittenAgentConfig = { settings: buildSettings(spec, dataRoot) };
	writeJson(join(agentDir, "gateway-agent.json"), written.settings);
	if (spec.mcp !== undefined) {
		if (!Array.isArray(spec.mcp)) fail("mcp", "expected a JSON array");
		const payload: { mcpServers: Record<string, EngineMcpEntry> } = {
			mcpServers: buildServers(spec.mcp, dataRoot),
		};
		const file = join(agentDir, "mcp.json");
		writeJson(file, payload);
		shapeCheckWrittenMcpJson(file);
		written.mcp = payload;
	}
	return written;
}
