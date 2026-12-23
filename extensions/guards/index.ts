/**
 * torus — context guards + error recovery.
 *
 * Six behaviors that keep context lean and failures recoverable:
 *   - tool-output truncation (giant results capped before they eat context)
 *   - bash file-read guard (cat/head/tail of files -> use the read tool)
 *   - team-mailbox guard (truncating or deleting bash writes against team
 *     mailboxes -> blocked; >> delivery, appending tee, and reads stay open)
 *   - write-overwrite guard (near-identical full rewrites -> edit/hashline)
 *   - symlink-escape guard (writes/dumps through a symbolic link -> blocked)
 *   - foreign-state-key guard (bash or write-tool writes that would create
 *     or mutate a hand-derived twin of this project's state dir -> blocked;
 *     $TORUS_STATE_DIR paths, reads, rm, and moves out of a twin stay open)
 *   - error-recovery guidance (structured retry advice appended to failed
 *     edit/bash results instead of raw model flailing)
 *
 * TORUS_GUARDS=0, or guards.enabled=false in config.json, disables everything;
 * TORUS_MAX_TOOL_OUTPUT (guards.maxToolOutput) tunes the cap. Bypass mode
 * (TORUS_PERMISSION_MODE=bypass, startup-only) skips registration entirely:
 * the session runs without the context guards like every other guard — except
 * under the ci trust profile, where bypass is inert and registration proceeds.
 */

