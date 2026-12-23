import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// The model-issued steer path: torus_steer resolves a handle or a delegation
// id against the shared registry and delivers through the same control the
// operator's @handle input and the fleet browser's s key use. Fixtures seed
// the real registry under an isolated TORUS_HOME, mirroring tests/handles.test.mjs.

const HOME = mkdtempSync(path.join(tmpdir(), "torus-steer-tool-test-"));
process.env.TORUS_HOME = HOME;
process.env.HOME = HOME;
process.env.TORUS_NOTIFY = "0";
process.env.TORUS_TMUX = "0";

const roster = await import("../extensions/roster/index.ts");
const registry = await import("../extensions/registry.ts");

// Tool capture follows tests/delegation-surface.test.mjs: registerRoster pushes
// its tools into a fake pi whose hooks and sender no-op, so the wake gate
// stays idle and nothing reaches a session.
const tools = [];
roster.registerRoster({
	registerTool: (tool) => tools.push(tool),
	on: () => {},
	registerCommand: () => {},
	sendMessage: () => {},
});
const steerTool = tools.find((t) => t.name === "torus_steer");
assert.ok(steerTool, "torus_steer not registered");

const SCOUT = "11111111-1111-1111-1111-111111111111";
const SCOUT_TOO = "22222222-2222-2222-2222-222222222222";
const PLAIN = "33333333-3333-3333-3333-333333333333";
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

/** A running run whose control records steers; steerable=false mirrors a run with no steer channel. */
async function seedRunning(id, handle, steerable = true) {
	await registry.startDelegation(id, "builder", "fast", null, handle);
	const steered = [];
	registry.attachControl(id, {
		stop: () => {},
		steer: (text) => {
			if (!steerable) return false;
			steered.push(text);
			return true;
		},
	});
	return steered;
}

function steer(params) {
	return steerTool.execute("call", params, undefined, undefined, undefined);
}

function textOf(result) {
	return result.content.map((block) => block.text).join("\n");
}

test("torus_steer delivers to a running run by handle, with or without the leading @", async () => {
	freshRegistry();
	const steered = await seedRunning(SCOUT, "scout");
	for (const handle of ["scout", "@scout", "Scout"]) {
		const result = await steer({ handle, message: "pivot to the parser" });
		assert.notEqual(result.isError, true, textOf(result));
		assert.equal(result.details.delegationId, SCOUT);
		assert.equal(result.details.handle, "scout");
		assert.match(textOf(result), /steered @scout · builder run · turn \d+/);
		assert.deepEqual(result.structuredContent, { id: SCOUT, handle: "scout", delivered: true });
	}
	assert.deepEqual(steered, ["pivot to the parser", "pivot to the parser", "pivot to the parser"]);
	const record = registry.listDelegations().find((r) => r.id === SCOUT);
	assert.match(readFileSync(record.logFile, "utf8"), /steer: pivot to the parser/);
});

test("torus_steer resolves a handleless run by id or by a unique id prefix", async () => {
	freshRegistry();
	const steered = await seedRunning(PLAIN, null);
	for (const id of [PLAIN, "33333333"]) {
		const result = await steer({ id, message: "check the config loader" });
		assert.notEqual(result.isError, true, textOf(result));
		assert.equal(result.details.delegationId, PLAIN);
		assert.equal(result.details.handle, undefined);
		assert.match(textOf(result), /steered builder · builder run/);
		assert.deepEqual(result.structuredContent, { id: PLAIN, delivered: true });
	}
	assert.deepEqual(steered, ["check the config loader", "check the config loader"]);
});

