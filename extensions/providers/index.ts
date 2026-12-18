/**
 * torus — GLM provider routing.
 *
 * The chain providers are all BUILT IN to stock pi: `zai`, `opencode-go`, and
 * `radius` are engine KnownProviders, so torus registers none of them.
 * Authenticate via pi's `/login zai`, `/login opencode-go`, and `/login radius`,
 * via their env vars (ZAI_API_KEY, OPENCODE_API_KEY, RADIUS_API_KEY), or via a
 * models.json `apiKey`. Chain resolution checks
 * credential PRESENCE across those sources (never reading values) so a
 * credential-less provider's chain entries drop instead of burning a failed
 * attempt per delegation; the request itself is still the engine's job.
 *
 * The chains config is the unified config's `chains` section: tiers plus a
 * `providers` map of compatible-endpoint registrations — local
 * Ollama/LM Studio, OpenRouter, anything speaking an API the engine
 * already supports. Each providers entry becomes one pi.registerProvider call
 * in registerProviders(), and its models are chain-addressable as
 * `<provider-name>/<model-id>`. pi's KnownProvider ids have no ollama/lmstudio
 * entries, so this registration IS the mechanism for local endpoints.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { isContextOverflow, type KnownApi } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	getAgentDir,
	type ProviderConfig,
	type ProviderModelConfig,
	readStoredCredential,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { configFilePath, readSection, type SectionSource } from "../config/loader.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

/**
 * Built-in chains, ordered by model first: the same model on another
 * provider comes before a weaker one. Radius legs sit last for their model
 * because they spend Radius credit (a membership or pay-as-you-go), so a
 * chain reaches them only when the subscription legs have failed.
 */
export const MODEL_CHAINS = {
	primary: [
		"zai/glm-5.4",
		"opencode-go/glm-5.4",
		"radius/glm-5.4",
		"zai/glm-5.3-flash",
		"opencode-go/glm-5.3-flash",
		"radius/glm-5.3-flash",
	],
	fast: ["zai/glm-5.3-flash", "opencode-go/glm-5.3-flash", "radius/glm-5.3-flash"],
} as const satisfies Record<string, readonly string[]>;

export type ChainTier = keyof typeof MODEL_CHAINS;

/**
 * Resolve the chains section from the unified config: a present section is
 * the whole chains config (tiers, providers, concurrency — never merged
 * with the built-ins); an absent section leaves the built-in defaults.
 * Read every call — files are tiny and edits apply without a restart.
 */
function chainsSection(): {
	value: Record<string, unknown> | undefined;
	source: SectionSource;
	warning?: string;
} {
	return readSection("chains");
}

/**
 * Origin label for warnings: where a resolved chains section came from.
 * The default tier carries no section to warn about, so its label names
 * the built-ins it serves.
 */
function chainsOrigin(source: SectionSource): string {
	return source === "config" ? configFilePath() : "the built-in chains";
}

/**
 * One tier lookup over a resolved chains section: a tier counts only when it
 * is a non-empty array of non-empty model ids; absent, empty, or malformed
 * tiers yield undefined and fall back to that tier's default (mixed validity
 * is fine). Tiers not in MODEL_CHAINS are ignored. Malformed tiers warn naming
 * `origin`, where the section came from.
 */
function tierChain(
	tiers: Record<string, unknown> | undefined,
	tier: ChainTier,
	origin: string,
): readonly string[] | undefined {
	if (tiers === undefined) return undefined;
	const candidate = tiers[tier];
	if (candidate === undefined) return undefined;
	if (
		Array.isArray(candidate) &&
		candidate.length > 0 &&
		candidate.every((entry) => typeof entry === "string" && entry.trim().length > 0)
	) {
		return candidate;
	}
	console.error(
		`torus: ${origin}: tier "${tier}" must be a non-empty array of model ids — using the built-in ${tier} chain`,
	);
	return undefined;
}

/**
 * Effective chain for a tier: a valid chains-section entry wins, else the
 * built-in default. One read plus at most one warning per call (malformed
 * config or malformed tier) — the same per-call cost model as before.
 */
