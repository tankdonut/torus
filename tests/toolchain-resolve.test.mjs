import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const { parseToolVersions, findToolVersions, resolveToolchain, toolchainSpawnEnv, cacheEnv } =
	await import("../extensions/toolchain/resolve.ts");

const tempRoots = [];
const makeTempDir = (prefix) => {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
};

const write = (dir, file, text) => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, file), text);
};

const deepFreeze = (value) => {
	if (value !== null && typeof value === "object") {
		for (const key of Object.keys(value)) deepFreeze(value[key]);
		Object.freeze(value);
	}
	return value;
};

after(() => {
	for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

// --- Parsing ---------------------------------------------------------------

test("parse skips comment lines and blank lines, keeping one-based line numbers", () => {
	const lines = parseToolVersions("# tools\n\nnodejs 26.15.0\n\n# more\nbun 1.4.5\n");
	assert.deepEqual(lines, [
		{ plugin: "nodejs", versions: ["26.15.0"], line: 3 },
		{ plugin: "bun", versions: ["1.4.5"], line: 6 },
	]);
});

test("parse keeps every version on one line", () => {
	const lines = parseToolVersions("golang 1.27.5 1.25.0\n");
	assert.deepEqual(lines, [{ plugin: "golang", versions: ["1.27.5", "1.25.0"], line: 1 }]);
});

test("parse strips carriage returns from CRLF endings", () => {
	const lines = parseToolVersions("nodejs 26.15.0\r\nbun 1.4.5\r\n");
	assert.deepEqual(lines, [
		{ plugin: "nodejs", versions: ["26.15.0"], line: 1 },
		{ plugin: "bun", versions: ["1.4.5"], line: 2 },
	]);
});

test("parse reports a plugin with no version as a malformed line", () => {
	const lines = parseToolVersions("nodejs 26.15.0\nhelm\n");
	assert.deepEqual(lines, [
		{ plugin: "nodejs", versions: ["26.15.0"], line: 1 },
		{ error: lines[1].error, line: 2 },
	]);
	assert.match(lines[1].error, /helm/);
});

test("parse tolerates leading spaces", () => {
	const lines = parseToolVersions("   bun   1.4.5\n");
	assert.deepEqual(lines, [{ plugin: "bun", versions: ["1.4.5"], line: 1 }]);
});

// --- Walk-up ---------------------------------------------------------------

test("walk-up prefers the start directory over a parent", () => {
	const home = makeTempDir("torus-tc-home-");
	const parent = makeTempDir("torus-tc-parent-");
	const start = path.join(parent, "project");
	write(parent, ".tool-versions", "golang 1.27.5\n");
	write(start, ".tool-versions", "bun 1.4.5\n");
	assert.equal(findToolVersions(start, home), path.join(start, ".tool-versions"));
});

test("walk-up prefers a parent over the home directory", () => {
	const home = makeTempDir("torus-tc-home-");
	const parent = makeTempDir("torus-tc-parent-");
	const start = path.join(parent, "project");
	write(parent, ".tool-versions", "golang 1.27.5\n");
	write(home, ".tool-versions", "bun 1.4.5\n");
	assert.equal(findToolVersions(start, home), path.join(parent, ".tool-versions"));
});

test("walk-up falls back to the home file when nothing sits above start", () => {
	const home = makeTempDir("torus-tc-home-");
	const start = makeTempDir("torus-tc-start-");
	write(home, ".tool-versions", "bun 1.4.5\n");
	assert.equal(findToolVersions(start, home), path.join(home, ".tool-versions"));
});

test("walk-up yields undefined when no file exists anywhere", () => {
	const home = makeTempDir("torus-tc-home-");
	const start = makeTempDir("torus-tc-start-");
	assert.equal(findToolVersions(start, home), undefined);
});

// --- States ----------------------------------------------------------------

const makeDataDir = (withHook) => {
	const dataDir = makeTempDir("torus-tc-data-");
	if (withHook) {
		write(path.join(dataDir, "plugins", "golang", "bin"), "list-bin-paths", "#!/bin/sh\n");
	}
	return dataDir;
};

const runHookCalls = [];
const runHook = (argv, env) => {
	runHookCalls.push({ argv, env });
	return { status: 0, stdout: "bin go/bin" };
};

before(() => (runHookCalls.length = 0));

test("an installed version resolves against the data dir with hook directories", () => {
	const dataDir = makeDataDir(true);
	const seedDir = makeTempDir("torus-tc-seed-");
	const start = makeTempDir("torus-tc-start-");
	write(start, ".tool-versions", "golang 1.27.5\n");
	mkdirSync(path.join(dataDir, "installs", "golang", "1.27.5", "bin"), { recursive: true });
	mkdirSync(path.join(dataDir, "installs", "golang", "1.27.5", "go", "bin"), { recursive: true });
	const { tools, errors } = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir,
		seedDir,
		nodeVersion: "26.15.0",
		runHook,
	});
	assert.deepEqual(errors, []);
	assert.equal(tools.length, 1);
	assert.equal(tools[0].plugin, "golang");
	assert.equal(tools[0].version, "1.27.5");
	assert.equal(tools[0].state, "installed");
	assert.deepEqual(tools[0].pathEntries, [
		path.join(dataDir, "installs", "golang", "1.27.5", "bin"),
		path.join(dataDir, "installs", "golang", "1.27.5", "go", "bin"),
	]);
	assert.equal(
		runHookCalls[0].argv[0],
		path.join(dataDir, "plugins", "golang", "bin", "list-bin-paths"),
	);
	assert.equal(
		runHookCalls[0].env["ASDF_INSTALL_PATH"],
		path.join(dataDir, "installs", "golang", "1.27.5"),
	);
	assert.equal(runHookCalls[0].env["ASDF_INSTALL_VERSION"], "1.27.5");
});