test("torus_steer refuses a missing, doubled, unknown, or ambiguous target", async () => {
	freshRegistry();
	const steered = await seedRunning(SCOUT, "scout");
	await seedRunning(SCOUT_TOO, "scout");

	const neither = await steer({ message: "hello" });
	assert.equal(neither.isError, true);
	assert.match(textOf(neither), /name the run to steer/);

	const both = await steer({ handle: "scout", id: SCOUT, message: "hello" });
	assert.equal(both.isError, true);
	assert.match(textOf(both), /pass one or the other/);

	const unknownHandle = await steer({ handle: "ghost", message: "hello" });
	assert.equal(unknownHandle.isError, true);
	assert.match(textOf(unknownHandle), /no running delegation with handle @ghost .*torus_results/);

	const ambiguous = await steer({ handle: "scout", message: "hello" });
	assert.equal(ambiguous.isError, true);
	assert.match(
		textOf(ambiguous),
		/@scout names 2 running delegations \([^)]*11111111[^)]*\); steer one by id/,
	);
	assert.match(textOf(ambiguous), /22222222/);

	const unknownId = await steer({ id: "nope", message: "hello" });
	assert.equal(unknownId.isError, true);
	assert.match(textOf(unknownId), /no delegation record with id nope/);

	assert.deepEqual(steered, []);
});

test("torus_steer refuses a finished run and a team member by name", async () => {
	freshRegistry();
	await registry.startDelegation(DONE, "builder", "fast", null, "done-run");
	await registry.finishDelegation(DONE, true, "all set", null);

	const finished = await steer({ id: DONE, message: "hello" });
	assert.equal(finished.isError, true);
	assert.match(textOf(finished), /@done-run is not running \(status: done\)/);

	const byHandle = await steer({ handle: "done-run", message: "hello" });
	assert.equal(byHandle.isError, true);
	assert.match(textOf(byHandle), /no running delegation with handle @done-run/);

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
		stop: () => {},
		steer: () => assert.fail("member registry record must never be steered directly"),
	});

	const byId = await steer({ id: "alpha/ember", message: "hello" });
	assert.equal(byId.isError, true);
	assert.match(textOf(byId), /@ember is a team member; members take mail through team_msg/);

	const byName = await steer({ handle: "ember", message: "hello" });
	assert.equal(byName.isError, true);
	assert.match(textOf(byName), /no running delegation with handle @ember/);
});

test("torus_steer reports a run that cannot take input instead of guessing", async () => {
	freshRegistry();
	await seedRunning(SCOUT, "scout", false);
	const stubbed = await steer({ handle: "scout", message: "hello" });
	assert.equal(stubbed.isError, true);
	assert.match(textOf(stubbed), /@scout is not accepting input right now .*retry mid-turn/);
	assert.equal(stubbed.details.delegationId, SCOUT);
	assert.equal(stubbed.structuredContent, undefined);

	await registry.startDelegation(PLAIN, "builder", "fast", null, "plain");
	const unattached = await steer({ id: PLAIN, message: "hello" });
	assert.equal(unattached.isError, true);
	assert.match(textOf(unattached), /@plain is not accepting input right now/);
});

test("torus_steer renders a clickable call line and a result line that focuses the run", () => {
	const theme = { fg: (_color, text) => text, bold: (text) => text };

	const byHandle = steerTool.renderCall(
		{ handle: "@scout", message: "pivot to the parser" },
		theme,
	);
	assert.equal(typeof byHandle.handleMouse, "function", "call line is a mouse region");
	assert.match(byHandle.render(200).join("\n"), /steer @scout "pivot to the parser"/);

	const byId = steerTool.renderCall({ id: "33333333", message: "look here" }, theme);
	assert.match(byId.render(200).join("\n"), /steer 33333333 "look here"/);

	const queued = steerTool.renderResult(
		{
			content: [{ type: "text", text: "steered" }],
			details: { delegationId: SCOUT, handle: "scout" },
		},
		{ isPartial: false },
		theme,
	);
	assert.match(queued.render(200).join("\n"), /steer @scout · queued/);
	assert.equal(typeof queued.handleMouse, "function", "result line is a mouse region");

	const refused = steerTool.renderResult(
		{ content: [{ type: "text", text: "nope" }], details: { delegationId: PLAIN } },
		{ isPartial: false },
		theme,
		{ isError: true },
	);
	assert.match(refused.render(200).join("\n"), /steer 33333333… · not delivered/);

	const partial = steerTool.renderResult(
		{ content: [], details: { delegationId: SCOUT, handle: "scout" } },
		{ isPartial: true },
		theme,
	);
	assert.match(partial.render(200).join("\n"), /steer @scout: sending/);
});
