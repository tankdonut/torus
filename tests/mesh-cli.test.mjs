import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// torus message CLI verb invariants: the launcher-level verb resolves the
// target from the CURRENT project's mesh registry (cwd + TORUS_HOME derived,
// the same derivation the session side uses), sends the joined text over the
// shared mesh client, prints one outcome line per send in the torus_message
// dialect, and exits 0 only on delivered. The spawn-level test drives the
// real launcher end to end: registry and secret derive from the same cwd +
// TORUS_HOME in both the suite (listener) and the spawned CLI.
//
// The suite points TORUS_HOME at a fresh sandbox before importing the
// modules and scrubs TORUS_AGENT/TORUS_PLATFORM/TORUS_MESH (the
// resolve-ts-hook does not scrub them).
const HOME = mkdtempSync(path.join(tmpdir(), "torus-mesh-cli-test-"));
const PREV = {};
for (const key of ["TORUS_HOME", "TORUS_AGENT", "TORUS_PLATFORM", "TORUS_MESH"]) {
	PREV[key] = process.env[key];
	delete process.env[key];
}
process.env.TORUS_HOME = HOME;

const state = await import("../extensions/mesh/state.ts");
const { runMeshCli } = await import("../extensions/mesh/cli.ts");
const { startMeshListener } = await import("../extensions/mesh/server.ts");
const { writeJson } = await import("../extensions/fsutil.ts");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const registryPath = () => path.join(state.meshStateDir(), "registry.json");
const setRegistry = (peers) => writeJson(registryPath(), { peers });

const mkPeer = (id, overrides = {}) => ({
	id,
	project: "proj",
	cwd: process.cwd(),
	pid: process.pid,
	title: `session ${id}`,
	kind: "interactive",
	agent: "leader",
	model: "glm-test",
	sock: state.meshSocketPath(id),
	startedAt: 1_800_000_000_000,
	subscriptions: [],
	...overrides,
});

const listeners = [];
const startPeer = async (id) => {
	const sent = [];
	const handle = startMeshListener({
		pi: { sendUserMessage: (text, options) => sent.push({ text, options }) },
		ctx: { sessionManager: { getSessionId: () => id } },
	});
	await handle.ready;
	listeners.push(handle);
	return { handle, sent };
};

/** A registry-visible stand-in socket: an existing file is enough for listPeers. */
const plantSocket = (id) => {
	const sock = state.meshSocketPath(id);
	writeFileSync(sock, "");
	return sock;
};

// runMeshCli writes straight to process.stdout/stderr, so each call is
// wrapped to capture both streams (the config-cli suite's pattern).
async function captureRun(args) {
	const stdout = [];
	const stderr = [];
	const realOut = process.stdout.write;
	const realErr = process.stderr.write;
	process.stdout.write = (chunk) => {
		stdout.push(String(chunk));
		return true;
	};
	process.stderr.write = (chunk) => {
		stderr.push(String(chunk));
		return true;
	};
	try {
		const code = await runMeshCli(args);
		return { code, stdout: stdout.join(""), stderr: stderr.join("") };
	} finally {
		process.stdout.write = realOut;
		process.stderr.write = realErr;
	}
}

/**
 * The real launcher with a scrubbed env: TORUS_STATE_DIR/TORUS_ROOT/engine
 * overrides must not redirect the child's payload resolution, and ambient
 * TORUS_AGENT/TORUS_PLATFORM/TORUS_MESH must not reach the CLI. The cwd is
 * the suite's cwd, so the CLI derives the same project state dir as the
 * fixture listener's registry. Async spawn on purpose: the suite process
 * owns the fixture listener, and a spawnSync here would freeze its event
 * loop — the listener could not answer the child's frames.
 */
function spawnLauncher(args) {
	const env = { ...process.env, TORUS_HOME: HOME };
	for (const key of [
		"TORUS_STATE_DIR",
		"TORUS_ROOT",
		"TORUS_ENGINE",
		"TORUS_ENGINE_BIN",
		"TORUS_PI_BIN",
		"TORUS_ENGINE_CHILD",
		"TORUS_AGENT",
		"TORUS_PLATFORM",
		"TORUS_MESH",
	]) {
		delete env[key];
	}
	const child = spawn(process.execPath, [path.join(ROOT, "runtime", "bin", "torus.mjs"), ...args], {
		cwd: process.cwd(),
		env,
	});
	const killTimer = setTimeout(() => child.kill("SIGKILL"), 20000);
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("close", (code) => {
			clearTimeout(killTimer);
			resolve({ code, stdout, stderr });
		});
	});
}

// --help boots the real engine, which writes agent-dir files at startup;
// point PI_CODING_AGENT_DIR at a temp home so the spawn stays hermetic.
const AGENT_DIR = mkdtempSync(path.join(tmpdir(), "torus-mesh-cli-help-"));

