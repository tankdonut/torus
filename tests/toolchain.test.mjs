import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";

// --- fixture tree -----------------------------------------------------------
// The toolchain extension resolves from real paths, so the fixture is a temp
// checkout with a .tool-versions file, a temp TORUS_HOME, and a temp
// ASDF_DATA_DIR holding one fake install (the toolchain-resolve fixture shape).

const tempRoots = [];
const makeTempDir = (prefix) => {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
};

const homeDir = makeTempDir("torus-toolchain-home-");
const dataDir = makeTempDir("torus-toolchain-data-");
const fixtureCwd = makeTempDir("torus-toolchain-cwd-");
const onlyInstalledCwd = makeTempDir("torus-toolchain-ok-");
const installBin = path.join(dataDir, "installs", "mytool", "1.2.3", "bin");

const previousCwd = process.cwd();
const savedEnv = {};
const ENV_KEYS = [
	"TORUS_HOME",
	"ASDF_DATA_DIR",
	"TORUS_TOOLCHAIN",
	"TORUS_PATHMASK",
	"TORUS_SANDBOX",
	"PI_CODING_AGENT_DIR",
	"GOPATH",
	"npm_config_cache",
];

before(() => {
	mkdirSync(installBin, { recursive: true });
	writeFileSync(path.join(fixtureCwd, ".tool-versions"), "mytool 1.2.3\nghost 9.9.9\n");
	writeFileSync(path.join(onlyInstalledCwd, ".tool-versions"), "mytool 1.2.3\n");
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	process.env.TORUS_HOME = homeDir;
	process.env.ASDF_DATA_DIR = dataDir;
	delete process.env.GOPATH;
	delete process.env.npm_config_cache;
	process.chdir(fixtureCwd);
	initTheme("dark");
});

