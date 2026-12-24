import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const { runDoctorChecks, formatDoctorReport } = await import("../extensions/doctor/index.ts");
const { GH_NOT_FOUND_MESSAGE, UPGRADE_MESSAGE } = await import("../extensions/tracker/github.ts");

const CHECK_ORDER = [
	"torus",
	"engine",
	"provider auth",
	"default provider",
	"mcp servers",
	"lsp",
	"ast-grep",
	"toolchain",
	"tmux",
	"git identity",
	"github",
	"torus state",
	"sandbox",
	"platform",
];

const GH_LOGGED_OUT = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "gh version 2.106.1 (stub)"; exit 0; fi
exit 1
`;

const GH_LOGGED_IN = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "gh version 2.106.1 (stub)"; exit 0; fi
if [ "$*" = "auth status" ]; then exit 0; fi
exit 1
`;

const GH_BELOW_FLOOR = `#!/bin/sh
echo "gh version 2.63.0"
exit 0
`;

// Shaped like the real output: the host on its own line, then the account's status.
const GH_AUTH_REFUSED = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "gh version 2.106.1 (stub)"; exit 0; fi
if [ "$*" = "auth status" ]; then
	echo "github.com" >&2
	echo "  X boom" >&2
	exit 1
fi
exit 1
`;

/** Put a stand-in `gh` into a fixture's `stubBin`, first on the PATH the doctor runs under, so no case consults the host's gh. */
function writeGhStub(stubBin, script) {
	const file = path.join(stubBin, "gh");
	writeFileSync(file, script);
	chmodSync(file, 0o755);
}

// The host's git, resolved once here while the PATH is still the host's own.
// The fixture's `git` stand-in execs it by that absolute path (`exec git`
// would resolve to the stand-in itself), so the doctor keeps getting real
// git answers through a stub that records what it was asked.
const REAL_GIT = execFileSync("which", ["git"], { encoding: "utf8" }).trim();

// Each call appends one record to $GIT_STUB_LOG: the argument count, then one
// argument per line.
const GIT_STUB = `#!/bin/sh
{
	echo "$#"
	for arg in "$@"; do printf '%s\\n' "$arg"; done
} >> "$GIT_STUB_LOG"
exec "${REAL_GIT}" "$@"
`;

function gitStubCalls(fx) {
	const log = path.join(fx.base, "git-stub.log");
	if (!existsSync(log)) return [];
	const lines = readFileSync(log, "utf8").split("\n");
	const calls = [];
	for (let i = 0; lines[i]; ) {
		const argc = Number(lines[i]);
		calls.push(lines.slice(i + 1, i + 1 + argc));
		i += argc + 1;
	}
	return calls;
}

function fixture() {
	const base = mkdtempSync(path.join(tmpdir(), "doctor-state-"));
	const repoRoot = path.join(base, "repo");
	mkdirSync(path.join(repoRoot, "extensions", "mcp"), { recursive: true });
	writeFileSync(path.join(repoRoot, "extensions", "mcp", "index.ts"), "export {};\n");
	writeFileSync(path.join(base, "package.json"), JSON.stringify({ version: "9.9.9" }));
	const agentDir = path.join(base, "agent");
	mkdirSync(agentDir);
	writeFileSync(path.join(agentDir, "auth.json"), "{}\n");
	writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "stub-provider" }),
	);
	const homeDir = path.join(base, "home");
	mkdirSync(homeDir);
	const stubBin = path.join(base, "bin");
	mkdirSync(stubBin);
	writeFileSync(path.join(stubBin, "which"), "#!/bin/sh\nexit 0\n");
	chmodSync(path.join(stubBin, "which"), 0o755);
	const git = path.join(stubBin, "git");
	writeFileSync(git, GIT_STUB);
	chmodSync(git, 0o755);
	writeGhStub(stubBin, GH_LOGGED_OUT);
	return { base, repoRoot, agentDir, homeDir, stubBin };
}

async function withEnv(overrides, run) {
	const saved = new Map();
	const unset = new Set();
	for (const [name, value] of Object.entries(overrides)) {
		if (Object.hasOwn(process.env, name)) saved.set(name, process.env[name]);
		else unset.add(name);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	try {
		return await run();
	} finally {
		for (const [name, value] of saved) process.env[name] = value;
		for (const name of unset) delete process.env[name];
	}
}

function doctorEnv(fx) {
	return {
		TORUS_ROOT: fx.base,
		PI_CODING_AGENT_DIR: fx.agentDir,
		TORUS_HOME: fx.homeDir,
		PATH: `${fx.stubBin}${path.delimiter}${process.env.PATH ?? ""}`,
		TMUX: undefined,
		ASDF_DATA_DIR: undefined,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_AUTHOR_NAME: undefined,
		GIT_AUTHOR_EMAIL: undefined,
		GIT_COMMITTER_NAME: undefined,
		GIT_COMMITTER_EMAIL: undefined,
		GIT_STUB_LOG: path.join(fx.base, "git-stub.log"),
	};
}

/**
 * The PATH the doctor runs under with gh nowhere on it: the fixture's `stubBin`
 * first, then only the host directories that hold no gh. The host often
 * carries a gh of its own, so removing the stub alone would hand the doctor
 * the real one; emptying the PATH instead would hide which too, and the
 * lookups it then fails are cached for every case after it.
 */
function pathWithoutGh(fx) {
	const hostDirs = (process.env.PATH ?? "")
		.split(path.delimiter)
		.filter((dir) => !existsSync(path.join(dir, "gh")));
	return [fx.stubBin, ...hostDirs].join(path.delimiter);
}

test("full check set resolves in the documented order with stable statuses and details", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.base, { recursive: true, force: true }));
	const promise = withEnv(doctorEnv(fx), () =>
		runDoctorChecks(fx.repoRoot, process.execPath, "0.0.0-never"),
	);
	assert.ok(promise instanceof Promise, "runDoctorChecks is async");
	const checks = await promise;
	assert.deepEqual(
		checks.map((check) => check.name),
		CHECK_ORDER,
	);
	const byName = Object.fromEntries(checks.map((check) => [check.name, check]));
	assert.equal(byName.torus.status, "ok");
	assert.equal(byName.torus.detail, "torus 9.9.9 (pi@0.0.0-never)");
	assert.equal(byName.engine.status, "warn");
	assert.match(byName.engine.detail, /^running v\S+, package\.json pins 0\.0\.0-never$/);
	assert.equal(byName["provider auth"].status, "ok");
	assert.equal(byName["provider auth"].detail, "auth.json present");
	assert.equal(byName["default provider"].status, "ok");
	assert.equal(byName["default provider"].detail, "stub-provider");
	assert.equal(byName["mcp servers"].status, "ok");
	assert.equal(byName["mcp servers"].detail, "context7 + grep_app registered in-session");
	assert.equal(byName.lsp.status, "ok");
	assert.equal(byName.lsp.detail, "typescript-language-server on PATH");
	assert.equal(byName["ast-grep"].status, "ok");
	assert.equal(byName["ast-grep"].detail, "sg on PATH");
	assert.equal(byName.toolchain.status, "ok");
	assert.equal(byName.toolchain.detail, path.join(fx.homeDir, "asdf"));
	assert.equal(byName.tmux.status, "warn");
	assert.equal(byName.tmux.detail, "installed but not in a tmux session (no live panes)");
	assert.equal(byName["git identity"].status, "warn");
	assert.equal(
		byName["git identity"].detail,
		"no commit identity: set user.name and user.email, or GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL",
	);
	assert.equal(byName.github.status, "warn");
	assert.equal(byName.github.detail, "not authenticated: set GH_TOKEN or run gh auth login");
	assert.equal(byName["torus state"].status, "ok");
	assert.equal(byName["torus state"].detail, `${fx.homeDir} writable`);
	assert.equal(byName.sandbox.status, "warn");
	assert.equal(byName.sandbox.detail, "extension not loaded");
	assert.equal(byName.platform.status, "ok");
	assert.equal(byName.platform.detail, "no gate decisions recorded");
	const report = formatDoctorReport(checks);
	assert.match(report, /^torus doctor — 14 checks: 0 fail, 5 warn/);
	assert.equal(report.split("\n").length, 15);
});

test("engine check reports ok when the pin matches the running version", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.base, { recursive: true, force: true }));
	const running = execFileSync(process.execPath, ["--version"], { encoding: "utf8" }).trim();
	const checks = await withEnv(doctorEnv(fx), () =>
		runDoctorChecks(fx.repoRoot, process.execPath, running),
	);
	const engine = checks.find((check) => check.name === "engine");
	assert.equal(engine.status, "ok");
	assert.equal(engine.detail, running);
});

test("failure paths: missing engine binary, missing mcp dir, empty agent dir, unwritable state", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.base, { recursive: true, force: true }));
	const emptyRepo = path.join(fx.base, "empty-repo");
	mkdirSync(emptyRepo);
	const emptyAgent = path.join(fx.base, "empty-agent");
	mkdirSync(emptyAgent);
	const blockedFile = path.join(fx.base, "blocked");
	writeFileSync(blockedFile, "not a directory\n");
	const engineBin = path.join(fx.base, "no-such-engine");
	const checks = await withEnv(
		{ ...doctorEnv(fx), PI_CODING_AGENT_DIR: emptyAgent, TORUS_HOME: blockedFile },
		() => runDoctorChecks(emptyRepo, engineBin, "0.0.0-never"),
	);
	const byName = Object.fromEntries(checks.map((check) => [check.name, check]));
	assert.equal(byName.engine.status, "fail");
	assert.equal(byName.engine.detail, `could not run ${engineBin} --version`);
	assert.equal(byName["provider auth"].status, "fail");
	assert.equal(
		byName["provider auth"].detail,
		"auth.json missing — run /login zai or /login opencode-go or /login radius",
	);
	assert.equal(byName["default provider"].status, "warn");
	assert.equal(byName["default provider"].detail, "settings.json unreadable");
	assert.equal(byName["mcp servers"].status, "fail");
	assert.equal(byName["mcp servers"].detail, "extensions/mcp missing");
	assert.equal(byName["torus state"].status, "fail");
	assert.match(byName["torus state"].detail, /^.*not writable: /);
});

test("github: an authenticated gh above the floor is ok", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.base, { recursive: true, force: true }));
	writeGhStub(fx.stubBin, GH_LOGGED_IN);
	const checks = await withEnv(doctorEnv(fx), () =>
		runDoctorChecks(fx.repoRoot, process.execPath, "0.0.0-never"),
	);
	const github = checks.find((check) => check.name === "github");
	assert.equal(github.status, "ok");
	assert.equal(github.detail, "gh 2.106.1, authenticated");
});

test("github: a gh below the tracker's floor warns with the upgrade message", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.base, { recursive: true, force: true }));
	writeGhStub(fx.stubBin, GH_BELOW_FLOOR);
	const checks = await withEnv(doctorEnv(fx), () =>
		runDoctorChecks(fx.repoRoot, process.execPath, "0.0.0-never"),
	);
	const github = checks.find((check) => check.name === "github");
	assert.equal(github.status, "warn");
	assert.equal(github.detail, `gh 2.63.0: ${UPGRADE_MESSAGE}`);
});

test("github: a gh missing from the PATH warns with the install message", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.base, { recursive: true, force: true }));
	rmSync(path.join(fx.stubBin, "gh"));
	const checks = await withEnv({ ...doctorEnv(fx), PATH: pathWithoutGh(fx) }, () =>
		runDoctorChecks(fx.repoRoot, process.execPath, "0.0.0-never"),
	);
	const github = checks.find((check) => check.name === "github");
	assert.equal(github.status, "warn");
	assert.equal(github.detail, GH_NOT_FOUND_MESSAGE);
});

test("github: an unauthenticated gh warns with the first line gh printed", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.base, { recursive: true, force: true }));
	writeGhStub(fx.stubBin, GH_AUTH_REFUSED);
	const checks = await withEnv(doctorEnv(fx), () =>
		runDoctorChecks(fx.repoRoot, process.execPath, "0.0.0-never"),
	);
	const github = checks.find((check) => check.name === "github");
	assert.equal(github.status, "warn");
	assert.equal(github.detail, "not authenticated: set GH_TOKEN or run gh auth login; gh: X boom");
});

test("git identity: the identity a commit would carry from the environment is ok", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.base, { recursive: true, force: true }));
	const checks = await withEnv(
		{ ...doctorEnv(fx), GIT_AUTHOR_NAME: "torus", GIT_AUTHOR_EMAIL: "torus@example.com" },
		() => runDoctorChecks(fx.repoRoot, process.execPath, "0.0.0-never"),
	);
	const identity = checks.find((check) => check.name === "git identity");
	assert.equal(identity.status, "ok");
	assert.equal(identity.detail, "torus <torus@example.com>");
});

test("git identity: the probe asks git for the author ident with config-only resolution", async (t) => {
	const fx = fixture();
	t.after(() => rmSync(fx.base, { recursive: true, force: true }));
	await withEnv(doctorEnv(fx), () => runDoctorChecks(fx.repoRoot, process.execPath, "0.0.0-never"));
	assert.deepEqual(gitStubCalls(fx), [
		["-C", fx.repoRoot, "-c", "user.useConfigOnly=true", "var", "GIT_AUTHOR_IDENT"],
	]);
});
