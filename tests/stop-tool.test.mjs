import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// The model-issued stop path: torus_stop resolves a handle or a delegation id
// against the shared registry and delivers through the same control the fleet
// browser's x key uses, recording the lead as the actor. Fixtures seed the real
// registry under an isolated TORUS_HOME, mirroring tests/steer-tool.test.mjs.

const HOME = mkdtempSync(path.join(tmpdir(), "torus-stop-tool-test-"));
process.env.TORUS_HOME = HOME;
process.env.HOME = HOME;
process.env.TORUS_NOTIFY = "0";
process.env.TORUS_TMUX = "0";

const roster = await import("../extensions/roster/index.ts");
const registry = await import("../extensions/registry.ts");

const tools = [];
roster.registerRoster({
	registerTool: (tool) => tools.push(tool),
	on: () => {},
	registerCommand: () => {},
	sendMessage: () => {},
});
const stopTool = tools.find((t) => t.name === "torus_stop");
assert.ok(stopTool, "torus_stop not registered");

const SCOUT = "11111111-1111-1111-1111-111111111111";
const SCOUT_TOO = "22222222-2222-2222-2222-222222222222";
const PLAIN = "33333333-3333-3333-3333-333333333333";
const PLAIN_TOO = "55555555-5555-5555-5555-555555555555";
const DONE = "44444444-4444-4444-4444-444444444444";

after(() => {
	registry.setCustomSender(() => {});
	registry.resetRegistryForTesting();
	rmSync(HOME, { recursive: true, force: true });
});

function freshRegistry() {
	registry.resetRegistryForTesting();
	registry.dropTeam("alpha");
}

/** A running run whose control counts stops. */
async function seedRunning(id, handle) {
	await registry.startDelegation(id, "builder", "fast", null, handle);
	const stops = [];
	registry.attachControl(id, {
		stop: () => stops.push(true),
		steer: () => true,
	});
	return stops;
}

function stop(params) {
	return stopTool.execute("call", params, undefined, undefined, undefined);
}

function textOf(result) {
	return result.content.map((block) => block.text).join("\n");
}

function record(id) {
	return registry.listDelegations().find((r) => r.id === id);
}

function logOf(id) {
	return readFileSync(record(id).logFile, "utf8");
}

test("torus_stop stops a running run by handle and records the lead as the actor with its reason", async () => {
	freshRegistry();
	const stops = await seedRunning(SCOUT, "scout");
	const result = await stop({ handle: "@scout", reason: "looping on the same test" });
	assert.notEqual(result.isError, true, textOf(result));
	assert.equal(result.details.delegationId, SCOUT);
	assert.equal(result.details.handle, "scout");
	assert.match(textOf(result), /stopping @scout · builder run · turn \d+/);
	assert.deepEqual(result.structuredContent, { id: SCOUT, handle: "scout", stopped: true });
	assert.equal(stops.length, 1);
	assert.equal(record(SCOUT).stopRequested, true);
	assert.equal(record(SCOUT).stopRequestedBy, "lead");
	assert.equal(record(SCOUT).stopReason, "looping on the same test");
	assert.deepEqual(registry.delegationStopRequest(SCOUT), {
		by: "lead",
		reason: "looping on the same test",
	});
	assert.match(logOf(SCOUT), /<torus:stop-requested by="lead" /);
	assert.match(logOf(SCOUT), /\] stop requested by lead: looping on the same test\n/);
});

test("torus_stop resolves a handleless run by id or by a unique id prefix, reason optional", async () => {
	freshRegistry();
	const stops = await seedRunning(PLAIN, null);
	const stopsToo = await seedRunning(PLAIN_TOO, null);
	const byId = await stop({ id: PLAIN });
	const byPrefix = await stop({ id: "55555555" });
	for (const [result, id, counter] of [
		[byId, PLAIN, stops],
		[byPrefix, PLAIN_TOO, stopsToo],
	]) {
		assert.notEqual(result.isError, true, textOf(result));
		assert.equal(result.details.delegationId, id);
		assert.equal(result.details.handle, undefined);
		assert.deepEqual(result.structuredContent, { id, stopped: true });
		assert.equal(counter.length, 1);
		assert.equal(record(id).stopRequestedBy, "lead");
		assert.equal(record(id).stopReason, undefined);
		assert.deepEqual(registry.delegationStopRequest(id), { by: "lead" });
		assert.match(logOf(id), /\] stop requested by lead\n/);
	}
});