after(() => {
	process.chdir(previousCwd);
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

// --- shared seams -----------------------------------------------------------

const BASH_SPAWN_KEY = Symbol.for("torus.bash-spawn.v1");
const freshSlot = () => ({ contributors: [], registered: false });
const sharedSlot = () => globalThis[BASH_SPAWN_KEY];

const { setSharedState } = await import("../extensions/shared-state.ts");
const { registerBashTool, setBashSpawnContributor } = await import("../extensions/bash-spawn.ts");
const { registerPathmask } = await import("../extensions/pathmask/index.ts");
const { default: registerToolchain, PLATFORM_SUPPORT } = await import(
	"../extensions/toolchain/index.ts"
);
const { buildSandboxConfig, registerSandbox } = await import("../extensions/sandbox/index.ts");
const { stripTerminalSequences } = await import("@earendil-works/pi-tui");
const { linkSeedPlugins, ensureInstalled } = await import("../extensions/toolchain/install.ts");

/** A pi stub that records registerTool calls and one handler per event. */
const stubPi = () => {
	const tools = [];
	const handlers = {};
	return {
		tools,
		handlers,
		registerTool(definition) {
			tools.push(definition);
		},
		on(event, handler) {
			handlers[event] = handler;
		},
	};
};

/** Scripted ctx whose ui.notify records, in the style of the automode handlers. */
const notifyCtx = () => {
	const notifies = [];
	return {
		notifies,
		ui: { notify: (message, type) => notifies.push({ message, type }) },
	};
};

/** The engine's bash header for one call, rendered with the call complete. */
const renderCallRow = (definition, args) => {
	const component = new ToolExecutionComponent(
		"bash",
		"row",
		args,
		{},
		definition,
		{ requestRender() {} },
		fixtureCwd,
	);
	component.setArgsComplete();
	return component.render(600);
};

const plain = (line) => stripTerminalSequences(line ?? "").trim();

// --- off by default ---------------------------------------------------------

test("off by default: no env var and no config registers nothing", () => {
	setSharedState(BASH_SPAWN_KEY, freshSlot());
	delete process.env.TORUS_TOOLCHAIN;
	const pi = stubPi();
	registerToolchain(pi);
	assert.deepEqual(pi.tools, []);
	assert.deepEqual(pi.handlers, {});
	assert.equal(sharedSlot().contributors.length, 0, "no contributor joined the slot");
	assert.equal(sharedSlot().registered, false, "no bash registration happened");
});

// --- on: the spawn hook -----------------------------------------------------

test("on: the bash tool's spawnHook returns a new env led by the resolver's directories, the given context unchanged", async () => {
	setSharedState(BASH_SPAWN_KEY, freshSlot());
	process.env.TORUS_TOOLCHAIN = "1";
	try {
		const pi = stubPi();
		registerToolchain(pi);
		const bash = pi.tools.find((tool) => tool.name === "bash");
		assert.ok(bash, "the hook-only bash tool is registered");

		// the tool_call handler awaits the memoized resolution before the first
		// bash call, so the hook reads a filled tool list at spawn time.
		await pi.handlers.tool_call({ type: "tool_call", toolName: "bash" }, notifyCtx());

		const frozenEnv = Object.freeze({
			PATH: "/usr/bin:/bin",
			HOME: "/home/x",
			ASDF_DATA_DIR: dataDir,
			GOPATH: "/custom/go",
		});
		const context = Object.freeze({ command: "node -v", cwd: fixtureCwd, env: frozenEnv });
		const next = bash.spawnHook(context);
		assert.equal(next.command, "node -v", "command preserved");
		assert.equal(next.cwd, fixtureCwd, "cwd preserved");
		assert.notEqual(next.env, frozenEnv, "the env is a new object");
		const entries = next.env.PATH.split(path.delimiter);
		assert.equal(entries[0], installBin, "the resolver's directory leads PATH");
		assert.equal(next.env.GOPATH, "/custom/go", "existing entries are never overwritten");
		assert.equal(next.env.ASDF_DATA_DIR, dataDir, "existing entries are never overwritten");
		assert.equal(next.env.GOMODCACHE, path.join(homeDir, "go", "pkg", "mod"));
		assert.equal(next.env.GOCACHE, path.join(homeDir, "go-build"));
		assert.equal(next.env.npm_config_cache, path.join(homeDir, "npm-cache"));
		assert.deepEqual(
			{ ...context },
			{ command: "node -v", cwd: fixtureCwd, env: frozenEnv },
			"the handed-in context is unchanged",
		);
		assert.deepEqual(
			{ ...frozenEnv },
			{ PATH: "/usr/bin:/bin", HOME: "/home/x", ASDF_DATA_DIR: dataDir, GOPATH: "/custom/go" },
		);
	} finally {
		delete process.env.TORUS_TOOLCHAIN;
	}
});

// --- composition, pinned manifest order -------------------------------------

test("composition, pinned manifest order: one bash tool carrying pathmask's renderCall and the hook", async () => {
	setSharedState(BASH_SPAWN_KEY, freshSlot());
	delete process.env.TORUS_PATHMASK;
	process.env.TORUS_TOOLCHAIN = "1";
	try {
		const pi = stubPi();
		registerPathmask(pi); // manifest order: pathmask loads first
		registerToolchain(pi);
		const bashes = pi.tools.filter((tool) => tool.name === "bash");
		assert.equal(bashes.length, 1, "exactly one bash tool is registered");
		const bash = bashes[0];
		assert.ok(bash.renderCall, "the registration carries a renderCall");

		// pathmask's renderCall wrapper rides the single registration: a header
		// naming a TORUS_HOME path renders in the masked form.
		const lines = renderCallRow(bash, { command: `cd ${path.join(homeDir, "x")}`, timeout: 30 });
		assert.ok(
			lines.some((line) => plain(line).includes("$TORUS_HOME")),
			`the masked header rendered: ${lines.join("\n")}`,
		);

		// the toolchain contributor joined the slot after registration and is
		// still honored at spawn time.
		await pi.handlers.tool_call({ type: "tool_call", toolName: "bash" }, notifyCtx());
		const next = bash.spawnHook({ command: "node -v", cwd: fixtureCwd, env: { PATH: "/bin" } });
		assert.equal(next.env.PATH.split(path.delimiter)[0], installBin);
		assert.equal(next.env.GOPATH, path.join(homeDir, "go"));
	} finally {
		delete process.env.TORUS_TOOLCHAIN;
	}
});

// --- pathmask off -----------------------------------------------------------

test("pathmask off: the recorded bash tool carries the hook and no renderCall override", () => {
	setSharedState(BASH_SPAWN_KEY, freshSlot());
	process.env.TORUS_PATHMASK = "0";
	process.env.TORUS_TOOLCHAIN = "1";
	try {
		const pi = stubPi();
		registerPathmask(pi); // disabled: registers nothing
		assert.deepEqual(pi.tools, []);
		registerToolchain(pi);
		const bashes = pi.tools.filter((tool) => tool.name === "bash");
		assert.equal(bashes.length, 1, "toolchain's call is the first and registers");
		const bash = bashes[0];
		assert.equal(typeof bash.spawnHook, "function", "the hook is carried");

		// the engine's own header, unmasked: the raw path survives rendering.
		const lines = renderCallRow(bash, { command: `cd ${path.join(homeDir, "x")}`, timeout: 30 });
		assert.ok(
			lines.some((line) => plain(line).includes(path.join(homeDir, "x"))),
			`the engine's unmasked header rendered: ${lines.join("\n")}`,
		);
		assert.ok(
			!lines.some((line) => plain(line).includes("$TORUS_HOME")),
			"no masking wrapper rides the registration",
		);
	} finally {
		delete process.env.TORUS_TOOLCHAIN;
	}
});

// --- the session report -----------------------------------------------------

test("the session report: one missing toolchain warns once, naming the plugin and version", async () => {
	setSharedState(BASH_SPAWN_KEY, freshSlot());
	process.env.TORUS_TOOLCHAIN = "1";
	try {
		const pi = stubPi();
		registerToolchain(pi);
		const ctx = notifyCtx();
		await pi.handlers.session_start({}, ctx);
		await pi.handlers.tool_call({ type: "tool_call", toolName: "bash" }, ctx);
		assert.equal(ctx.notifies.length, 1, "exactly one warning");
		assert.equal(ctx.notifies[0].type, "warning");
		assert.ok(ctx.notifies[0].message.includes("ghost 9.9.9"), ctx.notifies[0].message);
		assert.ok(!ctx.notifies[0].message.includes("mytool"), "the installed toolchain is not named");
		await pi.handlers.tool_call({ type: "tool_call", toolName: "bash" }, ctx);
		assert.equal(ctx.notifies.length, 1, "the warning fires once per session");
	} finally {
		delete process.env.TORUS_TOOLCHAIN;
	}
});

test("the session report: no missing toolchain, no warning", async () => {
	process.chdir(onlyInstalledCwd);
	setSharedState(BASH_SPAWN_KEY, freshSlot());
	process.env.TORUS_TOOLCHAIN = "1";
	try {
		const pi = stubPi();
		registerToolchain(pi);
		const ctx = notifyCtx();
		await pi.handlers.session_start({}, ctx);
		await pi.handlers.tool_call({ type: "tool_call", toolName: "bash" }, ctx);
		assert.deepEqual(ctx.notifies, []);
	} finally {
		delete process.env.TORUS_TOOLCHAIN;
		process.chdir(fixtureCwd);
	}
});

// --- the installer ----------------------------------------------------------
// The pure installer's two seams, exercised on real temp directories with a
// recorded-runs stub: the `run` stub records the argv and env it is handed and
// resolves with a canned result, so the four install cases read off the record.

const recordedRuns = (result) => {
	const calls = [];
	return {
		calls,
		run: async (argv, env) => {
			calls.push({ argv, env });
			return result;
		},
	};
};

const makeSeed = (names) => {
	const seedDir = makeTempDir("torus-installer-seed-");
	for (const name of names) {
		mkdirSync(path.join(seedDir, "plugins", name), { recursive: true });
		writeFileSync(path.join(seedDir, "plugins", name, "bin"), "hook\n");
	}
	return seedDir;
};

const missingTool = (plugin, version) => ({
	plugin,
	version,
	pathEntries: [],
	state: "missing",
});

test("seed links: every plugin source under the seed dir is linked into the data dir, and a second call creates none", () => {
	const seedDir = makeSeed(["golang", "nodejs"]);
	const dataDir = makeTempDir("torus-installer-data-");

	assert.equal(linkSeedPlugins(dataDir, seedDir), 2, "one link per seed plugin");
	assert.equal(
		readlinkSync(path.join(dataDir, "plugins", "golang")),
		path.join(seedDir, "plugins", "golang"),
	);
	assert.equal(
		readlinkSync(path.join(dataDir, "plugins", "nodejs")),
		path.join(seedDir, "plugins", "nodejs"),
	);
	assert.equal(linkSeedPlugins(dataDir, seedDir), 0, "the second call creates no links");
});

test("seed links: an existing link or real directory is left alone, a seed with no plugins creates none", () => {
	const seedDir = makeSeed(["golang", "nodejs"]);
	writeFileSync(path.join(seedDir, "plugins", "stray.txt"), "not a plugin\n");
	const dataDir = makeTempDir("torus-installer-data-");
	mkdirSync(path.join(dataDir, "plugins", "golang"), { recursive: true });
	writeFileSync(path.join(dataDir, "plugins", "golang", "marker"), "keep\n");
	symlinkSync("/nowhere", path.join(dataDir, "plugins", "nodejs"));

	assert.equal(linkSeedPlugins(dataDir, seedDir), 0, "both entries already exist");
	assert.equal(
		readFileSync(path.join(dataDir, "plugins", "golang", "marker"), "utf8"),
		"keep\n",
		"a real directory is never overwritten",
	);
	assert.equal(
		readlinkSync(path.join(dataDir, "plugins", "nodejs")),
		"/nowhere",
		"an existing link is never re-pointed",
	);
	assert.ok(!existsSync(path.join(dataDir, "plugins", "stray.txt")), "a seed file is not linked");

	assert.equal(
		linkSeedPlugins(makeTempDir("torus-installer-data-"), makeTempDir("torus-seed-none-")),
		0,
		"no seed plugins dir: no links",
	);
});

test("missing without a plugin source: reported with the plugin's name, run never called", async () => {
	const dataDir = makeTempDir("torus-installer-data-");
	const { calls, run } = recordedRuns({ status: 0, output: "" });

	const result = await ensureInstalled({
		tool: missingTool("ghost", "9.9.9"),
		dataDir,
		timeoutMs: 1_000,
		run,
	});

	assert.deepEqual(result, { installed: false, reason: "ghost" });
	assert.equal(calls.length, 0, "nothing is fetched for a plugin the image does not pin");
});

test("an unsafe plugin or version token is reported without touching the filesystem or spawning", async () => {
	const dataDir = makeTempDir("torus-installer-data-");
	const { calls, run } = recordedRuns({ status: 0, output: "" });

	const traversal = await ensureInstalled({
		tool: missingTool("../evil", "9.9.9"),
		dataDir,
		timeoutMs: 1_000,
		run,
	});
	const hostileVersion = await ensureInstalled({
		tool: missingTool("golang", "/bin/sh"),
		dataDir,
		timeoutMs: 1_000,
		run,
	});

	assert.deepEqual(traversal, { installed: false, reason: "unsafe name ../evil 9.9.9" });
	assert.deepEqual(hostileVersion, { installed: false, reason: "unsafe name golang /bin/sh" });
	assert.equal(calls.length, 0, "an unsafe name never reaches the filesystem or the spawn");
});

test("missing with a plugin source: run receives the asdf install argv with the fixed env over the caller's ambient env", async () => {
	const dataDir = makeTempDir("torus-installer-data-");
	mkdirSync(path.join(dataDir, "plugins", "golang"), { recursive: true });
	const { calls, run } = recordedRuns({ status: 0, output: "" });

	const result = await ensureInstalled({
		tool: missingTool("golang", "1.25.4"),
		dataDir,
		timeoutMs: 1_000,
		env: { PATH: "/usr/bin:/bin", HOME: "/home/x", ASDF_DATA_DIR: "/elsewhere" },
		run,
	});

	assert.deepEqual(result, { installed: true });
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].argv, ["asdf", "install", "golang", "1.25.4"]);
	assert.equal(calls[0].env.ASDF_DATA_DIR, dataDir, "the data dir wins over the ambient value");
	assert.equal(calls[0].env.GIT_TERMINAL_PROMPT, "0");
	assert.equal(calls[0].env.CI, "1");
	assert.equal(calls[0].env.PATH, "/usr/bin:/bin", "the caller's ambient env rides along");
});