import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import {
	type BashToolCallEvent,
	type ExtensionAPI,
	isBashToolResult,
	isEditToolResult,
	type ToolResultEvent,
	type WriteToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { isBypassActive } from "../automode-policy/config.ts";
import { knobBoolean, knobNumber, parseZeroDisables } from "../config/knobs.ts";
import { projectStateDir, readFileCached, torusHome } from "../fsutil.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { escapeRegExp } from "../text.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

const DEFAULT_MAX_TOOL_OUTPUT = 16_000;
const WRITE_SIMILARITY_BLOCK = 0.7;
const WRITE_MIN_LINES = 5;

const READ_DUMP_BLOCK_REASON =
	"use the read tool for file contents — it is anchored (hashline), truncation-aware, and keeps context structured; bash dumps bypass all of that";
const SYMLINK_BLOCK_REASON =
	"symbolic link in path — resolve the real target path first, or edit the destination directly";

export function truncateText(text: string, max: number): string {
	if (text.length <= max) return text;
	const head = Math.floor(max * 0.6);
	const tail = Math.floor(max * 0.25);
	const omitted = text.length - head - tail;
	return `${text.slice(0, head)}\n…[torus: truncated ${omitted} bytes — rerun the command with narrower scope if you need the middle]…\n${text.slice(text.length - tail)}`;
}

const CAT_FAMILY = /^\s*(cat|head|tail|less|more)\b/;

const GIT_MUTATING =
	/\bgit\b[^<>|;&]*\b(add|commit|rm|mv|restore|checkout|switch|reset|rebase|merge|cherry-pick|revert|clean|tag|stash|init|config|apply|am|worktree|update-ref|symbolic-ref|push|pull|fetch|gc)\b/;
const FILE_MUTATING = /\b(rm|mv|cp|mkdir|touch|tee|truncate|ln|chmod|chown)\b|\bsed\b[^|;&]*\s-i\b/;

/**
 * True when a bash command mutates the torus memory store (referenced by
 * absolute path or ~/.torus/$TORUS_HOME form): mutating git verbs,
 * --no-verify, redirects into the store, or file mutations. Read-only git on
 * the store stays allowed — writes go through torus_remember/torus_forget
 * and are versioned in-process by the memory extension, whose store-local
 * pre-commit hook refuses foreign commits.
 */
export function isMemoryStoreMutation(command: string, storeDir: string): boolean {
	const cmd = command.trim();
	if (cmd.length === 0) return false;
	const needles = [storeDir, ".torus/memory", "$TORUS_HOME/memory"];
	const hit = needles.find((needle) => cmd.includes(needle));
	if (!hit) return false;
	if (GIT_MUTATING.test(cmd)) return true;
	if (cmd.includes("--no-verify")) return true;
	if (FILE_MUTATING.test(cmd)) return true;
	const escaped = hit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	if (new RegExp(`(>>?)\\s*[^|;&>]*${escaped}`).test(cmd)) return true;
	return false;
}

function memoryStoreDir(): string {
	return path.join(torusHome(), "memory");
}

/** Path of a team mailbox file referenced by the command, or null when none is. */
function teamMailboxTarget(command: string, teamsRoot: string): string | null {
	const cmd = command.trim();
	if (cmd.length === 0) return null;
	// The root also arrives as the literal unexpanded $TORUS_STATE_DIR or
	// $TORUS_HOME/state (the forms fsutil's displayPath renders and agents copy
	// into commands); only the shell expands them, at run time.
	const prefixes = [teamsRoot, "$TORUS_STATE_DIR", "$TORUS_HOME/state"].map(escapeRegExp);
	const mailbox = new RegExp(
		`(?:${prefixes.join("|")})[^|;&>]*mailboxes/[^|;&>\\s]*/(inbox|outbox)\\.md`,
	);
	return cmd.match(mailbox)?.[0] ?? null;
}

/**
 * True when a bash command truncates or deletes a team mailbox file: a
 * file-mutating verb or a single-`>` redirect aimed at a mailbox path under
 * the teams state root. Appends (`>>`), fd redirects (`2>`, `&>`), appending
 * tee (`tee -a`, `tee --append`), and reads stay open — mail delivery is a
 * plain append and must survive a slip. `dd of=<mailbox>` and `sed
 * --in-place` count as mutations here only: `dd` needs `of=` adjacency to the
 * target path (a bare verb would fire on reads), so neither joins
 * FILE_MUTATING, which the memory-store guard shares.
 */
export function isTeamMailboxMutation(command: string, teamsRoot: string): boolean {
	const target = teamMailboxTarget(command, teamsRoot);
	if (target === null) return false;
	const escaped = escapeRegExp(target);
	if (new RegExp(`\\bdd\\b[^|;&]*\\bof=\\s*${escaped}`).test(command)) return true;
	// Appending tee delivers mail like `>>`; strip those invocations before
	// verb matching so they stay open. Plain `tee` truncates and stays caught.
	const verbs = command.replace(/\btee\b\s+(?:-a|--append)\b/g, "");
	if (FILE_MUTATING.test(verbs)) return true;
	if (/\bsed\b[^|;&]*\s--in-place\b/.test(verbs)) return true;
	return new RegExp(`(?<![>0-9&])>(?![>&])\\s*[^|;&>]*${escaped}`).test(command);
}

/** Block reason for a truncating or deleting bash write against a mailbox, or null. */
export function mailboxMutationBlockReason(command: string, teamsRoot: string): string | null {
	const target = teamMailboxTarget(command, teamsRoot);
	if (target === null || !isTeamMailboxMutation(command, teamsRoot)) return null;
	return `refusing to truncate or delete a team mailbox (${target}): mailboxes are append-only — use >> to deliver mail`;
}

function foreignStateKeyNote(key: string, canonicalKey: string): string {
	return `refusing to write under foreign state key ${key} — this project's key is ${canonicalKey} (dots preserved; hand-derived twins split state). Write via $TORUS_STATE_DIR/… paths; reads, rm, and moves out of a twin stay open`;
}

/** State-root spellings a bash command can carry, as an escaped alternation. */
function stateRootAlternatives(stateRoot: string): string {
	return [stateRoot, "~/.torus/state", "$TORUS_HOME/state", "$" + "{TORUS_HOME}/state"]
		.map(escapeRegExp)
		.join("|");
}

/**
 * Foreign (non-canonical) `--…--` project keys the command references, in
 * order of appearance. The literal `$TORUS_STATE_DIR` form matches no
 * spelling here: the shell expands it to this project's canonical root at
 * run time, so commands built on it are correct by construction.
 */
export function referencedForeignStateKeys(
	command: string,
	stateRoot: string,
	canonicalKey: string,
): string[] {
	const re = new RegExp(`(?:${stateRootAlternatives(stateRoot)})/(--[^\\s;'"]*--)`, "g");
	const keys: string[] = [];
	for (const match of command.matchAll(re)) {
		const key = match[1];
		if (key !== undefined && key !== canonicalKey && !keys.includes(key)) keys.push(key);
	}
	return keys;
}

/**
 * Block reason for a bash command that would create or mutate state under a
 * foreign `--…--` key — the classic hand-derived twin of this project's dir
 * (dots dashed: github.com → github-com) — or null when it should proceed.
 *
 * Caught write shapes: `mkdir`/`touch`/`tee` with a foreign-key path anywhere
 * after the verb; `cp`/`mv`/`rsync`/`install`/`ln` with the foreign-key path
 * as the command's last operand (the destination — a foreign path as a
 * SOURCE is a move out of a twin and stays open, as does `rm` for cleanup,
 * and a move into the dotted original of a referenced twin reassembles split
 * state); `>`/`>>` redirects INTO a foreign-key path (reading FROM one and
 * redirecting elsewhere reconciles and stays open); `dd of=`; `sed -i`.
 * Positional matching is heuristic on purpose: like the mailbox and memory
 * guards, this deterministically kills the common shapes and never blocks
 * reads or cleanup.
 */
export function foreignStateDirBlockReason(
	command: string,
	stateRoot: string,
	canonicalKey: string,
): string | null {
	const cmd = command.trim();
	if (cmd.length === 0) return null;
	const roots = stateRootAlternatives(stateRoot);
	const keys = referencedForeignStateKeys(cmd, stateRoot, canonicalKey);
	// Reunification: when a command carries a dotted key AND its dash-twin,
	// the dotted one is that project's real dir — moving files INTO it reassembles
	// split state and stays open (the misfile direction, into the dashed twin,
	// never benefits from this).
	const reunified = new Set(
		keys.filter((key) => key.includes(".") && keys.includes(key.replaceAll(".", "-"))),
	);
	for (const key of keys) {
		if (reunified.has(key)) continue;
		const target = `(?:${roots})/${escapeRegExp(key)}(?:/[^\\s;&|'"]*)?`;
		const writes =
			new RegExp(`\\b(?:mkdir|touch|tee)\\b[^|;&]*${target}`).test(cmd) ||
			new RegExp(`\\b(?:cp|mv|rsync|install|ln)\\b[^|;&]*${target}\\s*(?:[;&|>]|$)`).test(cmd) ||
			new RegExp(`(?<![>0-9&])>{1,2}(?![>&])\\s*[^|;&]*${target}`).test(cmd) ||
			new RegExp(`\\bdd\\b[^|;&]*\\bof=\\s*${target}`).test(cmd) ||
			new RegExp(`\\bsed\\b[^|;&]*\\s(?:-i|--in-place)\\b[^|;&]*${target}`).test(cmd);
		if (writes) return foreignStateKeyNote(key, canonicalKey);
	}
	return null;
}

/**
 * Block reason for a write-tool call whose target sits under a foreign
 * `--…--` state key, or null. The write tool creates parent directories, so
 * it can mint a phantom twin by itself; canonical-key paths and paths
 * outside the state root pass untouched.
 */
export function foreignStateWriteReason(target: string): string | null {
	const stateRoot = path.join(torusHome(), "state");
	const resolved = path.resolve(target);
	if (!resolved.startsWith(`${stateRoot}${path.sep}`)) return null;
	const key = resolved.slice(stateRoot.length + 1).split(path.sep)[0];
	if (key === undefined || !key.startsWith("--") || !key.endsWith("--")) return null;
	const canonicalKey = path.basename(projectStateDir());
	if (key === canonicalKey) return null;
	return foreignStateKeyNote(key, canonicalKey);
}

function teamsStateDir(): string {
	return path.join(torusHome(), "state");
}

/**
 * True when any existing component of the target path (from the root down) is
 * a symbolic link, so a write/read "inside" it lands wherever the link points.
 * Trailing components that do not exist yet are skipped — the write may be
 * what creates them.
 */
export function hasSymlinkInPath(target: string): boolean {
	const absolute = path.resolve(target);
	const root = path.parse(absolute).root;
	const parts = absolute
		.slice(root.length)
		.split(path.sep)
		.filter((part) => part.length > 0);
	let current = root;
	for (const part of parts) {
		current = path.join(current, part);
		try {
			if (lstatSync(current).isSymbolicLink()) return true;
		} catch {
			return false;
		}
	}
	return false;
}

/** Absolute file operand of a plain cat-family dump, or null when the command is not one. */
function fileDumpTarget(command: string): string | null {
	const trimmed = command.trim();
	if (!CAT_FAMILY.test(trimmed)) return null;
	if (/[|;&<>]/.test(trimmed)) return null;
	const tokens = trimmed.split(/\s+/).slice(1);
	const operands = tokens.filter((token) => !token.startsWith("-"));
	if (operands.length === 0) return null;
	const target = operands[operands.length - 1];
	if (target === undefined || !target.startsWith("/")) return null;
	try {
		if (!statSync(target).isFile()) return null;
	} catch {
		return null;
	}
	return target;
}

/** Block reason for a plain bash file dump, or null when the command is not one. */
export function dumpBlockReason(command: string): string | null {
	const target = fileDumpTarget(command);
	if (target === null) return null;
	return hasSymlinkInPath(target) ? SYMLINK_BLOCK_REASON : READ_DUMP_BLOCK_REASON;
}

/** True when a bash command is a plain file dump that the read tool should own. */
export function isBareFileDump(command: string): boolean {
	return dumpBlockReason(command) !== null;
}

/** Line-overlap ratio between disk content and proposed rewrite (0..1). */
export function rewriteSimilarity(disk: string, next: string): number {
	if (disk === next) return 1;
	const a = disk.split("\n").filter((line) => line.trim().length > 0);
	const b = next.split("\n").filter((line) => line.trim().length > 0);
	if (a.length === 0 || b.length === 0) return 0;
	const counts = new Map<string, number>();
	for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1);
	let common = 0;
	for (const line of b) {
		const left = counts.get(line) ?? 0;
		if (left > 0) {
			common += 1;
			counts.set(line, left - 1);
		}
	}
	return common / Math.max(a.length, b.length);
}