export function modelChain(tier: ChainTier): readonly string[] {
	const { value, source, warning } = chainsSection();
	if (warning !== undefined) console.error(`torus: ${warning}`);
	return tierChain(value, tier, chainsOrigin(source)) ?? MODEL_CHAINS[tier];
}

/** API ids the pinned engine's `KnownApi` union admits (pi-ai types.d.ts). */
const SUPPORTED_APIS: readonly KnownApi[] = [
	"openai-completions",
	"openai-responses",
	"azure-openai-responses",
	"openai-codex-responses",
	"anthropic-messages",
	"mistral-conversations",
	"bedrock-converse-stream",
	"google-generative-ai",
	"google-vertex",
	"pi-messages",
];

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

/** A validated `providers` entry from the chains section, ready for pi.registerProvider. */
export interface ChainProviderRegistration {
	name: string;
	config: ProviderConfig;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Map one chains-section model entry to a full chat model config. Optional
 * fields
 * the engine already knows (contextWindow, maxTokens, reasoning, input) pass
 * through; defaults mirror the engine's own bare-entry normalization
 * (provider-composer): text-only input, no reasoning, zero cost, 128k context,
 * 16k output. Unknown extra fields are ignored.
 */
function chainModelConfig(raw: unknown): ProviderModelConfig | null {
	if (typeof raw !== "object" || raw === null) return null;
	const entry = raw as Record<string, unknown>;
	const id = nonEmptyString(entry["id"]);
	if (id === undefined) return null;
	const input = Array.isArray(entry["input"])
		? entry["input"].filter((v): v is "text" | "image" => v === "text" || v === "image")
		: [];
	return {
		id,
		name: nonEmptyString(entry["name"]) ?? id,
		reasoning: entry["reasoning"] === true,
		input: input.length > 0 ? input : ["text"],
		cost: ZERO_COST,
		contextWindow: positiveNumber(entry["contextWindow"]) ?? 128_000,
		maxTokens: positiveNumber(entry["maxTokens"]) ?? 16_384,
	};
}

/**
 * Validated `providers` map from the resolved chains section (the unified
 * config's `chains`): every good entry maps to one pi.registerProvider
 * call, every bad one to a warning naming the provider. Silent by design —
 * callers decide whether warnings reach stderr — and a broken entry never
 * fails the section: the rest still registers and the built-in chains hold.
 */
function chainProviderRegistrations(
	section: Record<string, unknown> | undefined,
	origin: string,
): {
	valid: ChainProviderRegistration[];
	warnings: string[];
} {
	if (section === undefined) return { valid: [], warnings: [] };
	const raw = section["providers"];
	if (raw === undefined) return { valid: [], warnings: [] };
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return {
			valid: [],
			warnings: [
				`torus: ${origin}: "providers" must be an object mapping names to endpoint entries — ignored`,
			],
		};
	}
	const valid: ChainProviderRegistration[] = [];
	const warnings: string[] = [];
	for (const [name, entry] of Object.entries(raw)) {
		const skip = (reason: string) =>
			warnings.push(`torus: ${origin}: provider "${name}" ${reason} — SKIPPED`);
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			skip("must be an object with baseUrl, api, and models");
			continue;
		}
		const fields = entry as Record<string, unknown>;
		const baseUrl = nonEmptyString(fields["baseUrl"]);
		if (baseUrl === undefined) {
			skip('"baseUrl" must be a non-empty string');
			continue;
		}
		const api = fields["api"];
		if (typeof api !== "string" || !SUPPORTED_APIS.includes(api as KnownApi)) {
			skip(`"api" must be one of: ${SUPPORTED_APIS.join(", ")}`);
			continue;
		}
		const rawModels = fields["models"];
		if (!Array.isArray(rawModels) || rawModels.length === 0) {
			skip('"models" must be a non-empty array');
			continue;
		}
		const models: ProviderModelConfig[] = [];
		let badModel = false;
		for (const rawModel of rawModels) {
			const model = chainModelConfig(rawModel);
			if (model === null) {
				badModel = true;
				break;
			}
			models.push(model);
		}
		if (badModel) {
			skip('every "models" entry must be an object with a non-empty string "id"');
			continue;
		}
		const apiKey = fields["apiKey"];
		if (apiKey !== undefined && nonEmptyString(apiKey) === undefined) {
			skip(
				'"apiKey" must be a non-empty string (env refs like "$OPENROUTER_API_KEY" expand at request time)',
			);
			continue;
		}
		valid.push({
			name,
			config: {
				baseUrl,
				api,
				// The engine requires some auth method on every provider; a keyless
				// local endpoint gets a dummy literal instead — the same trick as the
				// engine's own models.json Ollama example ("apiKey": "ollama"), which
				// the server ignores.
				apiKey: nonEmptyString(apiKey) ?? name,
				models,
			},
		});
	}
	return { valid, warnings };
}

