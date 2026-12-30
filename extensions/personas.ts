/**
 * torus — agent-definition parsing, promoted out of the roster entry so the
 * prompts and team entries resolve agents and persona models without importing
 * a manifest entry.
 *
 * The `agents/*.md` frontmatter parser, the loaded roster, and the persona →
 * model resolution live here; the roster entry imports this module back for
 * its delegation paths.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { acpAgents } from "./acp/index.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { splitList } from "./fsutil.ts";
import {
	availableModels,
	BUILTIN_PROVIDER_ENV_KEYS,
	type ChainTier,
	flashActive,
	modelConcurrencyMap,
	providerAvailabilities,
	resolveModels,
	resolveRequestedModel,
} from "./models/index.ts";
import { AGENT_NAME_RE, repoRoot } from "./registry.ts";

export interface AgentDef {
	name: string;
	description: string;
	chain: ChainTier;
	mode?: "child" | "session";
	promptFile?: string;
	promptBody?: string;
	tools?: string[];
	commandAliases?: string[];
	model?: string;
	sandbox?: "ro" | "full";
}

const AGENTS_DIR = path.join(repoRoot(), "agents");

export function parseAgentFile(fileName: string, raw: string): AgentDef | null {
	const parsed = parseFrontmatter(raw);
	if (!parsed) return null;
	const fields = parsed.fields;
	const description = fields.get("description");
	if (!description) return null;
	const tools = splitList(fields.get("tools"));
	const aliases = splitList(fields.get("aliases"));
	const explicitModel = fields.get("model")?.trim();
	const name = fields.get("name") ?? path.basename(fileName, ".md");
	if (!AGENT_NAME_RE.test(name)) return null;
	const sandboxValue = fields.get("sandbox");
	let sandbox: "ro" | "full" | undefined;
	if (sandboxValue === "ro" || sandboxValue === "full") {
		sandbox = sandboxValue;
	} else if (sandboxValue) {
		console.error(
			`torus: ${fileName}: dropping unknown sandbox value "${sandboxValue}" (expected ro|full)`,
		);
	}
	return {
		name,
		description,
		chain: fields.get("chain") === "fast" ? "fast" : "primary",
		mode: fields.get("mode") === "session" ? "session" : "child",
		promptFile: fileName,
		promptBody: parsed.body,
		tools: tools.length > 0 ? tools : undefined,
		commandAliases: aliases.length > 0 ? aliases : undefined,
		model: explicitModel && explicitModel.length > 0 ? explicitModel : undefined,
		sandbox,
	};
}

export function loadAgents(): AgentDef[] {
	const defs: AgentDef[] = [];
	for (const fileName of readdirSync(AGENTS_DIR)
		.filter((f) => f.endsWith(".md"))
		.sort()) {
		const parsed = parseAgentFile(fileName, readFileSync(path.join(AGENTS_DIR, fileName), "utf8"));
		if (parsed) defs.push(parsed);
	}
	return defs;
}

export const AGENTS: AgentDef[] = loadAgents();

export function personaModel(name: string): string | null {
	const agent = AGENTS.find((a) => a.name === name);
	if (!agent) return null;
	return agent.model ?? resolveModels(agent.chain)[0] ?? null;
}

export const ENV_CONVENTION = [
	"Env: $TORUS_STATE_DIR is this project's torus state root (plans/, work/ ledgers, delegation logs); children inherit it pinned to the dispatching project; never hand-derive ~/.torus/state/--…-- keys, copy the $TORUS_STATE_DIR/… spelling tool output shows.",
	"Scratch: durable files (clones, artifacts that must survive a reboot) go under $TORUS_SCRATCH_DIR/<agent>/ (unique suffix for anything a sibling run might also create); ephemeral temp uses mktemp/$TMPDIR.",
].join("\n");

/**
 * Static information-hygiene policy appended to every torus session's system
 * prompt — the session persona (prompts extension), delegated children
 * (systemPromptFor), and team members (team-protocol) — so the rule rides
 * every spawn surface from one source. Kept compact: every session pays for
 * it, and the delegation-overhead bench tracks its cost.
 */
export const INFO_HYGIENE =
	"[torus information hygiene] Nothing that leaves this session — code, docs, " +
	"configs, commits, issue text, published artifacts — may contain identifying " +
	"information, personal data, or secrets: usernames, real home-directory " +
	"paths, hostnames, IPs, MAC addresses, hardware or serial IDs, account " +
	"identifiers; names, emails, or phone numbers that are not already public; " +
	"API keys, tokens, passwords, private keys. Use repository-relative paths, " +
	"~, or placeholders (<user>, example.org); load credentials from the " +
	"environment or a secret store, never inline them; review staged files by " +
	"explicit path, never whole-directory adds; scrub identifying and sensitive " +
	"strings before anything is committed or published.";

