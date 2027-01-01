import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// The session-side approval gate plus the gateway-side approval routing,
// both over stubs: no Telegram, no engine, no sockets. The gate's tool_call
// handler is driven directly with a stubbed transport (the bridge seam), so
// every decision path — allow-once, deny, store timeout, unreachable
// gateway, transport-level timeout — asserts its block/pass outcome. The
// gateway routing runs against the real ApprovalStore over a temp file and
// a stubbed callback transport, asserting the card ships to the topic
// target, the store records and resolves, and the decision frame carries
// the store's outcome.
const { readApprovalsGateConfig, registerApprovalGate, DEFAULT_TIMEOUT_MS } = await import(
	"../extensions/gateway-agent/approvals.ts"
);
const { ApprovalStore, TIMEOUT_REASON } = await import("../extensions/gateway/approvals.ts");
const { decodeApprovalFrame, encodeDecisionFrame, routeApprovalRequest } = await import(
	"../extensions/gateway/session.ts"
);

const TOPIC_ENV = "GATEWAY_APPROVALS_TEST_TOPIC";
const TOPIC_ID = "4242";

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-agent-approvals-"));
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

/** Records pi.on registrations; handlers are invoked directly by the tests. */
function makePi() {
	const handlers = new Map();
	return {
		handlers,
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	};
}

function makeTransport(overrides = {}) {
	return {
		requests: [],
		sendApproval(request) {
			this.requests.push(request);
		},
		...overrides,
	};
}

const GATED_CONFIG = { gatedTools: ["bash"], timeoutMs: 5000 };

const BASH_EVENT = {
	type: "tool_call",
	toolName: "bash",
	toolCallId: "call-9",
	input: { command: "rm -rf /tmp/scratch" },
};

const approvalFrame = (overrides = {}) => ({
	type: "approval",
	card: {
		title: "Approve: bash",
		description: 'The agent wants to call bash. Parameters: command="ls"',
		severity: "warning",
	},
	toolCallId: "call-1",
	timeoutMs: 60_000,
	topicEnv: TOPIC_ENV,
	...overrides,
});

/** Callback-transport stub: records the send and answers from a canned outcome. */
function makeDelivery(outcome, overrides = {}) {
	return {
		sends: [],
		waits: [],
		sendWithButtons(text, target, buttons, options) {
			this.sends.push({ text, target, buttons, options });
			return { correlationId: "cid-1" };
		},
		waitForCallback(correlationId, timeoutMs) {
			this.waits.push({ correlationId, timeoutMs });
			return Promise.resolve(outcome);
		},
		...overrides,
	};
}

test("an ungated tool passes through with no transport activity", async () => {
	const transport = makeTransport();
	const pi = makePi();
	const gate = registerApprovalGate(pi, { config: GATED_CONFIG, transport });
	const handler = pi.handlers.get("tool_call")[0];
	assert.ok(gate);
	const result = await handler({
		type: "tool_call",
		toolName: "read",
		toolCallId: "call-1",
		input: { path: "notes.md" },
	});
	assert.equal(result, undefined);
	assert.deepEqual(transport.requests, []);
});

test("a gated call ships the card and an allow-once decision passes through with no reason", async () => {
	const transport = makeTransport();
	const pi = makePi();
	const gate = registerApprovalGate(pi, {
		config: { gatedTools: ["bash"], timeoutMs: 5000, topicEnv: TOPIC_ENV },
		transport,
	});
	const handler = pi.handlers.get("tool_call")[0];
	const pending = handler({ ...BASH_EVENT });
	await Promise.resolve();
	assert.equal(transport.requests.length, 1);
	const request = transport.requests[0];
	assert.equal(request.toolCallId, "call-9");
	assert.equal(request.timeoutMs, 5000);
	assert.equal(request.topicEnv, TOPIC_ENV);
	assert.equal(request.card.severity, "warning");
	assert.equal(request.card.title, 'Approve: bash "rm -rf /tmp/scratch"');
	assert.equal(
		request.card.description,
		'The agent wants to call bash. Parameters: command="rm -rf /tmp/scratch"',
	);
	gate.handleDecision({ correlationId: "call-9", decision: "allow-once" });
	assert.equal(await pending, undefined);
});

