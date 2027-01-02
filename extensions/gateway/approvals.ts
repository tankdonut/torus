/**
 * Persistent pending-approval state for the gateway's approval-gate flow.
 *
 * A gated tool call that needs a human decision gets an approval card
 * (title/description/severity — operator-facing text; records never carry
 * secret values). `create` mints a fresh correlation id, computes the
 * absolute deadline (create time + timeoutMs — this store is the single
 * deadline owner; the callback waiter reads the deadline off the record
 * rather than keeping its own clock) and persists the record before
 * returning, so a crash never loses an undecided card.
 *
 * The store file holds pending records only. Any decision — explicit
 * resolve, timeout, restart recovery — removes the record from the file
 * and keeps it in this instance's memory, so the on-disk set is exactly
 * "what the next boot must deny" and recovery stays trivial.
 *
 * Decisions: `resolve` grants (allow-once) or refuses (deny) before the
 * deadline — the file write lands before the return, so a resolution that
 * cannot be recorded throws with the record still pending. Past the
 * deadline the store denies: `expireDue` reaps every due pending record
 * with the timeout reason and returns them, and `recoverOnBoot` — called
 * once at gateway boot — denies everything still pending with the restart
 * reason and empties the store.
 *
 * Fail-closed surfaces: a malformed request throws before anything
 * persists; an unreadable or wrongly-shaped store file throws at
 * construction (silently starting empty would skip the crash-recovery
 * denials the next boot owes); any persistence failure throws with the
 * record left untouched on disk.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readJson, writeJson } from "../fsutil.ts";

/** Explicit operator decision on an approval card. */
export type ApprovalDecision = "allow-once" | "deny";

/** The operator-facing card payload; plain text only, never secret values. */
export interface ApprovalCard {
	title: string;
	description: string;
	severity: string;
}

/**
 * One approval. Pending records (no `decision`) are the persisted state;
 * decided records live in the instance's memory and carry the store-side
 * denial `reason` when the decision was not explicit.
 */
export interface ApprovalRecord {
	/** Correlation id (uuid) minted at create time. */
	id: string;
	/** The gated tool call this approval corresponds to. */
	toolCallId: string;
	/** Delivery target the card was sent to. */
	target: string;
	card: ApprovalCard;
	/** Absolute epoch-ms deadline; past it the store denies with the timeout reason. */
	deadline: number;
	/** Set once the record leaves pending. */
	decision?: ApprovalDecision;
	/** Store-side denial text (timeout or restart); unset for explicit decisions. */
	reason?: string;
}

/** create() request: the caller supplies everything but the correlation id and deadline. */
export interface ApprovalRequest {
	card: ApprovalCard;
	toolCallId: string;
	target: string;
	/** How long the approval may stay pending, in ms; deadline = create time + timeoutMs. */
	timeoutMs: number;
}

/** Restart denial reason, verbatim on operator-facing surfaces. */
export const RESTART_REASON = "gateway restarted with approvals pending";

/** Timeout denial reason, verbatim on operator-facing surfaces. */
export const TIMEOUT_REASON = "approval deadline passed without a decision";

/**
 * Typed failure for the approval store. `ref` names what failed — a request
 * field, a correlation id, or the store file path — and `state` names its
 * condition ("invalid", "unknown", "expired", "resolved", "corrupt",
 * "persist"). The message always leads with the ref.
 */
export class ApprovalError extends Error {
	readonly ref: string;
	readonly state: string;

