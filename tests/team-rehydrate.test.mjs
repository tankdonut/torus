import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Startup cost of team rehydration. Every scanStateTeams() pass starts with a
// readdir of the state root and then walks every project's teams/ dir, so the
// sweep is priced by the machine's accumulated team dirs, not by its live teams.
// Registering the tools must not sweep at all (the first team read does), and
// rehydrating N teams must not sweep N times. Env is set before the imports
// (each test file is its own process under node --test), same contract as
// team-durability.test.mjs.

const HOME = mkdtempSync(path.join(tmpdir(), "torus-team-rehydrate-test-"));
process.env.TORUS_HOME = HOME;
process.env.TORUS_NOTIFY = "0";
process.env.TORUS_TMUX = "0";
const STATE_ROOT = path.join(HOME, "state");

const realReaddirSync = fs.readdirSync;
let stateRootReads = 0;
fs.readdirSync = (dir, ...rest) => {
	if (dir === STATE_ROOT) stateRootReads += 1;
	return realReaddirSync.call(fs, dir, ...rest);
};
syncBuiltinESMExports();

const runtime = await import("../extensions/team/team-runtime.ts");
const registry = await import("../extensions/registry.ts");
const team = await import("../extensions/team/index.ts");

registry.setCustomSender(() => {});
team.setMemberSpawnerForTesting(null);

after(() => {
	fs.readdirSync = realReaddirSync;
	syncBuiltinESMExports();
	rmSync(HOME, { recursive: true, force: true });
});

async function statusText(registered, teamId) {
	const status = registered.find((t) => t.name === "team_status");
	assert.ok(status, "team_status tool must be registered");
	const result = await status.execute("call", { team: teamId });
	return result.content[0].text;
}

test("registerTeam defers the state-tree sweep to the first team read and sweeps it once", async () => {
	for (let i = 0; i < 3; i += 1) {
		runtime.writeTeamSpec(`real-${i}`, {
			name: `Real ${i}`,
			objective: "standing objective",
			members: [{ name: "worker", agent: "builder" }],
			project: "--real-project--",
		});
	}

	const registered = [];
	stateRootReads = 0;
	team.registerTeam({ registerTool: (tool) => registered.push(tool) });
	assert.equal(stateRootReads, 0, "registering the tools must not sweep the state tree");

	assert.match(await statusText(registered, "real-1"), /Real 1/);
	assert.equal(stateRootReads, 1, "the whole rehydration shares one sweep");
	assert.match(await statusText(registered, "real-2"), /Real 2/);
	assert.equal(stateRootReads, 1, "later reads reuse the rehydrated records");
});