/** Default model for spawned team members: head of the fast chain. */
export const DEFAULT_MEMBER_MODEL = MODEL_CHAINS.fast[0];

/**
 * Built-in per-model delegation caps: how many torus runs may target one
 * model in parallel before the provider's account-level concurrent-session
 * limit starts rejecting requests. Provenance: Z.ai publishes no official
 * numbers (its rate-limits docs page redirects to the account console; the
 * caps are per-account, per-model, in-flight request counts, tier-dependent
 * and dynamically adjusted), so these mirror widely reported GLM Coding
 * Plan figures — roughly 5 concurrent sessions on glm-5.4 versus far more
 * on the flash tier. They are scheduling hints for delegation sizing, not a
 * request rate limiter; override per model via the chains section's
 * `concurrency` map to match your account tier.
 */
export const MODEL_CONCURRENCY_DEFAULTS: Readonly<Record<string, number>> = {
	"zai/glm-5.4": 5,
	"zai/glm-5.3-flash": 50,
};

/**
 * Effective per-model caps: MODEL_CONCURRENCY_DEFAULTS overlaid with the
 * chains section's `concurrency` map (`{"provider/model": <positive number>}`),
 * per model — a config entry wins for its model, defaults fill the rest
 * (the same mixed-validity model as tiers). A value that is not an object,
 * or an entry that is not a positive finite number, warns naming `origin`
 * and is ignored per model, never failing the section. Read every call,
 * like modelChain, so edits apply without a restart.
 */
export function modelConcurrencyMap(): Record<string, number> {
	const caps: Record<string, number> = { ...MODEL_CONCURRENCY_DEFAULTS };
	const { value, source } = chainsSection();
	const origin = chainsOrigin(source);
	const raw = value === undefined ? undefined : value["concurrency"];
	if (raw === undefined) return caps;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		console.error(
			`torus: ${origin}: "concurrency" must be an object mapping model ids to positive numbers — ignored`,
		);
		return caps;
	}
	for (const [model, entry] of Object.entries(raw)) {
		const cap = positiveNumber(entry);
		if (cap === undefined) {
			console.error(
				`torus: ${origin}: concurrency cap for "${model}" must be a positive number — ignored`,
			);
			continue;
		}
		caps[model] = cap;
	}
	return caps;
}

/**
 * Parallel-run cap for one model: the chains section's `concurrency` entry
 * when present, else the built-in default, else undefined (no known cap —
 * the model is treated as unconstrained).
 */
export function modelConcurrency(model: string): number | undefined {
	return modelConcurrencyMap()[model];
}

/**
 * Injectable credential sources for hasCredential() and the availability
 * filter's built-in gate: absent fields fall through to the engine's own
 * resolution (real env, real auth.json, real models.json). A test/ops seam —
 * production callers pass nothing.
 */
export interface CredentialSourceOpts {
	authPath?: string;
	modelsPath?: string;
	env?: Record<string, string | undefined>;
}

/**
 * Env var NAMES that provide a credential for each built-in chain provider,
 * mirroring the engine's own env-key map at the pinned version. Names only —
 * no credential value is ever read, logged, or stored here.
 */
