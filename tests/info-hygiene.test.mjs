import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The information-hygiene directive must reach every spawn surface — the
// session persona (prompts extension), delegated children (systemPromptFor),
// and team members (team-protocol) — from the single constant in
// extensions/personas.ts. A forked copy in any consumer drifts silently.

test("the hygiene constant names the identifier, personal-data, and secret classes it bans", async () => {
	const { INFO_HYGIENE } = await import("../extensions/personas.ts");
	for (const needle of [
		"usernames",
		"home-directory paths",
		"hostnames",
		"IPs",
		"MAC addresses",
		"hardware",
		"account identifiers",
		"personal data",
		"names, emails",
		"API keys",
		"tokens",
		"passwords",
		"private keys",
	]) {
		assert.ok(
			INFO_HYGIENE.includes(needle),
			`INFO_HYGIENE must name "${needle}" among the banned identifier classes`,
		);
	}
});

test("every spawn surface references the shared constant", () => {
	for (const rel of [
		path.join("extensions", "delegation.ts"),
		path.join("extensions", "prompts", "index.ts"),
		path.join("extensions", "team", "team-runtime.ts"),
	]) {
		const text = readFileSync(path.join(root, rel), "utf8");
		assert.ok(
			/\bINFO_HYGIENE\b/.test(text),
			`${rel} must reference the shared INFO_HYGIENE constant`,
		);
	}
});

test("the directive text is single-sourced, not forked", () => {
	for (const rel of [
		path.join("extensions", "delegation.ts"),
		path.join("extensions", "prompts", "index.ts"),
		path.join("extensions", "team", "team-runtime.ts"),
	]) {
		const text = readFileSync(path.join(root, rel), "utf8");
		assert.ok(
			!text.includes("[torus information hygiene]"),
			`${rel} must not carry a forked copy of the directive text`,
		);
	}
});
