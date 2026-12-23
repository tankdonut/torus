/**
 * torus — GLM provider registration.
 *
 * The chains config is the unified config's `chains` section: tiers plus a
 * `providers` map of compatible-endpoint registrations — local
 * Ollama/LM Studio, OpenRouter, anything speaking an API the engine
 * already supports. Each providers entry becomes one pi.registerProvider call
 * in registerProviders(), and its models are chain-addressable as
 * `<provider-name>/<model-id>`. pi's KnownProvider ids have no ollama/lmstudio
 * entries, so this registration IS the mechanism for local endpoints.
 *
 * The library half — chains, resolution, concurrency caps, credential
 * helpers — lives in `../models/index.ts`, the non-entry module every chain
 * consumer imports.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	BUILTIN_PROVIDER_ENV_KEYS,
	chainProviderRegistrations,
	chainsOrigin,
	chainsSection,
	hasCredential,
} from "../models/index.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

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
}
