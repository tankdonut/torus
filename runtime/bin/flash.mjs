/**
 * Launcher-owned --flash flag handling.
 *
 * Pure module (no side effects) so tests can import it without executing the
 * launcher. torus.mjs consumes the flag from the engine-passthrough argv and
 * exports TORUS_FLASH=1 for the spawned engine (the flag overrides any
 * pre-set env value), then forwards the remaining tokens unchanged.
 *
 * Semantics mirror incognito.mjs: both spellings accepted anywhere
 * (`--flash` and `--flash=1`), repeated flags are harmless, and no value
 * token is consumed. The mode itself lives in the engine: every chain
 * consumer resolves the primary tier as the fast tier, and each session
 * starts on the fast chain head (extensions/models/index.ts and
 * extensions/model-fallback/index.ts read the variable).
 */

const FLAG = "--flash";
const EQUALS_FLAG = "--flash=";

export function extractFlash(argv) {
	const stripped = [];
	let sawFlag = false;
	for (const token of argv) {
		if (token === FLAG) {
			sawFlag = true;
			continue;
		}
		if (token.startsWith(EQUALS_FLAG)) {
			sawFlag = true;
			continue;
		}
		stripped.push(token);
	}
	return { argv: stripped, sawFlag };
}
