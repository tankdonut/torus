/**
 * torus — the structured verdict channel.
 *
 * A child-callable tool that records a run's verdict on the run record: each
 * call appends one harness-formatted marker line to the file named by
 * TORUS_RUN_LOG, which the parent designates at spawn (a delegation's own
 * log, or the automode gate stage's record file). The record's parent
 * directory is created when missing. The parent parses the last
 * marker back (registry's parseVerdictMarker) and surfaces it as the
 * result's outcomeVerdict field, replacing the grepping of child stdout for
 * verdict text.
 *
 * Grammar: `<torus:verdict value="OKAY|REJECT|PASS|BLOCKED" ts="<ISO-8601>"/>`
 * — one line, written at column 0 through appendFileSync (single atomic
 * append), the `value` attribute carrying the verdict. One verdict per run;
 * last call wins. Child prose is indented two spaces in record logs and can
 * never land at column 0, so only this tool's writes parse as verdicts.
 */

import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";

/** Node-only: file appends and in-process tool registration work on every platform. */
export const PLATFORM_SUPPORT = { platforms: ["linux", "darwin", "win32"] };

import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** The verdict set the tool accepts; the marker's value attribute carries one verbatim. */
export const VERDICT_VALUES = ["OKAY", "REJECT", "PASS", "BLOCKED"] as const;

export type VerdictValue = (typeof VERDICT_VALUES)[number];

/** The one-line verdict marker; `ts` is ISO-8601. */
export function verdictMarkerLine(verdict: VerdictValue, ts = new Date().toISOString()): string {
	return `<torus:verdict value="${verdict}" ts="${ts}"/>`;
}

export interface VerdictRecorded {
	ok: boolean;
	/** The marker line appended to the run record, when the record path was set. */
	line?: string;
	/** Refusal text, when TORUS_RUN_LOG is unset. */
	error?: string;
}

/**
 * Append the verdict marker to the run record. Refuses (no write) when the
 * session carries no TORUS_RUN_LOG: a session with no run record has no
 * verdict consumer, and the refusal names the missing knob.
 */
export function recordVerdict(
	verdict: VerdictValue,
	ts = new Date().toISOString(),
): VerdictRecorded {
	const runLog = process.env["TORUS_RUN_LOG"];
	if (runLog === undefined || runLog.length === 0) {
		return {
			ok: false,
			error:
				"torus_verdict refused: TORUS_RUN_LOG is unset, so this session has no run record to write a verdict to",
		};
	}
	const line = verdictMarkerLine(verdict, ts);
	// The parent designates an arbitrary record path; the append must not
	// depend on the designator pre-creating the directory.
	mkdirSync(dirname(runLog), { recursive: true });
	appendFileSync(runLog, `${newlinePrefix(runLog)}${line}\n`);
	return { ok: true, line };
}

/**
 * Structural append (mirrors the registry's tag appends): a record whose tail
 * lacks a newline gets one prefixed, so the marker still lands at column 0;
 * a fresh or empty record takes the bare line.
 */
function newlinePrefix(runLog: string): string {
	try {
		const { size } = statSync(runLog);
		if (size === 0) return "";
		const fd = openSync(runLog, "r");
		try {
			const tail = Buffer.alloc(1);
			return readSync(fd, tail, 0, 1, size - 1) === 1 && tail[0] !== 0x0a ? "\n" : "";
		} finally {
			closeSync(fd);
		}
	} catch {
		// Tail unreadable (a missing record takes the fresh-file branch): write
		// the bare line and let the append surface any real file problem.
		return "";
	}
}

export default function verdictExtension(pi: ExtensionAPI): void {
	pi.registerTool(
		defineTool({
			name: "torus_verdict",
			label: "Torus Verdict",
			description:
				"Record this run's verdict (the run's lens verdict or gate outcome) on the run record: appends one <torus:verdict> marker line to the file named by TORUS_RUN_LOG, which the parent parses back as the result's outcomeVerdict field. One verdict per run; last call wins, so call it once, after the verdict is settled. Replaces the stdout verdict lines an unbound run used to end with.",
			parameters: Type.Object({
				verdict: Type.Union(
					VERDICT_VALUES.map((v) => Type.Literal(v)),
					{ description: "The run's verdict: OKAY | REJECT | PASS | BLOCKED" },
				),
			}),
			async execute(_toolCallId, params) {
				const recorded = recordVerdict(params.verdict);
				if (!recorded.ok) {
					return {
						isError: true,
						content: [{ type: "text", text: recorded.error ?? "torus_verdict refused" }],
						details: {},
					};
				}
				return {
					content: [{ type: "text", text: `verdict recorded: ${params.verdict}` }],
					details: { verdict: params.verdict },
				};
			},
		}),
	);
}