after(async () => {
	for (const handle of listeners) handle.close();
	for (const [key, value] of Object.entries(PREV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(HOME, { recursive: true, force: true });
	rmSync(AGENT_DIR, { recursive: true, force: true });
});

test("happy path: resolves the id, delivers, and the listener injects the exact text", async () => {
	const alpha = await startPeer("alpha-cli");
	setRegistry([mkPeer("alpha-cli", { sock: alpha.handle.sockPath })]);
	// runMeshCli awaits the send, so test-runner frames interleave into the
	// captured stream; the outcome line is the call's last write, hence endsWith.
	const { code, stdout, stderr } = await captureRun(["alpha-cli", "hello"]);
	assert.equal(code, 0);
	assert.ok(stdout.endsWith("session alpha-cli: delivered\n"), `stdout: ${JSON.stringify(stdout)}`);
	assert.equal(stderr, "");
	assert.equal(alpha.sent.length, 1);
	assert.equal(
		alpha.sent[0].text,
		'[torus mesh] from "operator via torus message" (id: operator-cli)\n\nhello',
	);
	assert.deepEqual(alpha.sent[0].options, { deliverAs: "steer" });
});

test("an ambiguous prefix lists the candidates and exits 1", async () => {
	plantSocket("worker-1");
	plantSocket("worker-2");
	setRegistry([mkPeer("worker-1"), mkPeer("worker-2")]);
	// No awaits before the outcome write: nothing interleaves into stdout.
	const { code, stdout } = await captureRun(["worker", "hello"]);
	assert.equal(code, 1);
	assert.equal(
		stdout,
		'refused: "worker" matches several peers; pick one: worker-1 "session worker-1", worker-2 "session worker-2"\n',
	);
});

test("an unknown target reports offline and exits 1", async () => {
	plantSocket("solo-cli");
	setRegistry([mkPeer("solo-cli")]);
	const { code, stdout } = await captureRun(["nobody", "hello"]);
	assert.equal(code, 1);
	assert.ok(stdout.endsWith("nobody: offline\n"), `stdout: ${JSON.stringify(stdout)}`);
});

test("fewer than two args prints the usage line to stderr and exits 1", async () => {
	for (const args of [[], ["alpha-cli"]]) {
		const { code, stdout, stderr } = await captureRun(args);
		assert.equal(code, 1);
		assert.equal(stdout, "");
		assert.equal(stderr, "Usage: torus message <session> <text>\n");
	}
});

test("an over-size text is refused locally with no injection and exits 1", async () => {
	const chunky = await startPeer("chunky-cli");
	setRegistry([mkPeer("chunky-cli", { sock: chunky.handle.sockPath })]);
	const { code, stdout } = await captureRun(["chunky-cli", "x".repeat(40000)]);
	assert.equal(code, 1);
	assert.match(stdout, /session chunky-cli: refused \(/);
	assert.match(stdout, /SIZE_CAP/);
	assert.equal(chunky.sent.length, 0, "the refusal happened before any injection");
});

test("the kill switch: TORUS_MESH=0 exits 1, names the knob, and touches nothing", async () => {
	// A planted registry peer with a plain-file socket: with the knob check
	// missing, the CLI walks the registry and answers "offline" on stdout;
	// with it, the registry walk never happens at all.
	const sock = plantSocket("knob-off");
	setRegistry([mkPeer("knob-off")]);
	process.env.TORUS_MESH = "0";
	try {
		const { code, stdout, stderr } = await captureRun(["knob-off", "hello"]);
		assert.equal(code, 1);
		assert.equal(stdout, "", "no outcome lines: the registry walk never happens");
		assert.match(stderr, /TORUS_MESH=0/);
		assert.match(stderr, /mesh\.enabled/);
		assert.deepEqual(
			state.readRegistry().map((peer) => peer.id),
			["knob-off"],
			"the registry is untouched",
		);
		assert.ok(existsSync(sock), "no socket contact");
	} finally {
		delete process.env.TORUS_MESH;
	}
});

test("spawn-level: the real launcher dispatches torus message end to end", async () => {
	const spawn = await startPeer("spawn-cli");
	setRegistry([mkPeer("spawn-cli", { sock: spawn.handle.sockPath })]);
	const run = await spawnLauncher(["message", "spawn-cli", "hello"]);
	assert.equal(run.code, 0, `launcher failed: ${run.stderr}`);
	assert.equal(run.stdout, "session spawn-cli: delivered\n");
	assert.equal(spawn.sent.length, 1);
	assert.equal(
		spawn.sent[0].text,
		'[torus mesh] from "operator via torus message" (id: operator-cli)\n\nhello',
	);
});

test("torus --help documents the message verb", () => {
	const env = { ...process.env, TORUS_HOME: HOME, PI_CODING_AGENT_DIR: AGENT_DIR };
	for (const key of ["TORUS_ROOT", "TORUS_ENGINE", "TORUS_ENGINE_BIN", "TORUS_PI_BIN"]) {
		delete env[key];
	}
	const run = spawnSync(
		process.execPath,
		[path.join(ROOT, "runtime", "bin", "torus.mjs"), "--help"],
		{
			encoding: "utf8",
			env,
			timeout: 30000,
		},
	);
	assert.equal(run.status, 0, `--help failed: ${run.stderr}`);
	assert.ok(
		run.stdout.includes("torus message <session> <text>"),
		"--help must carry the message verb line",
	);
});
