/**
 * torus — shared checks.
 *
 * What a command that answers "is anything broken?" is made of: the check
 * type (a verdict, a detail, and for a line that is not ok the next step and
 * who owns it), the PATH and child-process probes a check runs, and the
 * formatters that turn checks into report lines. /doctor reports through
 * here.
 */

import { spawnSync } from "node:child_process";
import { runChild } from "./child-run.ts";
import { type StatusState, statusGlyphText } from "./fleet/theme-kit.ts";

export interface CheckResult {
	name: string;
	status: "ok" | "warn" | "fail";
	detail: string;
	/** The act that fixes a line that is not ok, as a person would type it. */
	next?: string;
	/** Who acts on `next`: the command itself, the running session, or the person at the keyboard. */
	owner?: "command" | "session" | "you";
}

/** Check verdicts ride the shared status→glyph table (ok ✓ / warn ⚠ / fail ✗). */
const CHECK_STATES: Record<CheckResult["status"], StatusState> = {
	ok: "done",
	warn: "warn",
	fail: "failed",
};

/** How `owner` reads on a report line. */
const OWNER_LABELS: Record<NonNullable<CheckResult["owner"]>, string> = {
	command: "this command",
	session: "the session",
	you: "you",
};

/**
 * One check as a line: `<glyph> <name>: <detail>`. A line that is not ok and
 * names a way forward carries it in parentheses, `next: <next>` and
 * `owner: <label>` joined by `; `, whichever of the two are set.
 */
function formatCheckLine(check: CheckResult): string {
	const glyph = statusGlyphText(CHECK_STATES[check.status]);
	const steps: string[] = [];
	if (check.next !== undefined) steps.push(`next: ${check.next}`);
	if (check.owner !== undefined) steps.push(`owner: ${OWNER_LABELS[check.owner]}`);
	const next = check.status !== "ok" && steps.length > 0 ? ` (${steps.join("; ")})` : "";
	return `${glyph} ${check.name}: ${check.detail}${next}`;
}

/** The report: `<subject> — <n> checks: <f> fail, <w> warn`, then one line per check. */
export function formatCheckReport(subject: string, checks: CheckResult[]): string {
	const lines = checks.map(formatCheckLine);
	const fails = checks.filter((check) => check.status === "fail").length;
	const warns = checks.filter((check) => check.status === "warn").length;
	return [`${subject} — ${checks.length} checks: ${fails} fail, ${warns} warn`, ...lines].join(
		"\n",
	);
}

const whichCache = new Map<string, boolean>();

/** Look up a binary on PATH once per process; negatives are cached too. */
export function which(bin: string): boolean {
	const cached = whichCache.get(bin);
	if (cached !== undefined) return cached;
	const found = spawnSync("which", [bin], { stdio: "ignore" }).status === 0;
	whichCache.set(bin, found);
	return found;
}

interface ProbeResult {
	status: number | null;
	stdout: string;
}

/**
 * Promisified probe spawn: resolves on close with the exit status and captured
 * stdout, mirroring spawnSync's `status: null` on error or kill. An optional
 * timeout kills the child (SIGTERM, then SIGKILL two seconds later).
 */
export async function runProbe(
	cmd: string,
	args: string[],
	timeoutMs?: number,
): Promise<ProbeResult> {
	const run = await runChild(cmd, args, { timeoutMs });
	return { status: run.status, stdout: run.stdout };
}
