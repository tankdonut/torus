/**
 * models.json resolution for one deployed agent's boot.
 *
 * `resolveModels` turns the loaded spec's `model` section into the
 * models.json the engine reads from the per-agent agent dir
 * (`{data}/agent/models.json`, surfaced to engine children through
 * `PI_CODING_AGENT_DIR`) and writes it with the shared atomic
 * `writeJson`. The shape matches the engine's models.json file format:
 * a top-level `providers` record whose entries carry `baseUrl`, `apiKey`,
 * `api`, and a `models` list of `{ id }` entries.
 *
 * Mapping rule (documented contract between the spec and the engine's
 * reference format): a model id references the compatible endpoint whose
 * `name` equals the id's prefix before the first `/`, matched exactly
 * (`litellm/glm-5.3-flash` → compatible entry `litellm`). The engine
 * resolves `provider/id` the same way — it splits the reference at the
 * first `/` after the provider prefix — so the provider entry's `models`
 * list carries the id portion after that prefix, in primary-then-fallback
 * order with duplicates collapsed to their first occurrence. An id with
 * no `/`, an empty id portion, or a prefix that names no compatible entry
 * is an error naming the id.
 *
 * Each compatible entry becomes one provider entry: `baseUrl` verbatim,
 * `apiKey` as the engine's environment-reference form (`$NAME` — the
 * engine interpolates it at request time; a resolved credential value is
 * never written), and `api` fixed to `openai-completions`. Entries are
 * written in spec order even when no model id references them.
 *
 * Credential gating follows the models extension's presence-only pattern
 * (env names checked for non-empty values, values never read past that
 * test): every declared `apiKeyEnv` must be set at boot or the resolution
 * aborts — a declared auth env missing at boot is a fail-loud spec error.
 */

import path from "node:path";
import { writeJson } from "../fsutil.ts";
import { type AgentSpec, SpecError } from "./spec.ts";

/** The only API family the compatible-endpoint contract speaks. */
const COMPATIBLE_API = "openai-completions";

/** Schema URL the engine's docs show on models.json files. */
const MODELS_SCHEMA_URL = "https://pi.dev/schemas/models.schema.json";

/** Env-variable identifiers are `$NAME`-interpolable; anything else could not be expanded by the engine. */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** One model entry in a provider's models list. */
export interface ModelsJsonModel {
	id: string;
}

/** One compatible-endpoint provider entry as the engine's models.json format expects it. */
export interface ModelsJsonProvider {
	baseUrl: string;
	apiKey: string;
	api: string;
	models: ModelsJsonModel[];
}

/** The written models.json file shape. */
export interface ModelsJson {
	$schema: string;
	providers: Record<string, ModelsJsonProvider>;
}

export interface ResolveModelsOptions {
	/** The per-agent agent dir (`{data}/agent`); models.json is written directly inside it. */
	agentDir: string;
	/**
	 * The environment the credential-presence check consults. Defaults to a
	 * snapshot of `process.env`.
	 */
	env?: Record<string, string | undefined>;
}

function cleanEnv(source: Record<string, string | undefined>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (value !== undefined) out[key] = value;
	}
	return out;
}

function snapshotProcessEnv(): Record<string, string | undefined> {
	return { ...process.env };
}

/**
 * Gate one compatible entry's declared credential: `apiKeyEnv` must be a
 * valid `$NAME`-interpolable identifier and must name a set, non-empty
 * environment variable. Errors name the variable, never its value.
 */
function gateCredential(apiKeyEnv: string, env: Record<string, string>, path: string): void {
	if (!ENV_NAME_PATTERN.test(apiKeyEnv)) {
		throw new SpecError(path, `invalid environment variable name ${JSON.stringify(apiKeyEnv)}`);
	}
	const value = env[apiKeyEnv];
	if (value === undefined || value.length === 0) {
		throw new SpecError(path, `environment variable ${apiKeyEnv} is not set`);
	}
}

/**
 * Split a model id into the compatible-endpoint name it references and the
 * bare model id that entry's models list carries.
 */
function splitModelId(
	id: string,
	compatibleNames: ReadonlySet<string>,
	path: string,
): { provider: string; modelId: string } {
	const slash = id.indexOf("/");
	if (slash === -1) {
		throw new SpecError(path, `model id ${JSON.stringify(id)} has no compatible endpoint prefix`);
	}
	const provider = id.slice(0, slash);
	const modelId = id.slice(slash + 1);
	if (modelId.length === 0) {
		throw new SpecError(path, `model id ${JSON.stringify(id)} has an empty model portion`);
	}
	if (!compatibleNames.has(provider)) {
		throw new SpecError(
			path,
			`model id ${JSON.stringify(id)} references unknown compatible endpoint ${JSON.stringify(provider)}`,
		);
	}
	return { provider, modelId };
}

/**
 * Resolve the spec's `model` section into models.json and write it to
 * `{agentDir}/models.json`. Fails closed: every declared `apiKeyEnv` must
 * resolve to a set, non-empty environment variable, and every model id
 * must reference a declared compatible endpoint — violations throw
 * `SpecError` naming the offending variable or id. Returns the written
 * shape; credential values appear only as `$NAME` references.
 */
export function resolveModels(spec: AgentSpec, options: ResolveModelsOptions): ModelsJson {
	const env = cleanEnv(options.env ?? snapshotProcessEnv());

	for (const [index, entry] of spec.model.compatible.entries()) {
		gateCredential(entry.apiKeyEnv, env, `model.compatible[${index}].apiKeyEnv`);
	}

	const compatibleNames = new Set(spec.model.compatible.map((entry) => entry.name));
	if (compatibleNames.size !== spec.model.compatible.length) {
		throw new SpecError("model.compatible", "compatible endpoint names must be unique");
	}
	const modelsByProvider = new Map<string, string[]>();
	const collect = (id: string, path: string): void => {
		const { provider, modelId } = splitModelId(id, compatibleNames, path);
		const list = modelsByProvider.get(provider) ?? [];
		if (!list.includes(modelId)) list.push(modelId);
		modelsByProvider.set(provider, list);
	};
	collect(spec.model.primary, "model.primary");
	for (const [index, id] of spec.model.fallbacks.entries()) {
		collect(id, `model.fallbacks[${index}]`);
	}

	const providers: Record<string, ModelsJsonProvider> = {};
	for (const entry of spec.model.compatible) {
		providers[entry.name] = {
			baseUrl: entry.baseUrl,
			apiKey: `$${entry.apiKeyEnv}`,
			api: COMPATIBLE_API,
			models: (modelsByProvider.get(entry.name) ?? []).map((id) => ({ id })),
		};
	}

	const modelsJson: ModelsJson = { $schema: MODELS_SCHEMA_URL, providers };
	writeJson(path.join(options.agentDir, "models.json"), modelsJson);
	return modelsJson;
}