test("a seed-only version resolves against the seed dir", () => {
	const seedDir = makeTempDir("torus-tc-seed-");
	const start = makeTempDir("torus-tc-start-");
	write(start, ".tool-versions", "bun 1.4.5\n");
	mkdirSync(path.join(seedDir, "installs", "bun", "1.4.5", "bin"), { recursive: true });
	const { tools } = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir: makeTempDir("torus-tc-data-"),
		seedDir,
		nodeVersion: "26.15.0",
		runHook,
	});
	assert.equal(tools[0].state, "seed");
	assert.deepEqual(tools[0].pathEntries, [path.join(seedDir, "installs", "bun", "1.4.5", "bin")]);
});

test("a version no directory holds is missing with no path entries", () => {
	const start = makeTempDir("torus-tc-start-");
	write(start, ".tool-versions", "helm 3.22.2\n");
	const { tools } = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir: makeTempDir("torus-tc-data-"),
		seedDir: makeTempDir("torus-tc-seed-"),
		nodeVersion: "26.15.0",
		runHook,
	});
	assert.equal(tools[0].state, "missing");
	assert.deepEqual(tools[0].pathEntries, []);
});

test("a nodejs line equal to the running node is image; a different one resolves like any other", () => {
	const start = makeTempDir("torus-tc-start-");
	write(start, ".tool-versions", "nodejs 26.15.0\n");
	const { tools } = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir: makeTempDir("torus-tc-data-"),
		seedDir: undefined,
		nodeVersion: "26.15.0",
		runHook,
	});
	assert.equal(tools[0].state, "image");

	write(start, ".tool-versions", "nodejs 22.0.0\n");
	const other = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir: makeTempDir("torus-tc-data-"),
		seedDir: undefined,
		nodeVersion: "26.15.0",
		runHook,
	});
	assert.equal(other.tools[0].state, "missing");
});

test("a malformed line flows into errors unchanged", () => {
	const start = makeTempDir("torus-tc-start-");
	write(start, ".tool-versions", "bun 1.4.5\nhelm\n");
	const { tools, errors } = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir: makeTempDir("torus-tc-data-"),
		seedDir: undefined,
		nodeVersion: "26.15.0",
		runHook,
	});
	assert.equal(tools.length, 1);
	assert.deepEqual(errors, [{ error: errors[0].error, line: 2 }]);
});

test("an unsafe plugin or version token is reported without resolving or hooking", () => {
	const start = makeTempDir("torus-tc-start-");
	const dataDir = makeTempDir("torus-tc-data-");
	const calls = [];
	const recording = (argv, env) => {
		calls.push(argv);
		return runHook(argv, env);
	};
	write(start, ".tool-versions", "../evil 1.0\ngolang /bin/sh\n");

	const { tools, errors } = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir,
		seedDir: undefined,
		nodeVersion: "26.15.0",
		runHook: recording,
	});

	assert.equal(tools.length, 0);
	assert.deepEqual(
		errors.map((entry) => entry.error),
		["unsafe name ../evil 1.0", "unsafe name golang /bin/sh"],
	);
	assert.equal(calls.length, 0, "an unsafe name never reaches the hook lookup");
});

test("an undefined toolVersionsPath yields no tools and no errors", () => {
	const result = resolveToolchain({
		toolVersionsPath: undefined,
		dataDir: makeTempDir("torus-tc-data-"),
		seedDir: undefined,
		nodeVersion: "26.15.0",
		runHook,
	});
	assert.deepEqual(result, { tools: [], errors: [] });
});

// --- Hook handling -----------------------------------------------------------