/**
 * Block reason for a write call, or null when it should proceed: a symbolic
 * link anywhere in the target path, or an existing target whose content is
 * near-identical to the proposed full rewrite. Keyword rows moved into the
 * unified config's `keywords` section, which no dedicated arm guards:
 * SECURITY.md carries the config.json trust handoff.
 */
export function writeBlockReason(target: string, content: string): string | null {
	if (hasSymlinkInPath(target)) return SYMLINK_BLOCK_REASON;
	const disk = readFileCached(target);
	if (disk === null) return null;
	if (disk.split("\n").length < WRITE_MIN_LINES) return null;
	const similarity = rewriteSimilarity(disk, content);
	if (similarity < WRITE_SIMILARITY_BLOCK) return null;
	return `target already exists and is ${Math.round(similarity * 100)}% identical to this rewrite — use hashline_edit (anchored range replace) or edit (oldText/newText) for surgical changes; full rewrites are only for genuinely new content`;
}

const JSON_BREAKAGE_RE = /Unexpected token|is not valid JSON|JSON\.parse|SyntaxError.*JSON/i;

export function recoveryGuidance(kind: "edit" | "json"): string {
	if (kind === "edit") {
		return "\n[torus recovery] Re-read the target region first, then: prefer hashline_edit with anchors copied from the fresh read (hash mismatch will tell you if the file moved again); with edit, quote oldText EXACTLY including indentation; if the block appears multiple times, include surrounding lines to disambiguate; when a batch edit fails, re-check EVERY edits[].oldText against the fresh read — other entries in the batch may be stale too, not just the reported index.";
	}
	return "\n[torus recovery] The command output failed JSON validation. Echo the payload to a file, inspect it with jq (jq . file or jq 'keys'), fix the structure, and re-parse — never hand-retype large JSON from memory.";
}

