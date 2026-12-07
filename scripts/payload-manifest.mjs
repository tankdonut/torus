#!/usr/bin/env node
/**
 * Shared payload-manifest definition — the single source of truth for the
 * runtime package.json shape the compiled binary embeds (via
 * generate-payload-assets.mjs) and the container image bakes (via
 * bake-payload.mjs). Keep the serialized form stable: the payload hash keys
 * ~/.torus/runtime re-extraction off its exact bytes.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PAYLOAD_DIRS = ["extensions", "agents", "skills"];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The engine pin is a devDependency in the repo manifest by design; the payload
 * manifest promotes it into dependencies so `npm install --omit=dev` in the
 * payload root installs it. Decision record:
 * docs/adr/0004-promote-the-engine-pin-at-payload-build-time.md
 */
export function payloadManifest(pkg) {
	return {
		name: "torus-payload",
		version: pkg.version,
		private: true,
		type: "module",
		pi: pkg.pi,
		dependencies: {
			// mirror every runtime dependency — extensions import them directly
			// (e.g. @anthropic-ai/sandbox-runtime); a curated list drifts
			...pkg.dependencies,
			"@earendil-works/pi-coding-agent": pkg.devDependencies["@earendil-works/pi-coding-agent"],
		},
		// carried through verbatim. Decision record:
		// docs/adr/0005-generate-a-payload-native-lock.md
		...(pkg.overrides === undefined ? {} : { overrides: pkg.overrides }),
	};
}

/** Serialized payload package.json — byte-identical across all consumers. */
export function payloadPackageJson(pkg) {
	return `${JSON.stringify(payloadManifest(pkg), null, 2)}\n`;
}

/**
 * Repo package-lock.json contents, or null when absent. It is only a
 * resolution seed for payload-lock generation (scripts/generate-payload-lock.mjs).
 * Decision record: docs/adr/0005-generate-a-payload-native-lock.md
 */
export function payloadPackageLock() {
	try {
		return readFileSync(path.join(root, "package-lock.json"), "utf8");
	} catch {
		return null;
	}
}