test("a deny decision blocks with the deny reason", async () => {
	const transport = makeTransport();
	const pi = makePi();
	const gate = registerApprovalGate(pi, { config: GATED_CONFIG, transport });
	const handler = pi.handlers.get("tool_call")[0];
	const pending = handler({ ...BASH_EVENT });
	await Promise.resolve();
	gate.handleDecision({
		correlationId: "call-9",
		decision: "deny",
		reason: "operator said no",
	});
	assert.deepEqual(await pending, { block: true, reason: "operator said no" });
});

test("a store timeout denial blocks with the store's timeout reason", async () => {
	const transport = makeTransport();
	const pi = makePi();
	const gate = registerApprovalGate(pi, { config: GATED_CONFIG, transport });
	const handler = pi.handlers.get("tool_call")[0];
	const pending = handler({ ...BASH_EVENT });
	await Promise.resolve();
	gate.handleDecision({ correlationId: "call-9", decision: "deny", reason: TIMEOUT_REASON });
	assert.deepEqual(await pending, { block: true, reason: TIMEOUT_REASON });
	assert.equal(TIMEOUT_REASON, "approval deadline passed without a decision");
});

test("an unreachable gateway blocks fail-closed with the connection reason", async () => {
	const transport = makeTransport({
		sendApproval() {
			throw new Error("the gateway bridge has no connected client");
		},
	});
	const pi = makePi();
	registerApprovalGate(pi, { config: GATED_CONFIG, transport });
	const handler = pi.handlers.get("tool_call")[0];
	const result = await handler({ ...BASH_EVENT });
	assert.deepEqual(result, {
		block: true,
		reason: "the gateway bridge has no connected client",
	});
	assert.deepEqual(transport.requests, []);
});

test("a lost decision frame cannot hang the tool call: the transport-level safety blocks", async () => {
	const transport = makeTransport();
	const pi = makePi();
	registerApprovalGate(pi, {
		config: { gatedTools: ["bash"], timeoutMs: 20, topicEnv: TOPIC_ENV },
		transport,
	});
	const handler = pi.handlers.get("tool_call")[0];
	const result = await handler({ ...BASH_EVENT });
	assert.equal(transport.requests.length, 1);
	assert.match(result.reason, /gateway did not respond within 20ms/);
	assert.equal(result.block, true);
});

test("a deny frame without a reason blocks with the default deny reason", async () => {
	const transport = makeTransport();
	const pi = makePi();
	const gate = registerApprovalGate(pi, { config: GATED_CONFIG, transport });
	const handler = pi.handlers.get("tool_call")[0];
	const pending = handler({ ...BASH_EVENT });
	await Promise.resolve();
	gate.handleDecision({ correlationId: "call-9", decision: "deny" });
	const result = await pending;
	assert.equal(result.block, true);
	assert.ok(result.reason.length > 0);
});

test("empty or absent gatedTools registers nothing; every call passes through", () => {
	// Missing config file: the inert path.
	assert.equal(readApprovalsGateConfig(newTempDir("missing")), null);

	// Present file, empty gatedTools: the inert path.
	const dir = newTempDir("empty");
	writeFileSync(
		join(dir, "gateway-agent.json"),
		JSON.stringify({ approvals: { gatedTools: [], timeoutMs: 1000 } }),
	);
	assert.equal(readApprovalsGateConfig(dir), null);

	// The registrar mirrors the inert path: no handler registers at all.
	const pi = makePi();
	const gate = registerApprovalGate(pi, {
		config: { gatedTools: [], timeoutMs: 1000 },
		transport: makeTransport(),
	});
	assert.equal(gate, undefined);
	assert.equal(pi.handlers.get("tool_call"), undefined);

	// A fully populated config parses with the documented defaults.
	const full = newTempDir("full");
	writeFileSync(
		join(full, "gateway-agent.json"),
		JSON.stringify({ approvals: { gatedTools: ["bash"], topicEnv: TOPIC_ENV, severity: "high" } }),
	);
	assert.deepEqual(readApprovalsGateConfig(full), {
		gatedTools: ["bash"],
		timeoutMs: DEFAULT_TIMEOUT_MS,
		topicEnv: TOPIC_ENV,
		severity: "high",
	});
});

