import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Team member model overrides: "primary"/"fast" shorthands are resolved to
// concrete chain heads before any record is written, so fleet rows, run
// beacons, and the delegation registry carry a real model id — the engine
// resolves shorthands itself, but torus's display surfaces do not. The
// spawner is faked so no engine runs.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-team-member-model-test-"));
process.env.TORUS_HOME = HOME;
process.env.HOME = HOME;
process.env.TORUS_NOTIFY = "0";
process.env.TORUS_TMUX = "0";
delete process.env.TORUS_TEAM_NOTIFY;

// Built-in chain providers are credential-gated at resolution: dummy env
// values (presence only — nothing reads them) keep the shorthand resolution
// hermetic instead of depending on the machine's real agent dir.
const PREV_ZAI_KEY = process.env.ZAI_API_KEY;
const PREV_OPENCODE_KEY = process.env.OPENCODE_API_KEY;
const PREV_RADIUS_KEY = process.env.RADIUS_API_KEY;
process.env.ZAI_API_KEY = "torus-test-dummy";
process.env.OPENCODE_API_KEY = "torus-test-dummy";
process.env.RADIUS_API_KEY = "torus-test-dummy";

const registry = await import("../extensions/registry.ts");
const team = await import("../extensions/team/index.ts");
const teamRuntime = await import("../extensions/team/team-runtime.ts");

registry.setCustomSender(() => {});

const spawned = [];
const spawn = (teamId, spec, _objective, onState) => {
	const mailboxDir = path.join(HOME, "teams", teamId, "mailboxes", spec.name);
	spawned.push({ teamId, spec, onState, mailboxDir });
	return {
		stop: () => onState({ status: "stopped", sessionId: `sess-${spec.name}` }),
		forceKill: () => {},
		mailboxDir,
		exited: Promise.resolve(0),
	};
};
team.setMemberSpawnerForTesting(spawn);

function createTool() {
	const tools = [];
	team.registerTeam({ registerTool: (tool) => tools.push(tool) });
	return tools.find((t) => t.name === "team_create");
}

after(() => {
	team.setMemberSpawnerForTesting(null);
	registry.setCustomSender(() => {});
	registry.resetRegistryForTesting();
	if (PREV_ZAI_KEY === undefined) delete process.env.ZAI_API_KEY;
	else process.env.ZAI_API_KEY = PREV_ZAI_KEY;
	if (PREV_OPENCODE_KEY === undefined) delete process.env.OPENCODE_API_KEY;
	else process.env.OPENCODE_API_KEY = PREV_OPENCODE_KEY;
	if (PREV_RADIUS_KEY === undefined) delete process.env.RADIUS_API_KEY;
	else process.env.RADIUS_API_KEY = PREV_RADIUS_KEY;
	rmSync(HOME, { recursive: true, force: true });
});

test("member model shorthands resolve before records are written", async () => {
	registry.resetRegistryForTesting();
	spawned.length = 0;
	const result = await createTool().execute(
		"call",
		{
			name: "models",
			objective: "test objective",
			members: [
				{ name: "captain", agent: "reviewer", model: "primary" },
				{ name: "scout", agent: "explorer", model: "fast" },
				{ name: "pinned", agent: "builder", model: "zai/glm-5.4" },
			],
		},
		undefined,
		undefined,
		{ sessionManager: { getSessionId: () => "sess-models" } },
	);
	assert.ok(result.details.teamId, "team created");

	const delegationModels = Object.fromEntries(
		registry.listDelegations().map((r) => [r.handle, r.model]),
	);
	assert.equal(
		delegationModels.captain,
		"zai/glm-5.4",
		"'primary' resolves to the chain head in the delegation record",
	);
	assert.equal(
		delegationModels.scout,
		"zai/glm-5.3-flash",
		"'fast' resolves to the fast chain head",
	);
	assert.equal(delegationModels.pinned, "zai/glm-5.4", "exact ids pass through");

	const runModels = Object.fromEntries(registry.listExternalRuns().map((r) => [r.handle, r.model]));
	assert.equal(runModels.captain, "zai/glm-5.4", "fleet run row carries the resolved id");

	const spawnedModels = Object.fromEntries(spawned.map((s) => [s.spec.name, s.spec.model]));
	assert.equal(spawnedModels.captain, "zai/glm-5.4", "spawner receives the resolved model");
	assert.equal(spawnedModels.pinned, "zai/glm-5.4", "explicit ids reach the engine unchanged");
});