	constructor(ref: string, state: string, message: string) {
		super(`${ref}: ${message}`);
		this.name = "ApprovalError";
		this.ref = ref;
		this.state = state;
	}
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Validate a create request and return a private copy of the card payload. */
function validateRequest(request: unknown): ApprovalCard {
	if (request === null || typeof request !== "object" || Array.isArray(request)) {
		throw new ApprovalError("request", "invalid", "request must be an object");
	}
	const req = request as Record<string, unknown>;
	const toolCallId = req["toolCallId"];
	if (!isNonEmptyString(toolCallId)) {
		throw new ApprovalError("request.toolCallId", "invalid", "must be a non-empty string");
	}
	const target = req["target"];
	if (!isNonEmptyString(target)) {
		throw new ApprovalError("request.target", "invalid", "must be a non-empty string");
	}
	const timeoutMs = req["timeoutMs"];
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new ApprovalError(
			"request.timeoutMs",
			"invalid",
			"must be a positive finite number of milliseconds",
		);
	}
	const card = req["card"];
	if (card === null || typeof card !== "object" || Array.isArray(card)) {
		throw new ApprovalError("request.card", "invalid", "card must be an object");
	}
	const fields = card as Record<string, unknown>;
	const title = fields["title"];
	if (!isNonEmptyString(title)) {
		throw new ApprovalError("request.card.title", "invalid", "must be a non-empty string");
	}
	const description = fields["description"];
	if (!isNonEmptyString(description)) {
		throw new ApprovalError("request.card.description", "invalid", "must be a non-empty string");
	}
	const severity = fields["severity"];
	if (!isNonEmptyString(severity)) {
		throw new ApprovalError("request.card.severity", "invalid", "must be a non-empty string");
	}
	return { title, description, severity };
}

/**
 * Load the pending set; a file that exists but is unreadable, unparsable, or
 * wrongly shaped throws naming the path — silently starting empty would skip
 * the crash-recovery denials the next boot owes.
 */
function readPending(file: string): ApprovalRecord[] {
	if (!existsSync(file)) return [];
	const parsed = readJson<unknown>(file, null);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new ApprovalError(file, "corrupt", "store file is not a JSON object");
	}
	const raw = (parsed as { approvals?: unknown })["approvals"];
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		throw new ApprovalError(file, "corrupt", '"approvals" must be an array');
	}
	return raw.map((entry, index) => parsePendingRecord(file, entry, index));
}

function parsePendingRecord(file: string, entry: unknown, index: number): ApprovalRecord {
	const fail = (detail: string): ApprovalError =>
		new ApprovalError(file, "corrupt", `approvals[${index}]: ${detail}`);
	if (entry === null || typeof entry !== "object" || Array.isArray(entry))
		throw fail("must be an object");
	const rec = entry as Record<string, unknown>;
	if (rec["decision"] !== undefined || rec["reason"] !== undefined) {
		throw fail("pending store entries must not carry a decision or reason");
	}
	const id = pendingString(fail, "id", rec["id"]);
	const toolCallId = pendingString(fail, "toolCallId", rec["toolCallId"]);
	const target = pendingString(fail, "target", rec["target"]);
	const card = rec["card"];
	if (card === null || typeof card !== "object" || Array.isArray(card))
		throw fail('"card" must be an object');
	const fields = card as Record<string, unknown>;
	const title = pendingString(fail, "card.title", fields["title"]);
	const description = pendingString(fail, "card.description", fields["description"]);
	const severity = pendingString(fail, "card.severity", fields["severity"]);
	const deadline = rec["deadline"];
	if (typeof deadline !== "number" || !Number.isFinite(deadline)) {
		throw fail('"deadline" must be a finite epoch-ms number');
	}
	return { id, toolCallId, target, card: { title, description, severity }, deadline };
}

function pendingString(
	fail: (detail: string) => ApprovalError,
	name: string,
	value: unknown,
): string {
	if (!isNonEmptyString(value)) throw fail(`"${name}" must be a non-empty string`);
	return value;
}

/** Typed error for resolving a record that already left pending. */
function alreadyResolved(id: string, record: ApprovalRecord): ApprovalError {
	if (record.reason === TIMEOUT_REASON) {
		return new ApprovalError(id, "expired", `already resolved with reason "${record.reason}"`);
	}
	if (record.reason === RESTART_REASON) {
		return new ApprovalError(id, "resolved", `already resolved with reason "${record.reason}"`);
	}
	return new ApprovalError(id, "resolved", `already resolved (${record.decision})`);
}

/**
 * The pending-approval store over a caller-provided file path (the gateway
 * boot passes `{data}/approvals.json`). One instance per process: pending
 * records mirror the file, decided records are memory-only.
 */
export class ApprovalStore {
	private readonly file: string;
	private pending: Map<string, ApprovalRecord>;
	private decided: Map<string, ApprovalRecord>;

	constructor(file: string) {
		this.file = file;
		this.pending = new Map();
		this.decided = new Map();
		for (const record of readPending(file)) {
			if (this.pending.has(record.id)) {
				throw new ApprovalError(file, "corrupt", `approvals: duplicate record id "${record.id}"`);
			}
			this.pending.set(record.id, record);
		}
	}