test("torus_stop refuses a missing, doubled, unknown, or ambiguous target without stopping anything", async () => {
	freshRegistry();
	const stops = await seedRunning(SCOUT, "scout");
	const stopsToo = await seedRunning(SCOUT_TOO, "scout");

	const neither = await stop({ reason: "x" });
	assert.equal(neither.isError, true);
	assert.match(textOf(neither), /name the run to stop/);

	const both = await stop({ handle: "scout", id: SCOUT });
	assert.equal(both.isError, true);
	assert.match(textOf(both), /pass one or the other/);

	const unknownHandle = await stop({ handle: "ghost" });
	assert.equal(unknownHandle.isError, true);
	assert.match(textOf(unknownHandle), /no running delegation with handle @ghost .*torus_results/);

	const ambiguous = await stop({ handle: "scout" });
	assert.equal(ambiguous.isError, true);
	assert.match(
		textOf(ambiguous),
		/@scout names 2 running delegations \([^)]*11111111[^)]*\); stop one by id/,
	);
	assert.match(textOf(ambiguous), /22222222/);

	const unknownId = await stop({ id: "nope" });
	assert.equal(unknownId.isError, true);
	assert.match(textOf(unknownId), /no delegation record with id nope/);

	assert.deepEqual(stops, []);
	assert.deepEqual(stopsToo, []);
});

test("torus_stop refuses a finished run, a team member, and a run that is already stopping", async () => {
	freshRegistry();
	await registry.startDelegation(DONE, "builder", "fast", null, "done-run");
	await registry.finishDelegation(DONE, true, "all set", null);

	const finished = await stop({ id: DONE });
	assert.equal(finished.isError, true);
	assert.match(
		textOf(finished),
		/@done-run is not running \(status: done\); only a running delegation can be stopped/,
	);

	registry.registerTeam({
		id: "alpha",
		name: "alpha",
		objective: "test",
		status: "active",
		dir: path.join(HOME, "alpha"),
		members: [
			{
				id: "alpha/ember",
				name: "ember",
				agent: "builder",
				model: "fast",
				status: "idle",
				sessionId: null,
				startedAt: 0,
				mailboxDir: "",
			},
		],
		createdAt: 1,
	});
	await registry.startDelegation("alpha/ember", "builder", "fast", null, "ember");
	registry.attachControl("alpha/ember", {
		stop: () => assert.fail("member registry record must never be stopped through the tool"),
		steer: () => true,
	});

	const member = await stop({ id: "alpha/ember" });
	assert.equal(member.isError, true);
	assert.match(
		textOf(member),
		/@ember is a team member; stop a member from the fleet view \(x\) or the whole team with team_delete/,
	);
	const byName = await stop({ handle: "ember" });
	assert.equal(byName.isError, true);
	assert.match(textOf(byName), /no running delegation with handle @ember/);

	const stops = await seedRunning(SCOUT, "scout");
	const first = await stop({ handle: "scout" });
	assert.notEqual(first.isError, true, textOf(first));
	const again = await stop({ handle: "scout" });
	assert.equal(again.isError, true);
	assert.match(textOf(again), /@scout is already stopping/);
	assert.equal(again.details.delegationId, SCOUT);
	assert.equal(stops.length, 1);
	assert.equal(logOf(SCOUT).match(/<torus:stop-requested /g)?.length, 1);

	const stopsToo = await seedRunning(SCOUT_TOO, "scout-too");
	assert.equal(registry.stopDelegation(SCOUT_TOO), true);
	const afterOperator = await stop({ handle: "scout-too" });
	assert.equal(afterOperator.isError, true);
	assert.match(textOf(afterOperator), /@scout-too is already stopping/);
	assert.deepEqual(stopsToo, [true]);
	assert.deepEqual(registry.delegationStopRequest(SCOUT_TOO), { by: "operator" });
});

test("torus_stop renders a clickable call line and a result line that focuses the run", () => {
	const theme = { fg: (_color, text) => text, bold: (text) => text };

	const withReason = stopTool.renderCall({ handle: "@scout", reason: "wrong angle" }, theme);
	assert.equal(typeof withReason.handleMouse, "function", "call line is a mouse region");
	assert.equal(withReason.render(200).join("\n").trimEnd(), 'stop @scout "wrong angle"');

	const bare = stopTool.renderCall({ id: "33333333" }, theme);
	assert.equal(bare.render(200).join("\n").trimEnd(), "stop 33333333");

	const stopping = stopTool.renderResult(
		{ content: [], details: { delegationId: SCOUT, handle: "scout" } },
		{ isPartial: false },
		theme,
	);
	assert.equal(stopping.render(200).join("\n").trimEnd(), "stop @scout · stopping");
	assert.equal(typeof stopping.handleMouse, "function", "result line is a mouse region");

	const refused = stopTool.renderResult(
		{ content: [], details: { delegationId: PLAIN } },
		{ isPartial: false },
		theme,
		{ isError: true },
	);
	assert.equal(refused.render(200).join("\n").trimEnd(), "stop 33333333… · not running");

	const partial = stopTool.renderResult(
		{ content: [], details: { delegationId: SCOUT, handle: "scout" } },
		{ isPartial: true },
		theme,
	);
	assert.equal(partial.render(200).join("\n").trimEnd(), "stop @scout: stopping");
});