export function registerGuards(pi: ExtensionAPI): void {
	if (!knobBoolean("TORUS_GUARDS", "guards", "enabled", true, parseZeroDisables)) return;
	const maxOutput = knobNumber(
		"TORUS_MAX_TOOL_OUTPUT",
		"guards",
		"maxToolOutput",
		DEFAULT_MAX_TOOL_OUTPUT,
	);

	pi.on("tool_call", (event) => {
		if (event.type !== "tool_call") return undefined;
		if ((event as BashToolCallEvent).toolName === "bash") {
			const command = String((event.input as { command?: unknown }).command ?? "");
			const dumpReason = command ? dumpBlockReason(command) : null;
			if (dumpReason !== null) {
				return {
					block: true,
					reason: dumpReason,
				};
			}
			if (command && isMemoryStoreMutation(command, memoryStoreDir())) {
				return {
					block: true,
					reason:
						"the torus memory store is tool-mediated and versioned in-process — add/update with torus_remember (force to update in place), delete with torus_forget, bulk-consolidate via /reflect; direct git or file writes to the store are blocked",
				};
			}
			const mailboxReason = command ? mailboxMutationBlockReason(command, teamsStateDir()) : null;
			if (mailboxReason !== null) {
				return {
					block: true,
					reason: mailboxReason,
				};
			}
			const foreignStateReason = command
				? foreignStateDirBlockReason(command, teamsStateDir(), path.basename(projectStateDir()))
				: null;
			if (foreignStateReason !== null) {
				return {
					block: true,
					reason: foreignStateReason,
				};
			}
		}
		if ((event as WriteToolCallEvent).toolName === "write") {
			const input = event.input as { path?: unknown; content?: unknown };
			if (typeof input.path === "string" && typeof input.content === "string") {
				const reason =
					writeBlockReason(input.path, input.content) ?? foreignStateWriteReason(input.path);
				if (reason !== null) {
					return { block: true, reason };
				}
			}
		}
		return undefined;
	});

	pi.on("tool_result", (event: ToolResultEvent) => {
		let appended: string | null = null;

		if (event.isError && isEditToolResult(event)) {
			appended = recoveryGuidance("edit");
		} else if (isBashToolResult(event)) {
			const text = event.content
				.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			if (JSON_BREAKAGE_RE.test(text)) appended = recoveryGuidance("json");
		}

		const cap = maxOutput > 0 ? maxOutput : DEFAULT_MAX_TOOL_OUTPUT;
		const content = event.content.map((block) =>
			block.type === "text" && block.text.length > cap
				? { ...block, text: truncateText(block.text, cap) }
				: block,
		);

		if (appended && content.length > 0) {
			const last = content[content.length - 1];
			if (last && last.type === "text") {
				content[content.length - 1] = { ...last, text: last.text + appended };
				return { content };
			}
			return { content: [...content, { type: "text" as const, text: appended }] };
		}
		for (let i = 0; i < content.length; i += 1) {
			const block = content[i];
			if (block && event.content[i] !== block) return { content };
		}
		return undefined;
	});
}

export default function guardsExtension(pi: ExtensionAPI): void {
	if (!gateExtension("guards", PLATFORM_SUPPORT)) return;
	if (isBypassActive()) return;
	registerGuards(pi);
}
