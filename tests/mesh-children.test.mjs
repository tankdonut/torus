import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Engine children join the session mesh: the child extension set loads the
// mesh extension, the spawn env labels the child's mesh kind (delegation
// children default to delegation; team members and serve-fired runs pass
// their own), and a real RPC-mode engine child registers in the project
// registry, receives a mesh send, and keeps the transcript evidence.
//
// The suite points TORUS_HOME at a fresh sandbox before importing the
// modules and scrubs TORUS_AGENT/TORUS_PLATFORM/TORUS_MESH (the
// resolve-ts-hook does not scrub them; the peer record, the platform gate,
// and the mesh knob all read them).
const HOME = mkdtempSync(path.join(tmpdir(), "torus-mesh-children-test-"));
const PREV = {};
for (const key of [
	"TORUS_HOME",
	"TORUS_AGENT",
	"TORUS_PLATFORM",
	"TORUS_MESH",
	"TORUS_MESH_KIND",
	"TORUS_CHILD_SESSIONS",
]) {
	PREV[key] = process.env[key];
	delete process.env[key];
}
process.env["TORUS_HOME"] = HOME;

after(() => {
	for (const [key, value] of Object.entries(PREV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(HOME, { recursive: true, force: true });
});

const { childExtensionArgs, engineChildEnv, resolveEngineBin } = await import(
	"../extensions/engine-child.ts"
);
const { childSessionsRoot, projectStateDir } = await import("../extensions/fsutil.ts");
const { syncBuiltinESMExports } = await import("node:module");
const registry = await import("../extensions/registry.ts");
const roster = await import("../extensions/roster/index.ts");
const delegation = await import("../extensions/delegation.ts");
const { RpcChild } = await import("../extensions/rpc.ts");
const meshState = await import("../extensions/mesh/state.ts");
const teamRuntime = await import("../extensions/team/team-runtime.ts");
const { listPeers, sendTo } = await import("../extensions/mesh/client.ts");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("childExtensionArgs loads the mesh extension in every engine child", () => {
	const args = childExtensionArgs(process.cwd());
	assert.ok(
		args.some((arg) => arg.endsWith(path.join("extensions", "mesh", "index.ts"))),
		"mesh missing from children: engine children must register as mesh peers",
	);
});

test("engineChildEnv carries TORUS_MESH_KIND per spawn flavor and strips an inherited value", () => {
	const ambient = process.env["TORUS_MESH_KIND"];
	delete process.env["TORUS_MESH_KIND"];
	try {
		assert.equal(
			engineChildEnv(undefined, undefined, "delegation")["TORUS_MESH_KIND"],
			"delegation",
		);
		assert.equal(
			engineChildEnv("critic", undefined, "member")["TORUS_MESH_KIND"],
			"member",
			"team member children label themselves as members",
		);
		assert.equal(
			engineChildEnv(undefined, "/run.log", "serve")["TORUS_MESH_KIND"],
			"serve",
			"serve-fired runs label themselves as serve",
		);
		process.env["TORUS_MESH_KIND"] = "serve";
		assert.equal(
			engineChildEnv()["TORUS_MESH_KIND"],
			undefined,
			"no flavor passed → an inherited value is stripped so it cannot mislabel the child",
		);
		assert.equal(
			engineChildEnv("critic", undefined, "")["TORUS_MESH_KIND"],
			undefined,
			"an empty flavor is no flavor",
		);
	} finally {
		if (ambient !== undefined) process.env["TORUS_MESH_KIND"] = ambient;
	}
});

// Spawn-boundary capture, the pattern engine-child.test.mjs established:
// child_process.spawn is patched for the duration and syncBuiltinESMExports()
// points the name-bound import in rpc.ts at the patch.

function fakeChild() {
	const child = new EventEmitter();
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.stdin = new EventEmitter();
	child.stdin.writable = true;
	child.pid = 42424;
	child.exitCode = null;
	child.signalCode = null;
	child.killed = false;
	child.kill = () => true;
	return child;
}

test("RpcChild folds meshKind into the child env", () => {
	const real = childProcess.spawn;
	const captured = [];
	childProcess.spawn = (_bin, _args, opts) => {
		captured.push(opts?.env);
		return fakeChild();
	};
	syncBuiltinESMExports();
	try {
		new RpcChild("torus-stub-engine", ["--mode", "rpc"], process.cwd(), { meshKind: "member" });
		new RpcChild("torus-stub-engine", ["--mode", "rpc"], process.cwd(), {});
	} finally {
		childProcess.spawn = real;
		syncBuiltinESMExports();
	}
	assert.equal(captured.length, 2);
	assert.equal(captured[0]["TORUS_MESH_KIND"], "member");
	assert.equal(captured[0]["TORUS_ENGINE_CHILD"], "1");
	assert.equal(captured[1]["TORUS_MESH_KIND"], undefined, "no meshKind → no TORUS_MESH_KIND");
});

/** Patch spawn, run the async body, capture every (bin, args, env) triple. */
async function captureSpawnsDuring(run) {
	const real = childProcess.spawn;
	const captured = [];
	childProcess.spawn = (bin, args, opts) => {
		const jsonMode = (args ?? []).includes("json");
		const child = fakeChild();
		if (jsonMode) setImmediate(() => child.emit("close", 0));
		captured.push({ bin, args, env: opts?.env });
		return child;
	};
	syncBuiltinESMExports();
	try {
		return { captured, result: await run() };
	} finally {
		childProcess.spawn = real;
		syncBuiltinESMExports();
	}
}

test("delegation spawns default the mesh flavor to delegation and honor options.meshKind", async () => {
	registry.resetRegistryForTesting();
	roster.resetFailureMemoForTesting();
	registry.setCustomSender(() => {});
	const previousBin = process.env["TORUS_ENGINE_BIN"];
	process.env["TORUS_ENGINE_BIN"] = "torus-stub-engine";
	try {
		const { captured } = await captureSpawnsDuring(() =>
			delegation.runDelegation(
				"builder",
				"mesh flavor probe",
				undefined,
				undefined,
				"sess-mesh-default",
			),
		);
		const rpcSpawns = captured.filter((s) => s.args.includes("rpc"));
		assert.ok(rpcSpawns.length > 0, "the rpc attempt must reach the spawn boundary");
		for (const spawnRecord of rpcSpawns) {
			assert.equal(
				spawnRecord.env["TORUS_MESH_KIND"],
				"delegation",
				"the mesh flavor defaults to delegation",
			);
			assert.equal(spawnRecord.env["TORUS_AGENT"], "builder");
		}
		const { captured: explicit } = await captureSpawnsDuring(() =>
			delegation.runDelegation(
				"builder",
				"mesh flavor probe",
				undefined,
				undefined,
				"sess-mesh-serve",
				null,
				null,
				true,
				true,
				{ meshKind: "serve" },
			),
		);
		const rpcExplicit = explicit.filter((s) => s.args.includes("rpc"));
		assert.ok(
			rpcExplicit.length > 0,
			"the explicit-flavor rpc attempt must reach the spawn boundary",
		);
		for (const spawnRecord of rpcExplicit) {
			assert.equal(spawnRecord.env["TORUS_MESH_KIND"], "serve", "options.meshKind must win");
		}
	} finally {
		if (previousBin === undefined) delete process.env["TORUS_ENGINE_BIN"];
		else process.env["TORUS_ENGINE_BIN"] = previousBin;
		registry.resetRegistryForTesting();
		roster.resetFailureMemoForTesting();
	}
});

test("spawnMember labels its engine child as a mesh member", async () => {
	// Mirrors the delegation-kind capture above, one notch shallower: the
	// member's first engine child is constructed synchronously inside
	// spawnMember, so the spawn-boundary patch sees its env without a full
	// team spawn. The patched fake child never speaks RPC, so the supervisor
	// bootstrap fails harmlessly; stop() runs before the fallback loop could
	// retry spawns, and the model-failure memo it may touch is reset below.
	const real = childProcess.spawn;
	const captured = [];
	childProcess.spawn = (_bin, _args, opts) => {
		captured.push(opts?.env);
		return fakeChild();
	};
	syncBuiltinESMExports();
	const previousBin = process.env["TORUS_ENGINE_BIN"];
	process.env["TORUS_ENGINE_BIN"] = "torus-stub-engine";
	let handle = null;
	try {
		handle = teamRuntime.spawnMember(
			`mesh-member-capture-${process.pid}`,
			{ name: "probe", agent: "builder" },
			"mesh kind probe",
			() => {},
			() => {},
		);
		handle.stop();
	} finally {
		childProcess.spawn = real;
		syncBuiltinESMExports();
		if (previousBin === undefined) delete process.env["TORUS_ENGINE_BIN"];
		else process.env["TORUS_ENGINE_BIN"] = previousBin;
		roster.resetFailureMemoForTesting();
	}
	assert.ok(captured.length > 0, "the member's engine child reached the spawn boundary");
	assert.equal(
		captured[0]["TORUS_MESH_KIND"],
		"member",
		"team-member children label themselves as members at the spawn boundary",
	);
	rmSync(path.join(projectStateDir(), "teams", `mesh-member-capture-${process.pid}`), {
		recursive: true,
		force: true,
	});
});

test("a real engine child joins the mesh, receives a send, and drops out when killed", async () => {
	const PROBE = `MESH-CHILDREN-PROBE-${process.pid}`;
	const child = new RpcChild(
		resolveEngineBin(),
		["--mode", "rpc", "--model", "zai/glm-5.3-flash", ...childExtensionArgs(process.cwd())],
		process.cwd(),
		{ meshKind: "delegation" },
	);
	let record = null;
	try {
		const state = await child.getState();
		const data = state["data"];
		const sessionId = typeof data === "object" && data !== null ? data["sessionId"] : undefined;
		assert.ok(
			typeof sessionId === "string" && sessionId.length > 0,
			`the child must report a session; stderr: ${child.stderrText.slice(0, 400)}`,
		);
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			record = meshState.readRegistry().find((peer) => peer.id === sessionId);
			if (record) break;
			await sleep(150);
		}
		assert.ok(
			record,
			`the child must appear in the project mesh registry; stderr: ${child.stderrText.slice(0, 600)}`,
		);
		assert.equal(
			record.kind,
			"delegation",
			"a delegation-spawned child labels itself as delegation",
		);
		assert.equal(record.pid, child.pid, "the peer record carries the child's pid");

		const sendResult = await sendTo(record, [{ type: "message", text: PROBE }]);
		assert.deepEqual(sendResult, { outcome: "delivered" });

		// The delivered text reaches the child's transcript: the redirected
		// child-sessions root holds the session file, and the steered user
		// message lands in it once the run starts.
		const sessionsRoot = childSessionsRoot();
		const transcriptDeadline = Date.now() + 30_000;
		let found = false;
		while (Date.now() < transcriptDeadline && !found) {
			try {
				for (const name of readdirSync(sessionsRoot)) {
					if (
						name.endsWith(".jsonl") &&
						readFileSync(path.join(sessionsRoot, name), "utf8").includes(PROBE)
					) {
						found = true;
						break;
					}
				}
			} catch {
				// root not created yet
			}
			if (!found) await sleep(300);
		}
		assert.ok(
			found,
			`the child's transcript must contain the delivered text; stderr: ${child.stderrText.slice(-800)}`,
		);
	} finally {
		child.kill();
		await Promise.race([child.exited, sleep(10_000)]);
	}

	// Failure path: the killed child's stale entry sweeps out of the registry
	// and a send to the stale record reads offline.
	meshState.sweepRegistry(registry.pidAlive);
	const live = listPeers("");
	assert.ok(
		!live.some((peer) => record && peer.id === record.id),
		"the killed child must drop out of the live peer list",
	);
	assert.equal(live.length, 0, "no live peers remain");
	const stale = await sendTo(record, [{ type: "message", text: "after death" }]);
	assert.equal(stale.outcome, "offline", "a send to the stale record is offline");
});