test("a failing install: the reason is the last non-empty line, a null status fails too, and a hung run is cut off at the timeout", async () => {
	const dataDir = makeTempDir("torus-installer-data-");
	mkdirSync(path.join(dataDir, "plugins", "golang"), { recursive: true });
	const input = {
		tool: missingTool("golang", "1.25.4"),
		dataDir,
		timeoutMs: 1_000,
	};

	const failed = await ensureInstalled({
		...input,
		run: async () => ({ status: 1, output: "Download failed\n\nSomething went sideways\n\n" }),
	});
	assert.deepEqual(failed, { installed: false, reason: "Something went sideways" });

	const nullStatus = await ensureInstalled({
		...input,
		run: async () => ({ status: null, output: "spawn attempt died\nlast words\n" }),
	});
	assert.deepEqual(nullStatus, { installed: false, reason: "last words" });

	const started = Date.now();
	const hung = await ensureInstalled({ ...input, timeoutMs: 50, run: () => new Promise(() => {}) });
	assert.deepEqual(hung, { installed: false, reason: "timeout after 50ms" });
	assert.ok(Date.now() - started < 5_000, "the cut-off resolves instead of hanging");
});

// --- the slot-sharing case --------------------------------------------------

test("two module roots see one slot on globalThis", async () => {
	const a = await import("../extensions/bash-spawn.ts?root=a");
	const b = await import("../extensions/bash-spawn.ts?root=b");
	assert.notEqual(a, b, "the two imports are distinct module instances");
	setSharedState(BASH_SPAWN_KEY, freshSlot());
	const pi = stubPi();
	a.setBashSpawnContributor((env) => ({ ...env, FROM_A: "1" }));
	a.registerBashTool(pi, fixtureCwd);
	assert.equal(pi.tools.length, 1, "a's registration wins");
	b.setBashSpawnContributor((env) => ({ ...env, FROM_B: "1" }));
	b.registerBashTool(pi, fixtureCwd);
	assert.equal(pi.tools.length, 1, "b's registration is a no-op through the same slot");
	assert.equal(sharedSlot().contributors.length, 2, "both roots added to one list");
	const next = pi.tools[0].spawnHook({
		command: "x",
		cwd: fixtureCwd,
		env: { PATH: "/bin" },
	});
	assert.equal(next.env.FROM_A, "1");
	assert.equal(next.env.FROM_B, "1");
});

