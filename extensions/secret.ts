/**
 * Shared secret-material helpers: the single hex mint, the constant-time
 * compare, and the two mint-or-read lifecycles built on them. The
 * security-sensitive code exists exactly once here; callers only choose a
 * file format (serve's JSON auth file, plain-text secret files).
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "./fsutil.ts";

const SECRET_BYTES = 32;

/** Fresh secret: 32 random bytes, hex-encoded (64 chars). */
export function mintHexSecret(): string {
	return randomBytes(SECRET_BYTES).toString("hex");
}

/**
 * Constant-time secret comparison. Both sides hash to fixed-length sha256
 * digests first, so a wrong-length input leaks no length information.
 */
export function secretsMatch(provided: string, expected: string): boolean {
	const a = createHash("sha256").update(provided).digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

interface TokenAuthFile {
	token: string;
	createdAt: string;
}

/**
 * Mint-or-read a JSON auth file ({token, createdAt}): the first call mints,
 * writes atomically 0600, and reports created (the caller prints it once);
 * later calls read silently.
 */
export function loadOrMintToken(file: string): { token: string; created: boolean } {
	const existing = readJson<TokenAuthFile | null>(file, null);
	if (existing && typeof existing.token === "string" && existing.token.length > 0) {
		return { token: existing.token, created: false };
	}
	const token = mintHexSecret();
	writeJson(file, { token, createdAt: new Date().toISOString() });
	chmodSync(file, 0o600);
	return { token, created: true };
}

/**
 * Mint-or-read a plain-text secret file (raw hex body): the same lifecycle
 * with no JSON wrapper. The write is atomic and the file is 0600 from
 * creation, so a partially-written secret is never observable at the final
 * path.
 */
export function loadOrMintSecret(file: string): { secret: string; created: boolean } {
	mkdirSync(path.dirname(file), { recursive: true });
	let existing: string | null = null;
	try {
		existing = readFileSync(file, "utf8").trim();
	} catch {}
	if (existing !== null && existing.length > 0) {
		return { secret: existing, created: false };
	}
	const secret = mintHexSecret();
	const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
	writeFileSync(tmp, secret, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, file);
	chmodSync(file, 0o600);
	return { secret, created: true };
}
