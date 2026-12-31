// A QA harness for launcher-driven engine sessions: spawn a real torus
// session with a redirected session dir, kick registration, deliver via the
// `torus message` CLI, and grep the transcript after graceful shutdown.
//
// Engine facts this encodes, each learned the hard way in the mesh retro:
// - PI_CODING_AGENT_SESSION_DIR (not PI_CODING_AGENT_DIR) is the session
//   storage override.
// - RPC-mode transcripts flush at session end, never per entry: grep
//   transcripts only after closeSession().
// - spawnSync from a process that owns a fixture listener freezes its event
//   loop (the listener cannot answer the child): always async spawn.
// - An engine session registers lazily on the FIRST RPC command — kick it
//   with get_state frames or it binds nothing.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const SCRUBBED = [
	"TORUS_STATE_DIR",
	"TORUS_SCRATCH_DIR",
	"TORUS_ROOT",
	"TORUS_ENGINE_BIN",
	"TORUS_ENGINE",
	"TORUS_AGENT",
	"PI_SESSION_FILE",
	"PI_SESSION_ID",
];

export function scrubbedEnv(extra = {}) {
	const env = { ...process.env, ...extra };
	for (const key of SCRUBBED) delete env[key];
	return env;
}

export function spawnLauncherSession({ root, projectDir, sessionDir, home, extraEnv = {} }) {
	return spawn(process.execPath, [path.join(root, "runtime/bin/torus.mjs"), "--mode", "rpc"], {
		cwd: projectDir,
		env: scrubbedEnv({ TORUS_HOME: home, PI_CODING_AGENT_SESSION_DIR: sessionDir, ...extraEnv }),
		stdio: ["pipe", "pipe", "pipe"],
	});
}

export function kickRegistration(child, id) {
	try {
		child.stdin.write(`${JSON.stringify({ type: "get_state", id })}\n`);
	} catch {}
}

export function poll(fn, ms, intervalMs = 500) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		const value = fn();
		if (value) return value;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, intervalMs);
	}
	return null;
}

export function waitFor(fn, ms, what) {
	const value = poll(fn, ms);
	if (!value) throw new Error(`timeout waiting for ${what}`);
	return value;
}

export function meshStateDir(home, marker) {
	const stateRoot = path.join(home, "state");
	if (!existsSync(stateRoot)) return null;
	const key = readdirSync(stateRoot).find((k) => k.includes(marker));
	return key ? path.join(stateRoot, key, "mesh") : null;
}

export function readRegistry(meshDir) {
	const regPath = path.join(meshDir, "registry.json");
	if (!existsSync(regPath)) return null;
	return JSON.parse(readFileSync(regPath, "utf8"));
}

export function runLauncherCli({ root, projectDir, home }, args) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [path.join(root, "runtime/bin/torus.mjs"), ...args], {
			cwd: projectDir,
			env: scrubbedEnv({ TORUS_HOME: home }),
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => {
			out += String(d);
		});
		child.stderr.on("data", (d) => {
			err += String(d);
		});
		child.on("close", (code) => resolve({ code, out, err }));
	});
}

export function searchJsonlTree(dir, text) {
	const files = (function walk(d) {
		if (!existsSync(d)) return [];
		return readdirSync(d, { withFileTypes: true }).flatMap((e) =>
			e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)],
		);
	})(dir).filter((f) => f.endsWith(".jsonl"));
	for (const f of files) {
		if (readFileSync(f, "utf8").includes(text)) return f;
	}
	return null;
}

// Graceful teardown: stdin close first, then SIGTERM, then SIGKILL — an
// engine in an active turn stays alive past stdin close, and SIGTERM is the
// last chance for a transcript flush.
export async function closeSession(child, log = () => {}) {
	child.stdin.end();
	const closed = new Promise((r) => child.on("close", r));
	const winner = await Promise.race([closed, delay(20_000).then(() => "timeout")]);
	if (winner === "timeout") {
		log("- engine did not exit on stdin close within 20s, SIGTERM");
		child.kill("SIGTERM");
		const again = await Promise.race([closed, delay(10_000).then(() => "timeout")]);
		if (again === "timeout") {
			log("- still alive, SIGKILL");
			child.kill("SIGKILL");
			await closed;
		}
	}
	await delay(1500);
}

function delay(ms) {
	return new Promise((r) => setTimeout(r, ms));
}