// --- the sandbox seam -------------------------------------------------------

test("the sandbox seam: a contributor's cache roots ride the spawn env and the widening reads them from process.env", async () => {
	setSharedState(BASH_SPAWN_KEY, freshSlot());
	const gopath = path.join(homeDir, "go");
	const npmCache = path.join(homeDir, "npm-cache");
	setBashSpawnContributor((env) => ({ ...env, GOPATH: gopath, npm_config_cache: npmCache }));
	const pi = stubPi();
	registerBashTool(pi, fixtureCwd);
	const bash = pi.tools[0];
	const next = bash.spawnHook({ command: "go get example.dev/x", cwd: fixtureCwd, env: {} });
	assert.equal(next.env.GOPATH, gopath, "the contributor's GOPATH reaches the spawn env");
	assert.equal(next.env.npm_config_cache, npmCache);

	// Under TORUS_SANDBOX=full (the buildSandboxConfig case shape) the base
	// config is untouched by the contributor: the spawn env is not the sandbox
	// config's business.
	process.env.TORUS_SANDBOX = "full";
	const savedGopath = process.env.GOPATH;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = makeTempDir("torus-toolchain-agent-");
	process.env.GOPATH = gopath; // what the extension's cacheEnv application leaves behind
	process.env.PI_CODING_AGENT_DIR = agentDir; // keep the sandbox policy out of the user's real settings
	try {
		const config = buildSandboxConfig("/ws", {
			mode: "full",
			requested: "full",
			writableExtras: [],
		});
		assert.deepEqual(config.filesystem.allowWrite.sort(), ["/ws", tmpdir()].sort());

		// The install-cache widening resolves go's module cache from $GOPATH at
		// lookup time (installCacheRoots), so a `go get` through the sandbox
		// widens to the torus-home cache the extension applied, not ~/go.
		const manager = {
			calls: { initialize: 0, wrap: 0 },
			customConfigs: [],
			async initialize() {
				manager.calls.initialize += 1;
			},
			updateConfig() {},
			async wrapWithSandbox(command, _shell, customConfig) {
				manager.calls.wrap += 1;
				manager.customConfigs.push(customConfig);
				return command;
			},
			annotateStderrWithSandboxFailures(_command, stderr) {
				return stderr;
			},
			cleanupAfterCommand() {},
			async reset() {},
			registerCommandNetworkLists() {},
			unregisterCommandNetworkLists() {},
		};
		const sandboxPi = stubPi();
		await registerSandbox(sandboxPi, {
			manager,
			async probe() {
				return { errors: [] };
			},
		});
		await sandboxPi.handlers.tool_call(
			{
				type: "tool_call",
				toolName: "bash",
				toolCallId: "go1",
				input: { command: "go build ./..." },
			},
			{},
		);
		const allow = manager.customConfigs[0].filesystem.allowWrite;
		assert.ok(
			allow.some(
				(entry) => entry.path === path.join(homeDir, "go", "pkg", "mod") && entry.literal === true,
			),
			`the widening follows the extension's GOPATH: ${JSON.stringify(allow)}`,
		);
	} finally {
		if (savedGopath === undefined) delete process.env.GOPATH;
		else process.env.GOPATH = savedGopath;
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	}
});

// --- platform declaration ---------------------------------------------------

test("the toolchain gate declares linux and darwin with asdf as an optional dependency", () => {
	assert.deepEqual(PLATFORM_SUPPORT.platforms, ["linux", "darwin"]);
	const asdf = PLATFORM_SUPPORT.deps?.find((dep) => dep.name === "asdf");
	assert.ok(asdf, "asdf is declared");
	assert.equal(asdf.required, false, "asdf is optional");
});