/** Agents available for delegation (every roster agent that is not a session persona). */
export const DELEGATABLE: AgentDef[] = AGENTS.filter((a) => a.mode !== "session");

export function firstDelegatable(name: string): AgentDef | undefined {
	return DELEGATABLE.find((a) => a.name === name);
}

function resolveModel(chain: ChainTier): string | undefined {
	return resolveModels(chain)[0];
}

/**
 * The model a planned delegation run would start on: explicit override, else
 * the agent's frontmatter pin when credentialed, else its chain head — the
 * same first-model resolution runDelegation performs.
 */
export function plannedRunModel(agentName: string, requested?: string): string | undefined {
	const trimmed = requested?.trim();
	if (trimmed) return resolveRequestedModel(trimmed);
	const agent = DELEGATABLE.find((a) => a.name === agentName);
	if (!agent) return undefined;
	if (agent.model && availableModels().includes(agent.model)) return agent.model;
	return resolveModel(agent.chain);
}
/**
 * Dispatch honesty: warn when a task text names a tool the target child will
 * not have. A dispatch that promises a tool the persona's allowlist withholds
 * makes the child improvise the tool's output format (a reviewer hand-writing
 * ledger JSONL produced rows missing required fields). The candidate universe
 * is derived from the roster itself — the union of every persona's tools
 * entries — so the check tracks the agent files with no static tool list to
 * drift; wildcard entries (`mcp__server__*`) are skip-listed as candidates and
 * honored as coverage, and names no persona grants are skipped because those
 * fail loudly at the child anyway (unknown tool).
 */
export function dispatchToolWarning(agentName: string, task: string): string | undefined {
	const agent = firstDelegatable(agentName);
	const allowlist = agent?.tools;
	if (!allowlist) return undefined;
	const granted = (name: string): boolean =>
		allowlist.some((entry) =>
			entry.endsWith("*") ? name.startsWith(entry.slice(0, -1)) : entry === name,
		);
	const known = new Set<string>();
	for (const other of loadAgents()) {
		for (const tool of other.tools ?? []) {
			if (!tool.includes("*")) known.add(tool);
		}
	}
	const mentioned: { name: string; context: string }[] = [];
	for (const name of known) {
		if (granted(name)) continue;
		const match = new RegExp(`(^|[^\\w])${name}([^\\w]|$)`).exec(task);
		if (!match) continue;
		const context = task
			.slice(
				Math.max(0, match.index - 24),
				Math.min(task.length, match.index + match[0].length + 24),
			)
			.replace(/\s+/g, " ")
			.trim();
		mentioned.push({ name, context });
	}
	if (mentioned.length === 0) return undefined;
	return `warning: the task text names ${mentioned
		.map((m) => `"${m.name}" (matched: "${m.context}")`)
		.join(
			", ",
		)} but the ${agent.name} persona's tool allowlist does not include them — this child cannot call them and will improvise instead. Dispatch a persona that has them, land the artifact from the child's returned text yourself, or reword the task.`;
}
export function rosterText(): string {
	const available = providerAvailabilities();
	const providers = `providers: ${Object.keys(BUILTIN_PROVIDER_ENV_KEYS)
		.map((id) => `${id}=${available[id]}`)
		.join(" ")}`;
	const agents = DELEGATABLE.map((agent) => {
		const model = resolveModel(agent.chain) ?? "NO-CREDENTIALED-MODEL";
		return `${agent.name}: ${agent.description} [chain=${agent.chain} -> ${model}]`;
	});
	const lines = [providers, ...agents];
	const caps = availableModels()
		.map((model) => `${model}=${modelConcurrencyMap()[model] ?? "uncapped"}`)
		.join(", ");
	lines.push(`concurrency caps (max parallel runs per model, provider account-level): ${caps}`);
	if (flashActive()) {
		lines.push(
			"flash mode: the primary tier resolves as the fast tier (torus --flash or TORUS_FLASH=1); an exact id outside the fast chain is rejected, and every session starts on the fast chain head",
		);
	}
	const acp = Object.keys(acpAgents()).sort();
	if (acp.length > 0) lines.push(`acp agents (external, own models): ${acp.join(", ")}`);
	return lines.join("\n");
}