export const BUILTIN_PROVIDER_ENV_KEYS: Readonly<Record<string, string>> = {
	zai: "ZAI_API_KEY",
	"opencode-go": "OPENCODE_API_KEY",
	radius: "RADIUS_API_KEY",
};

/**
 * Credential-presence check for one provider: true when ANY source answers.
 *   - env: a configured env-var NAME for the provider holds a non-empty value
 *     (the value itself is never read past that emptiness test),
 *   - auth.json: the engine's one-off reader reports a stored credential
 *     (the Credential object is discarded untouched),
 *   - models.json: the provider entry carries a non-empty `apiKey` string
 *     (a literal "$NAME" or "!command" counts — it is NOT resolved here;
 *     the engine expands it at request time).
 * Every source is wrapped: a missing or unreadable file is "not configured",
 * never an error. Presence-only by design; no credential value is logged.
 */
export function hasCredential(provider: string, opts: CredentialSourceOpts = {}): boolean {
	const envKey = BUILTIN_PROVIDER_ENV_KEYS[provider];
	if (envKey !== undefined) {
		const value = opts.env?.[envKey] ?? process.env[envKey];
		if (typeof value === "string" && value.length > 0) return true;
	}
	try {
		// readStoredCredential defaults authPath to the engine agent dir's
		// auth.json when undefined — the same resolution the engine itself uses.
		if (readStoredCredential(provider, opts.authPath) !== undefined) return true;
	} catch {
		// Unreadable auth store is "not configured", not an error.
	}
	try {
		const modelsPath = opts.modelsPath ?? path.join(getAgentDir(), "models.json");
		const raw = JSON.parse(readFileSync(modelsPath, "utf8")) as Record<string, unknown>;
		const providers = raw["providers"];
		if (typeof providers !== "object" || providers === null) return false;
		const entry = (providers as Record<string, unknown>)[provider];
		if (typeof entry !== "object" || entry === null) return false;
		const apiKey = (entry as Record<string, unknown>)["apiKey"];
		return typeof apiKey === "string" && apiKey.trim().length > 0;
	} catch {
		return false;
	}
}

/**
 * Providers whose models chains may resolve to: the engine's built-in chain
 * providers (the keys of BUILTIN_PROVIDER_ENV_KEYS; credential-gated: present
 * only when some credential source answers — env var, auth.json, or a
 * models.json `apiKey`), and every validly-declared provider from the
 * resolved chains section (declared = available; their auth is
 * endpoint-specific and not introspectable generically, so no presence gate
 * applies to them).
 */
export function providerAvailabilities(
	credentialOpts?: CredentialSourceOpts,
): Record<string, boolean> {
	const available: Record<string, boolean> = {};
	for (const id of Object.keys(BUILTIN_PROVIDER_ENV_KEYS)) {
		available[id] = hasCredential(id, credentialOpts);
	}
	const { value, source } = chainsSection();
	for (const { name } of chainProviderRegistrations(value, chainsOrigin(source)).valid) {
		available[name] = true;
	}
	return available;
}

/**
 * Session-scoped no-work cooldown: model id → epoch-ms until which the model
 * is skipped at chain resolution. Per-process and in-memory by design — one
 * engine session's bad patch must not outlive it, and a restart clears it.
 * Any chain consumer that watches a model produce no work or fail to answer
 * marks it here, so every later chain resolution starts below the dead head
 * instead of paying a failed attempt on it all over again.
 */
const FAILURE_MEMO_TTL_MS = 300_000;
/** model id → epoch ms when it was last judged no-work. */
const failureMemo = new Map<string, number>();

/** Mark a model no-work for the cooldown window (test seam: inject `now`). */
export function markModelFailed(model: string, now: number = Date.now()): void {
	failureMemo.set(model, now);
}

/** Whether the model is inside the no-work cooldown window (test seam: inject `now`). */
export function isModelMemoFailed(model: string, now: number = Date.now()): boolean {
	const markedAt = failureMemo.get(model);
	if (markedAt === undefined) return false;
	if (now >= markedAt + FAILURE_MEMO_TTL_MS) {
		failureMemo.delete(model);
		return false;
	}
	return true;
}