test("team_create refuses a member model outside the available models before any record or spawn", async () => {
	registry.resetRegistryForTesting();
	spawned.length = 0;
	const result = await createTool().execute(
		"call",
		{
			name: "badpin",
			objective: "test objective",
			members: [{ name: "scout", agent: "explorer", model: "zai/not-a-model" }],
		},
		undefined,
		undefined,
		{ sessionManager: { getSessionId: () => "sess-badpin" } },
	);
	assert.equal(result.isError, true, "refused");
	assert.match(
		result.content[0].text,
		/^Invalid model "zai\/not-a-model"\. Valid: primary, fast \(chain shorthands\), /,
		"the refusal is runDelegation's Invalid model text",
	);
	assert.match(result.content[0].text, /\(member "scout"\)$/, "naming the member");
	assert.equal(spawned.length, 0, "nothing spawned");
	assert.equal(registry.listDelegations().length, 0, "no registry row");
	assert.equal(registry.listExternalRuns().length, 0, "no fleet row");
	const teamsDir = path.join(HOME, "teams");
	const onDisk = existsSync(teamsDir) ? readdirSync(teamsDir) : [];
	assert.equal(
		onDisk.some((entry) => entry.startsWith("badpin-")),
		false,
		"no team written",
	);
});

test("an empty member model string is unset: no refusal, the member default lands in the record", async () => {
	registry.resetRegistryForTesting();
	spawned.length = 0;
	const result = await createTool().execute(
		"call",
		{
			name: "blankmodel",
			objective: "test objective",
			members: [
				{ name: "scout", agent: "explorer", model: "" },
				{ name: "scoutws", agent: "explorer", model: "   " },
			],
		},
		undefined,
		undefined,
		{ sessionManager: { getSessionId: () => "sess-blank" } },
	);
	assert.ok(result.details.teamId, "created, not refused");
	const delegationModels = Object.fromEntries(
		registry.listDelegations().map((r) => [r.handle, r.model]),
	);
	assert.equal(
		delegationModels.scout,
		"zai/glm-5.3-flash",
		"empty string resolves to the member default",
	);
	assert.equal(
		delegationModels.scoutws,
		"zai/glm-5.3-flash",
		"whitespace-only string resolves to the member default",
	);
});

test("team_respawn refuses a persisted spec whose member model no longer resolves, before any spawn", async () => {
	// What a killed parent leaves behind when the pin resolved at creation time
	// and its provider or chain has since gone away.
	const teamId = "oldpin-team";
	teamRuntime.writeTeamSpec(teamId, {
		name: "oldpin",
		objective: "test objective",
		members: [
			{ name: "scout", agent: "explorer", model: "zai/not-a-model" },
			{ name: "blankws", agent: "explorer", model: "   " },
		],
		status: "active",
		parentSession: "sess-oldpin",
	});
	const rehydrated = Object.fromEntries(
		(registry.getTeam(teamId)?.members ?? []).map((member) => [member.name, member.model]),
	);
	assert.equal(
		rehydrated.scout,
		"zai/not-a-model",
		"the rehydrated record keeps the stale pin for display",
	);
	assert.equal(
		rehydrated.blankws,
		"zai/glm-5.3-flash",
		"a whitespace-only pin displays as the member default, like every spawn path",
	);
	registry.resetRegistryForTesting();
	spawned.length = 0;
	const tools = [];
	team.registerTeam({ registerTool: (tool) => tools.push(tool) });
	const respawn = tools.find((tool) => tool.name === "team_respawn");
	try {
		const result = await respawn.execute("call", { team: teamId }, undefined, undefined, undefined);
		assert.equal(result.isError, true, "refused");
		assert.match(result.content[0].text, /^Invalid model "zai\/not-a-model"/);
		assert.equal(spawned.length, 0, "nothing spawned");
		assert.equal(registry.listDelegations().length, 0, "no registry row");
	} finally {
		rmSync(path.join(HOME, "teams", teamId), { recursive: true, force: true });
	}
});

test("member role prompt reads the persona from TORUS_ROOT", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "torus-agents-root-"));
	try {
		mkdirSync(path.join(root, "agents"), { recursive: true });
		writeFileSync(
			path.join(root, "agents", "reviewer.md"),
			[
				"---",
				"name: reviewer",
				"description: fixture persona",
				"chain: primary",
				"---",
				"",
				"FIXTURE-REVIEWER-BODY torus-root-persona-resolution-marker",
				"",
			].join("\n"),
		);
		const prev = process.env.TORUS_ROOT;
		process.env.TORUS_ROOT = root;
		try {
			const prompt = await teamRuntime._rolePromptForForTesting(
				{ name: "captain", agent: "reviewer" },
				"team-fixture",
				"fixture objective",
			);
			assert.ok(
				prompt.includes("FIXTURE-REVIEWER-BODY torus-root-persona-resolution-marker"),
				"role prompt carries the persona body resolved from TORUS_ROOT",
			);
			assert.ok(!prompt.includes("ROLE: reviewer"), "AGENT_NAME_RE match found a persona file");
		} finally {
			if (prev === undefined) delete process.env.TORUS_ROOT;
			else process.env.TORUS_ROOT = prev;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
