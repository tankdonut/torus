import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { ApprovalStore, ApprovalError, RESTART_REASON, TIMEOUT_REASON } = await import(
	"../extensions/gateway/approvals.ts"
);

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-approvals-"));
let dirCounter = 0;
after(() => {
	rmSync(tmpRoot, { force: true, recursive: true });
});

function newTempDir(label) {
	dirCounter += 1;
	const dir = join(tmpRoot, `${label}-${dirCounter}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function sleep(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

const REQUEST = {
	card: {
		title: "Approve: set_port_mode",
		description: "Agent wants to call set_port_mode for greenhouse 2.",
		severity: "warning",
	},
	toolCallId: "call-1",
	target: "topic-1",
	timeoutMs: 60_000,
};

test("created approval persists across a store reopen", () => {
	const file = join(newTempDir("reopen"), "approvals.json");
	const record = new ApprovalStore(file).create(REQUEST);

	const reopened = new ApprovalStore(file);
	const seen = reopened.get(record.id);
	assert.ok(seen, "the reopened store must see the pending record");
	assert.equal(seen.id, record.id);
	assert.equal(seen.toolCallId, "call-1");
	assert.equal(seen.target, "topic-1");
	assert.deepEqual(seen.card, REQUEST.card);
	assert.equal(seen.deadline, record.deadline);
	assert.equal(seen.decision, undefined);
});

test("past-deadline approval expires denied with the timeout reason", () => {
	const file = join(newTempDir("expire"), "approvals.json");
	const store = new ApprovalStore(file);
	const record = store.create({ ...REQUEST, timeoutMs: 5_000 });

	const expired = store.expireDue(record.deadline);
	assert.equal(expired.length, 1);
	assert.equal(expired[0].id, record.id);
	assert.equal(expired[0].decision, "deny");
	assert.equal(expired[0].reason, TIMEOUT_REASON);
	assert.equal(store.get(record.id)?.decision, "deny");
	assert.equal(
		store.expireDue(record.deadline).length,
		0,
		"expired records are not returned twice",
	);

	const reopened = new ApprovalStore(file);
	assert.equal(reopened.get(record.id), undefined, "expired records leave the pending file");
});

test("explicit resolve wins before expiry", () => {
	const file = join(newTempDir("resolve-win"), "approvals.json");
	const store = new ApprovalStore(file);
	const record = store.create(REQUEST);

	const resolved = store.resolve(record.id, "allow-once");
	assert.equal(resolved.decision, "allow-once");
	assert.equal(resolved.reason, undefined);
	assert.equal(store.get(record.id)?.decision, "allow-once");

	const refused = store.resolve(store.create(REQUEST).id, "deny");
	assert.equal(refused.decision, "deny");

	assert.equal(store.expireDue(record.deadline).length, 0, "resolved records are not expired");

	const reopened = new ApprovalStore(file);
	assert.equal(reopened.get(record.id), undefined);
});

test("recoverOnBoot denies every pending record with the restart reason and empties the store", () => {
	const file = join(newTempDir("recover"), "approvals.json");
	const store = new ApprovalStore(file);
	const first = store.create(REQUEST);
	const second = store.create({ ...REQUEST, toolCallId: "call-2", target: "topic-2" });

	const denied = store.recoverOnBoot();
	assert.deepEqual(denied.map((record) => record.id).sort(), [first.id, second.id].sort());
	for (const record of denied) {
		assert.equal(record.decision, "deny");
		assert.equal(record.reason, RESTART_REASON);
	}
	assert.equal(RESTART_REASON, "gateway restarted with approvals pending");
	assert.equal(store.get(first.id)?.reason, RESTART_REASON);

	// The store is clean: a reopen sees nothing pending, a fresh store recovers nothing.
	const reopened = new ApprovalStore(file);
	assert.equal(reopened.get(first.id), undefined);
	assert.deepEqual(
		new ApprovalStore(join(newTempDir("recover-empty"), "approvals.json")).recoverOnBoot(),
		[],
	);
});

test("resolving an unknown id throws naming the id and state", () => {
	const store = new ApprovalStore(join(newTempDir("unknown"), "approvals.json"));
	assert.throws(
		() => store.resolve("ap-missing", "allow-once"),
		(error) =>
			error instanceof ApprovalError &&
			error.ref === "ap-missing" &&
			error.state === "unknown" &&
			error.message.includes("ap-missing"),
	);
});

test("double resolve throws naming the id and the recorded decision", () => {
	const file = join(newTempDir("double"), "approvals.json");
	const store = new ApprovalStore(file);
	const record = store.create(REQUEST);
	store.resolve(record.id, "allow-once");

	assert.throws(
		() => store.resolve(record.id, "deny"),
		(error) =>
			error instanceof ApprovalError &&
			error.ref === record.id &&
			error.state === "resolved" &&
			error.message.includes("allow-once"),
	);
});

test("resolving an expired approval throws naming the id and state", async () => {
	const file = join(newTempDir("expired"), "approvals.json");
	const store = new ApprovalStore(file);
	const record = store.create({ ...REQUEST, timeoutMs: 5 });
	await sleep(25);

	// Past the deadline but not yet reaped: the resolve is refused.
	assert.throws(
		() => store.resolve(record.id, "allow-once"),
		(error) =>
			error instanceof ApprovalError && error.ref === record.id && error.state === "expired",
	);

	// After the sweep reaped it: the store's timeout denial is the answer.
	const expired = store.expireDue();
	assert.equal(expired.length, 1);
	assert.equal(expired[0].decision, "deny");
	assert.equal(expired[0].reason, TIMEOUT_REASON);
	assert.throws(
		() => store.resolve(record.id, "deny"),
		(error) =>
			error instanceof ApprovalError &&
			error.state === "expired" &&
			error.message.includes(TIMEOUT_REASON),
	);
});

test("malformed requests and decisions are rejected before anything persists", () => {
	const file = join(newTempDir("invalid"), "approvals.json");
	const store = new ApprovalStore(file);

	assert.throws(
		() => store.create({ ...REQUEST, card: { ...REQUEST.card, title: "" } }),
		(error) =>
			error instanceof ApprovalError &&
			error.state === "invalid" &&
			error.ref === "request.card.title",
	);
	assert.throws(
		() => store.create({ ...REQUEST, target: "" }),
		(error) =>
			error instanceof ApprovalError && error.state === "invalid" && error.ref === "request.target",
	);
	assert.throws(
		() => store.create({ ...REQUEST, timeoutMs: 0 }),
		(error) =>
			error instanceof ApprovalError &&
			error.state === "invalid" &&
			error.ref === "request.timeoutMs",
	);
	assert.throws(
		() => store.resolve("ap-any", "grant"),
		(error) =>
			error instanceof ApprovalError &&
			error.state === "invalid" &&
			error.message.includes("ap-any"),
	);
	assert.equal(existsSync(file), false, "a rejected request must not leave a store file behind");
});

test("persistence failures surface instead of granting an unrecorded approval", () => {
	const dir = newTempDir("persist");
	// The store path's parent is a regular file, so every write fails.
	const blocker = join(dir, "blocker");
	writeFileSync(blocker, "x");
	const unwritable = new ApprovalStore(join(blocker, "approvals.json"));
	assert.throws(
		() => unwritable.create(REQUEST),
		(error) =>
			error instanceof ApprovalError &&
			error.state === "persist" &&
			error.message.includes("approvals.json"),
	);
	assert.equal(existsSync(join(blocker, "approvals.json")), false);

	// Resolve fail-closed: the pending record survives an unwritable store.
	const file = join(dir, "approvals.json");
	const store = new ApprovalStore(file);
	const record = store.create(REQUEST);
	rmSync(file);
	mkdirSync(file); // the store path is now a directory, so writes fail
	try {
		assert.throws(
			() => store.resolve(record.id, "allow-once"),
			(error) => error instanceof ApprovalError && error.state === "persist",
		);
		assert.equal(
			store.get(record.id)?.decision,
			undefined,
			"an approval that could not be recorded is never granted",
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("an unreadable or wrongly-shaped store file fails closed at construction", () => {
	const file = join(newTempDir("corrupt"), "approvals.json");
	writeFileSync(file, "{ not json");
	assert.throws(
		() => new ApprovalStore(file),
		(error) =>
			error instanceof ApprovalError && error.state === "corrupt" && error.message.includes(file),
	);

	writeFileSync(
		file,
		JSON.stringify({
			approvals: [
				{ id: "", toolCallId: "call-1", target: "topic-1", card: REQUEST.card, deadline: 1 },
			],
		}),
	);
	assert.throws(
		() => new ApprovalStore(file),
		(error) =>
			error instanceof ApprovalError &&
			error.state === "corrupt" &&
			error.message.includes("approvals[0]") &&
			error.message.includes(file),
	);

	writeFileSync(
		file,
		JSON.stringify({
			approvals: [
				{
					id: "ap-x",
					toolCallId: "call-1",
					target: "topic-1",
					card: REQUEST.card,
					deadline: 1,
					decision: "deny",
				},
			],
		}),
	);
	assert.throws(
		() => new ApprovalStore(file),
		(error) => error instanceof ApprovalError && error.state === "corrupt",
	);
});

test("the deadline is absolute epoch ms and readable off the record", () => {
	const store = new ApprovalStore(join(newTempDir("deadline"), "approvals.json"));
	const before = Date.now();
	const record = store.create({ ...REQUEST, timeoutMs: 1_500 });
	const after = Date.now();

	assert.ok(record.deadline >= before + 1_500, "deadline is create time + timeoutMs");
	assert.ok(record.deadline <= after + 1_500, "deadline is absolute epoch ms, not a duration");
	assert.equal(store.get(record.id)?.deadline, record.deadline);
});