test("routing ships the card to the topic target and an allow-once callback resolves the store", async () => {
	process.env[TOPIC_ENV] = TOPIC_ID;
	const dir = newTempDir("route-allow");
	const file = join(dir, "approvals.json");
	const store = new ApprovalStore(file);
	const delivery = makeDelivery({ kind: "callback", value: "allow-once" });
	const responses = [];
	try {
		await routeApprovalRequest(approvalFrame(), {
			delivery,
			store,
			respond: (frame) => responses.push(frame),
		});
		assert.equal(delivery.sends.length, 1);
		assert.equal(delivery.sends[0].text, "Approve: bash");
		assert.equal(delivery.sends[0].target, TOPIC_ID);
		assert.deepEqual(delivery.sends[0].buttons, [
			[
				{ label: "Allow once", value: "allow-once" },
				{ label: "Deny", value: "deny" },
			],
		]);
		assert.deepEqual(delivery.sends[0].options, { deadlineMs: 60_000 });
		assert.deepEqual(delivery.waits, [{ correlationId: "cid-1", timeoutMs: 60_000 }]);
		assert.deepEqual(responses, [
			{ type: "decision", correlationId: "call-1", decision: "allow-once" },
		]);
		// The store record left the pending set: the file holds decided-nothing.
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).approvals, []);
	} finally {
		delete process.env[TOPIC_ENV];
	}
});

test("a deny callback denies with the operator reason", async () => {
	process.env[TOPIC_ENV] = TOPIC_ID;
	const store = new ApprovalStore(join(newTempDir("route-deny"), "approvals.json"));
	const delivery = makeDelivery({ kind: "callback", value: "deny" });
	const responses = [];
	try {
		await routeApprovalRequest(approvalFrame(), {
			delivery,
			store,
			respond: (frame) => responses.push(frame),
		});
		assert.deepEqual(responses, [
			{
				type: "decision",
				correlationId: "call-1",
				decision: "deny",
				reason: "denied by the approver",
			},
		]);
	} finally {
		delete process.env[TOPIC_ENV];
	}
});

test("a missing topic env denies fail-closed with a named reason and never ships the card", async () => {
	delete process.env[TOPIC_ENV];
	const dir = newTempDir("route-no-env");
	const file = join(dir, "approvals.json");
	const store = new ApprovalStore(file);
	const delivery = makeDelivery({ kind: "callback", value: "allow-once" });
	const responses = [];
	await routeApprovalRequest(approvalFrame(), {
		delivery,
		store,
		respond: (frame) => responses.push(frame),
	});
	assert.deepEqual(delivery.sends, []);
	assert.deepEqual(responses, [
		{
			type: "decision",
			correlationId: "call-1",
			decision: "deny",
			reason: `approval topic env ${TOPIC_ENV} is not set; the card was not delivered`,
		},
	]);
	assert.equal(existsSync(file), false, "nothing ships, so nothing pends");
});