test("no hook file yields bin under the install dir", () => {
	const dataDir = makeTempDir("torus-tc-data-");
	const start = makeTempDir("torus-tc-start-");
	write(start, ".tool-versions", "bun 1.4.5\n");
	mkdirSync(path.join(dataDir, "installs", "bun", "1.4.5", "bin"), { recursive: true });
	const calls = [];
	const { tools } = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir,
		seedDir: undefined,
		nodeVersion: "26.15.0",
		runHook: (argv, env) => {
			calls.push({ argv, env });
			return { status: 0, stdout: "bin" };
		},
	});
	assert.equal(calls.length, 0);
	assert.deepEqual(tools[0].pathEntries, [path.join(dataDir, "installs", "bun", "1.4.5", "bin")]);
});

test("a hook that exits non-zero yields bin", () => {
	const dataDir = makeTempDir("torus-tc-data-");
	const start = makeTempDir("torus-tc-start-");
	write(start, ".tool-versions", "golang 1.27.5\n");
	write(path.join(dataDir, "plugins", "golang", "bin"), "list-bin-paths", "#!/bin/sh\n");
	mkdirSync(path.join(dataDir, "installs", "golang", "1.27.5", "bin"), { recursive: true });
	const { tools } = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir,
		seedDir: undefined,
		nodeVersion: "26.15.0",
		runHook: () => ({ status: 1, stdout: "bin go/bin" }),
	});
	assert.deepEqual(tools[0].pathEntries, [
		path.join(dataDir, "installs", "golang", "1.27.5", "bin"),
	]);
});

test("a hook directory missing on disk is dropped; kept entries are absolute", () => {
	const dataDir = makeTempDir("torus-tc-data-");
	const start = makeTempDir("torus-tc-start-");
	write(start, ".tool-versions", "golang 1.27.5\n");
	write(path.join(dataDir, "plugins", "golang", "bin"), "list-bin-paths", "#!/bin/sh\n");
	mkdirSync(path.join(dataDir, "installs", "golang", "1.27.5", "bin"), { recursive: true });
	const { tools } = resolveToolchain({
		toolVersionsPath: path.join(start, ".tool-versions"),
		dataDir,
		seedDir: undefined,
		nodeVersion: "26.15.0",
		runHook: () => ({ status: 0, stdout: "bin nope/missing" }),
	});
	assert.deepEqual(tools[0].pathEntries, [
		path.join(dataDir, "installs", "golang", "1.27.5", "bin"),
	]);
	assert.ok(path.isAbsolute(tools[0].pathEntries[0]));
});

// --- Spawn environment -------------------------------------------------------

test("toolchain directories lead PATH in file order without mutating the input", () => {
	const tools = [
		{ plugin: "bun", version: "1.4.5", pathEntries: ["/tools/bun/bin"], state: "seed" },
		{
			plugin: "golang",
			version: "1.27.5",
			pathEntries: ["/tools/go/bin", "/tools/go/go/bin"],
			state: "installed",
		},
	];
	const env = deepFreeze({ PATH: "/usr/bin", HOME: "/home/t" });
	const frozenTools = deepFreeze(tools);
	const next = toolchainSpawnEnv(frozenTools, env);
	assert.equal(
		next["PATH"],
		["/tools/bun/bin", "/tools/go/bin", "/tools/go/go/bin", "/usr/bin"].join(path.delimiter),
	);
	assert.equal(next["HOME"], "/home/t");
	assert.equal(env["PATH"], "/usr/bin");
});

// --- Cache environment -------------------------------------------------------

test("cacheEnv adds each of the five variables only when unset", () => {
	const home = makeTempDir("torus-tc-home-");
	const next = cacheEnv(home, {});
	assert.deepEqual(next, {
		ASDF_DATA_DIR: path.join(home, "asdf"),
		GOPATH: path.join(home, "go"),
		GOMODCACHE: path.join(home, "go", "pkg", "mod"),
		GOCACHE: path.join(home, "go-build"),
		npm_config_cache: path.join(home, "npm-cache"),
	});
});

test("cacheEnv keeps inherited GOCACHE and ASDF_DATA_DIR and leaves the input unchanged", () => {
	const home = makeTempDir("torus-tc-home-");
	const env = { GOCACHE: "/custom/cache", ASDF_DATA_DIR: "/custom/asdf", EXTRA: "1" };
	const snapshot = { ...env };
	const next = cacheEnv(home, env);
	assert.equal(next["GOCACHE"], "/custom/cache");
	assert.equal(next["ASDF_DATA_DIR"], "/custom/asdf");
	assert.equal(next["GOPATH"], path.join(home, "go"));
	assert.equal(next["EXTRA"], "1");
	assert.deepEqual(env, snapshot);
});