	/**
	 * The pending record for `id` (its deadline is authoritative — this store
	 * is the single deadline owner), the instance's decided record for it, or
	 * undefined. Returned records are snapshots; poll `get` to observe a
	 * decision landing.
	 */
	get(id: string): ApprovalRecord | undefined {
		return this.pending.get(id) ?? this.decided.get(id);
	}

	/** How many records are currently pending (undecided) — the /status report's count. */
	pendingCount(): number {
		return this.pending.size;
	}

	/**
	 * Mint a pending approval: fresh correlation id, absolute deadline from
	 * the wall clock, persisted to disk before the caller proceeds. Throws
	 * (leaving the store untouched) when the request is malformed or the
	 * record cannot be written.
	 */
	create(request: ApprovalRequest): ApprovalRecord {
		const card = validateRequest(request);
		const record: ApprovalRecord = {
			id: randomUUID(),
			toolCallId: request.toolCallId,
			target: request.target,
			card,
			deadline: Date.now() + request.timeoutMs,
		};
		this.commit([...this.pending.values(), record]);
		return record;
	}

	/**
	 * Resolve a pending record before its deadline: allow-once grants, deny
	 * refuses. The write lands before the return, so a resolution that
	 * cannot be recorded throws with the record still pending. An unknown,
	 * expired, or already-resolved id throws a typed ApprovalError naming
	 * the id and its state.
	 */
	resolve(id: string, decision: ApprovalDecision): ApprovalRecord {
		if (decision !== "allow-once" && decision !== "deny") {
			throw new ApprovalError(id, "invalid", 'decision must be "allow-once" or "deny"');
		}
		const pendingRecord = this.pending.get(id);
		if (pendingRecord !== undefined) {
			if (Date.now() >= pendingRecord.deadline) {
				throw new ApprovalError(
					id,
					"expired",
					`expired unresolved past its deadline ${pendingRecord.deadline}`,
				);
			}
			const resolved: ApprovalRecord = { ...pendingRecord, decision };
			this.commit([...this.pending.values()].filter((record) => record.id !== id));
			this.decided.set(id, resolved);
			return resolved;
		}
		const decidedRecord = this.decided.get(id);
		if (decidedRecord !== undefined) {
			throw alreadyResolved(id, decidedRecord);
		}
		throw new ApprovalError(id, "unknown", "unknown approval id (no pending or decided record)");
	}

	/**
	 * Deny every past-deadline pending record with the timeout reason and
	 * return them. `now` defaults to the wall clock; pass an explicit
	 * timestamp for a deterministic sweep.
	 */
	expireDue(now: number = Date.now()): ApprovalRecord[] {
		const due = [...this.pending.values()].filter((record) => record.deadline <= now);
		if (due.length === 0) return [];
		const dueIds = new Set(due.map((record) => record.id));
		const expired = due.map(
			(record): ApprovalRecord => ({
				...record,
				decision: "deny",
				reason: TIMEOUT_REASON,
			}),
		);
		this.commit([...this.pending.values()].filter((record) => !dueIds.has(record.id)));
		for (const record of expired) this.decided.set(record.id, record);
		return expired;
	}

	/**
	 * Called once at gateway boot: deny every pending record with the
	 * restart reason and empty the store, returning the denied records. A
	 * store with nothing pending stays untouched.
	 */
	recoverOnBoot(): ApprovalRecord[] {
		if (this.pending.size === 0) return [];
		const denied = [...this.pending.values()].map(
			(record): ApprovalRecord => ({
				...record,
				decision: "deny",
				reason: RESTART_REASON,
			}),
		);
		this.commit([]);
		for (const record of denied) this.decided.set(record.id, record);
		return denied;
	}

	/**
	 * Write the pending set, then swap it into memory. The file write is the
	 * crash-safety point: on failure the in-memory state is untouched and
	 * the caller's operation throws (an approval that could not be recorded
	 * is never granted).
	 */
	private commit(next: ApprovalRecord[]): void {
		try {
			writeJson(this.file, { approvals: next });
		} catch (error) {
			throw new ApprovalError(
				this.file,
				"persist",
				`failed to persist approvals (${errorText(error)})`,
			);
		}
		this.pending = new Map(next.map((record): [string, ApprovalRecord] => [record.id, record]));
	}
}
