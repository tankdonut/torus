#!/usr/bin/env node
/**
 * npm audit gate with an explicit, fail-closed allowlist.
 *
 * npm audit has no suppression mechanism, and an advisory with no patched
 * release — nothing to bump to — would otherwise block CI forever. The gate
 * keeps the audit's own severity bar (high and above fail) and suppresses
 * advisories only by GHSA id, each with a recorded reason.
 *
 * Fail-closed in both directions:
 *  - a high/critical advisory outside the allowlist fails the gate;
 *  - an allowlist entry that suppressed nothing also fails the gate: the
 *    audit stopped reporting it, so a fix must have shipped and the lock
 *    moved past it. Remove the entry. That failure is the removal reminder —
 *    it fires exactly when removal becomes possible, never before.
 *
 * Usage: node scripts/audit-gate.mjs   (after `npm ci`; needs the registry)
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Shared reason for the domutils advisories: the fix ships only in domutils
 *  4.1.x, a breaking release (4.0.0 made the module ESM-only and dropped the
 *  deprecated fns), and every consumer still on a domutils 3 range loads it
 *  through CJS: the engine's pi-web-access -> linkedom@0.16 -> css-select@5 /
 *  htmlparser2@9 (web fetch -> defuddle, the one path that parses untrusted
 *  HTML) and the site build's astro -> svgo@4 -> css-select@6 (trusted SVGs).
 *  Forcing ^4.1 via overrides would put ESM-only domutils under those consumers;
 *  no engine pin helps (pi-web-access still declares linkedom ^0.16). The
 *  in-range node (css-select@7 -> domutils ^4) is already at 4.1.x. Re-evaluate
 *  at the next engine pin bump or once linkedom@0.16 or svgo move to domutils 4. */
const DOMUTILS_4_ONLY =
	"domutils DoS (deep or wide document CPU/stack exhaustion): fix is domutils 4.1.x only, a breaking ESM-only release; every consumer here declares ^3 (pi-web-access -> linkedom@0.16 -> css-select@5/htmlparser2@9, astro -> svgo -> css-select@6), so no in-range bump clears it and an overrides pin would break those CJS consumers. Tracked upstream via linkedom/svgo.";

/** GHSA id -> why it does not block CI. Entries are removed, never added to,
 *  by hand once the audit stops reporting the id (the gate enforces this). */
export const ALLOWED = {
	"GHSA-42h4-gpjh-8xhf": DOMUTILS_4_ONLY,
	"GHSA-qx47-vpjg-465w": DOMUTILS_4_ONLY,
	"GHSA-f3vc-4w2g-4762": DOMUTILS_4_ONLY,
	"GHSA-5pwf-qwq7-cwxj": DOMUTILS_4_ONLY,
	"GHSA-pvqx-4ghw-x6gp": DOMUTILS_4_ONLY,
	"GHSA-67qx-9g9r-35qr": DOMUTILS_4_ONLY,
};

/** @returns {{exit: number, lines: string[], blocking: string[], suppressed: string[], stale: string[]}} */
export function assess(report, allowlist) {
	if (report.error) {
		return {
			exit: 1,
			lines: [`audit-gate: npm audit itself failed: ${JSON.stringify(report.error)}`],
			blocking: [],
			suppressed: [],
			stale: [],
		};
	}
	const blocking = new Set();
	const suppressed = new Set();
	for (const [pkg, vuln] of Object.entries(report.vulnerabilities ?? {})) {
		if (vuln.severity !== "high" && vuln.severity !== "critical") continue;
		for (const via of vuln.via ?? []) {
			if (typeof via === "string") continue; // transitive edge; judged at its own entry
			const id = (via.url ?? "").split("/").pop();
			if (!id) continue;
			if (allowlist[id]) suppressed.add(id);
			else blocking.add(`${via.title ?? id} (${id}, ${vuln.severity}) via ${pkg}`);
		}
	}
	const stale = Object.keys(allowlist).filter((id) => !suppressed.has(id));

	const lines = [];
	if (blocking.size > 0) {
		lines.push("audit-gate: blocking advisories at high or above:");
		for (const entry of blocking) lines.push(`  - ${entry}`);
	}
	if (stale.length > 0) {
		lines.push(
			`audit-gate: stale allowlist entries — the audit no longer reports ${stale.join(", ")};`,
			"  a fix must have shipped: remove the entries from scripts/audit-gate.mjs",
		);
	}
	if (lines.length === 0) {
		lines.push(
			suppressed.size > 0
				? `audit-gate: clean (${suppressed.size} suppressed by the allowlist; all entries still live)`
				: "audit-gate: clean",
		);
	}
	return {
		exit: blocking.size > 0 || stale.length > 0 ? 1 : 0,
		lines,
		blocking: [...blocking],
		suppressed: [...suppressed],
		stale,
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const res = spawnSync("npm", ["audit", "--json", "--audit-level=high"], { encoding: "utf8" });
	let report;
	try {
		report = JSON.parse(res.stdout ?? "");
	} catch {
		console.error("audit-gate: npm audit produced no parsable JSON (registry or install failure?)");
		console.error(res.stderr?.slice(0, 2000));
		process.exit(1);
	}
	const verdict = assess(report, ALLOWED);
	for (const line of verdict.lines) console.log(line);
	process.exit(verdict.exit);
}