/** Clears the cooldown map (tests only). */
export function resetFailureMemoForTesting(): void {
	failureMemo.clear();
}

// --- Main-session chain walker -------------------------------------------
//
// The delegation walk (roster) respawns a fresh engine per chain candidate,
// but the main session is one long-lived engine process: pi's auto-retry
// re-hits the SAME model and, once it gives up, the error just lands in the
// transcript. This walker gives the session the same down-chain behavior:
// when a run settles on an engine-signaled model-error turn, the session
// moves to the next credentialed chain candidate and re-runs the request
// through the agent_before_settle boundary, with the failed attempt omitted
// from model context (pi's own retry path omits it identically).

/** A failed model turn awaiting the walker's decision (the last error wins). */
interface FailedTurn {
	/** Persisted entry id of the errored assistant message — the context_edit target. */
	entryId: string;
	/** The errored assistant message (stopReason "error"). */
	message: TurnEndEvent["message"] & { role: "assistant" };
}

let pendingFailedTurn: FailedTurn | null = null;

/** Clears walker state (tests only). */
export function resetChainWalkerForTesting(): void {
	pendingFailedTurn = null;
}

/**
 * Locate the current model on a chain: the primary tier when it lists the
 * model, else the fast tier. Undefined when the model is outside both — the
 * session is then running a model the user picked outside torus's chains,
 * and a failure there stays the engine's own business.
 */
function walkChainFor(modelId: string): { chain: string[]; index: number } | undefined {
	const primary = resolveModels("primary");
	const index = primary.indexOf(modelId);
	if (index >= 0) return { chain: primary, index };
	const fast = resolveModels("fast");
	const fastIndex = fast.indexOf(modelId);
	if (fastIndex >= 0) return { chain: fast, index: fastIndex };
	return undefined;
}

export function registerChainWalker(pi: ExtensionAPI): void {
	pi.on("session_start", () => {
		pendingFailedTurn = null;
	});

	pi.on("turn_end", (event) => {
		const message = event.message;
		pendingFailedTurn =
			event.outcome === "error" && message.role === "assistant"
				? { entryId: event.messageEntryId, message }
				: null;
	});

	pi.on("agent_before_settle", async (_event, ctx) => {
		const failed = pendingFailedTurn;
		pendingFailedTurn = null;
		if (!failed) return;
		const current = ctx.model;
		if (!current) return;
		const modelId = `${current.provider}/${current.id}`;
		const located = walkChainFor(modelId);
		if (located === undefined) return;
		// Context overflow is compaction recovery's job, not the chain's:
		// another model changes nothing about an oversized context.
		if (isContextOverflow(failed.message, current.contextWindow)) return;
		for (const next of located.chain.slice(located.index + 1)) {
			const slash = next.indexOf("/");
			const model = ctx.modelRegistry.find(next.slice(0, slash), next.slice(slash + 1));
			// A credentialed entry can still be absent from the registry: Radius
			// serves each account its own catalog, so an organization can disable
			// a model the chain lists. Skip such an entry for the next leg.
			if (!model) continue;
			// A false setModel means the target has no configured auth — leave the
			// error visible instead of continuing on a model that cannot answer.
			if (!(await pi.setModel(model))) return;
			// Share the no-work memo: children and every other chain consumer skip
			// this model for the cooldown window, exactly like a rejected attempt.
			markModelFailed(modelId);
			ctx.ui.notify(`↻ ${modelId} produced no work — falling back to ${next}`, "warning");
			return {
				entries: [
					// Drop the failed attempt from model context so the boundary
					// continuation is runnable and the next model re-runs the turn
					// fresh (the raw error message stays in session history).
					{ type: "context_edit", targetId: failed.entryId, replacement: null },
				],
				continue: true,
			};
		}
	});
}