test("a callback timeout defers to the store: the decision frame carries the timeout reason", async () => {
	process.env[TOPIC_ENV] = TOPIC_ID;
	const dir = newTempDir("route-timeout");
	const file = join(dir, "approvals.json");
	const store = new ApprovalStore(file);
	// A tiny deadline: the stub lets the store's own deadline pass before
	// answering, so the routing's sweep really reaps the record.
	const delivery = makeDelivery(
		{ kind: "timeout", reason: "timeout" },
		{
			waitForCallback() {
				this.waits.push({});
				return new Promise((resolve) =>
					setTimeout(() => resolve({ kind: "timeout", reason: "timeout" }), 15),
				);
			},
		},
	);
	const responses = [];
	try {
		await routeApprovalRequest(approvalFrame({ timeoutMs: 5 }), {
			delivery,
			store,
			respond: (frame) => responses.push(frame),
		});
		assert.deepEqual(delivery.sends[0].options, { deadlineMs: 5 });
		assert.deepEqual(responses, [
			{
				type: "decision",
				correlationId: "call-1",
				decision: "deny",
				reason: TIMEOUT_REASON,
			},
		]);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).approvals, []);
	} finally {
		delete process.env[TOPIC_ENV];
	}
});

test("a transport failure denies and retires the pending record", async () => {
	process.env[TOPIC_ENV] = TOPIC_ID;
	const dir = newTempDir("route-skip");
	const file = join(dir, "approvals.json");
	const store = new ApprovalStore(file);
	const delivery = makeDelivery(undefined, {
		sendWithButtons() {
			this.sends.push({});
			return undefined;
		},
	});
	const responses = [];
	try {
		await routeApprovalRequest(approvalFrame(), {
			delivery,
			store,
			respond: (frame) => responses.push(frame),
		});
		assert.deepEqual(responses, [
			{
				type: "decision",
				correlationId: "call-1",
				decision: "deny",
				reason: "the approval card could not be delivered (the transport skipped the send)",
			},
		]);
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).approvals, []);
	} finally {
		delete process.env[TOPIC_ENV];
	}
});

test("a store-typed rejection denies with the store's reason", async () => {
	process.env[TOPIC_ENV] = TOPIC_ID;
	const { ApprovalError } = await import("../extensions/gateway/approvals.ts");
	const store = {
		create() {
			return { id: "rec-1" };
		},
		resolve() {
			throw new ApprovalError("rec-1", "expired", "expired unresolved past its deadline");
		},
		expireDue() {
			return [];
		},
		get() {
			return undefined;
		},
	};
	const delivery = makeDelivery({ kind: "callback", value: "allow-once" });
	const responses = [];
	try {
		await routeApprovalRequest(approvalFrame(), {
			delivery,
			store,
			respond: (frame) => responses.push(frame),
		});
		assert.deepEqual(responses, [
			{
				type: "decision",
				correlationId: "call-1",
				decision: "deny",
				reason: "approval store rejected the decision: rec-1: expired unresolved past its deadline",
			},
		]);
	} finally {
		delete process.env[TOPIC_ENV];
	}
});

test("the mirrored approval and decision decoders stay in lockstep", () => {
	const decision = { type: "decision", correlationId: "call-1", decision: "deny", reason: "no" };
	assert.throws(
		() => encodeDecisionFrame({ ...decision, reason: "x".repeat(40000) }),
		/BRIDGE_FRAME_CAP/,
	);
	const line = encodeDecisionFrame(decision);
	assert.ok(line.endsWith("\n"));
	assert.equal(decodeApprovalFrame(line), undefined, "decisions are gateway→session only");
	const frame = approvalFrame();
	const decoded = decodeApprovalFrame(`${JSON.stringify(frame)}\n`);
	assert.deepEqual(decoded, frame);
	assert.equal(decodeApprovalFrame('{"type":"reply","text":"hi"}'), undefined);
	assert.equal(decodeApprovalFrame("{nope"), undefined);
	const oversized = JSON.stringify(
		approvalFrame({ card: { ...approvalFrame().card, description: "x".repeat(40000) } }),
	);
	assert.equal(decodeApprovalFrame(oversized), undefined);
});

test("a malformed gateway-agent.json throws naming the file (the registrar's loudness source)", () => {
	const dir = newTempDir("approvals-corrupt");
	writeFileSync(join(dir, "gateway-agent.json"), "{ nope");
	assert.throws(
		() => readApprovalsGateConfig(dir),
		(error) => /gateway-agent\.json/.test(String(error?.message ?? error)),
	);
});