/** Chain candidates whose provider passes the availability filter (no memo applied). */
function availabilityFilteredChain(
	chain: ChainTier,
	credentialOpts?: CredentialSourceOpts,
): string[] {
	const available = providerAvailabilities(credentialOpts);
	return modelChain(chain).filter((model) => {
		const provider = model.split("/")[0];
		return (
			provider !== undefined &&
			provider in available &&
			available[provider as keyof typeof available]
		);
	});
}

/**
 * Availability-filtered chain minus models inside the no-work cooldown.
 * If the memo drops EVERYTHING, the availability-only list survives —
 * attempting a possibly-dead head beats having no model at all.
 */
function memoFilteredChain(chain: ChainTier, credentialOpts?: CredentialSourceOpts): string[] {
	const available = availabilityFilteredChain(chain, credentialOpts);
	const cooled = available.filter((model) => !isModelMemoFailed(model));
	return cooled.length > 0 ? cooled : available;
}

/**
 * Effective chain for resolution: provider-availability filter, then the
 * session's no-work cooldown. This is THE chain-model helper — every
 * surface that picks a chain model (delegations, team members, ambient
 * titling, chat classification) resolves through it, so a model judged
 * dead by one consumer is skipped by all of them for the cooldown window.
 * `credentialOpts` is a test seam forwarding to the built-in providers'
 * credential gate; production callers pass nothing.
 */
export function resolveModels(chain: ChainTier, credentialOpts?: CredentialSourceOpts): string[] {
	return memoFilteredChain(chain, credentialOpts);
}

/** Model ids a delegation may run on right now: credentialed chain candidates not in the no-work cooldown. */
export function availableModels(): string[] {
	return [...new Set([...resolveModels("primary"), ...resolveModels("fast")])];
}

/** Union of both chains under the availability filter only (no cooldown). */
function declaredAvailableModels(): string[] {
	return [
		...new Set([...availabilityFilteredChain("primary"), ...availabilityFilteredChain("fast")]),
	];
}

/**
 * Resolve a per-run model override: "primary"/"fast" name a chain (resolved
 * to its first credentialed candidate outside the no-work cooldown, falling
 * back to the plain head when the cooldown covers the whole chain); anything
 * else must be an exact id among the credentialed providers' models —
 * validated WITHOUT the cooldown, because naming a model explicitly is a
 * deliberate bypass of it. Returns the concrete id, or undefined when
 * nothing matches.
 */
export function resolveRequestedModel(requested: string): string | undefined {
	if (requested === "primary" || requested === "fast") return memoFilteredChain(requested)[0];
	return declaredAvailableModels().includes(requested) ? requested : undefined;
}

export function registerProviders(pi: ExtensionAPI): void {
	// Only the section-level warning (a malformed config.json) surfaces, once
	// at startup.
	const { value, source, warning } = chainsSection();
	if (warning !== undefined) console.error(`torus: ${warning}`);
	const origin = chainsOrigin(source);
	// One startup notice per credential-less built-in: the gate would silently
	// filter its chain entries otherwise. Presence-only — the line names the
	// provider and the env var, never any credential content.
	for (const id of Object.keys(BUILTIN_PROVIDER_ENV_KEYS)) {
		if (!hasCredential(id)) {
			console.error(
				`[torus: chains] no credential for ${id} — its chain entries are filtered out (set ${BUILTIN_PROVIDER_ENV_KEYS[id]} or run /login ${id})`,
			);
		}
	}
	const { valid, warnings } = chainProviderRegistrations(value, origin);
	for (const entry of warnings) console.error(entry);
	for (const { name, config } of valid) {
		try {
			// Registering can still throw (engine-side validation, colliding with a
			// built-in provider's shape) — one bad entry must never take the harness down.
			pi.registerProvider(name, config);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.error(
				`torus: ${origin}: provider "${name}" rejected by the engine (${reason}) — SKIPPED`,
			);
		}
	}
}

export default function providersExtension(pi: ExtensionAPI): void {
	if (!gateExtension("providers", PLATFORM_SUPPORT)) return;
	registerProviders(pi);
	registerChainWalker(pi);
}
