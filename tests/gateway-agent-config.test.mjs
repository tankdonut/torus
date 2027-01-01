import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { AgentConfigError, writeAgentConfig } = await import(
	"../extensions/gateway/agent-config.ts"
);
const { startGateway } = await import("../extensions/gateway/index.ts");

const FIXTURES = join(import.meta.dirname, "fixtures", "gateway");

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-agent-config-"));
let dirCounter = 0;
after(() => {
	rmSync(tmpRoot, { force: true, recursive: true });
});

function newAgentDir() {
	dirCounter += 1;
	return join(tmpRoot, `data-${dirCounter}`, "agent");
}

/** `${NAME}` built so the source never carries the literal sequence. */
function dollarRef(name) {
	return `$\{${name}}`;
}

function readJson(file) {
	return JSON.parse(readFileSync(file, "utf8"));
}

function baseSpec() {
	return { specVersion: 1, agent: { name: "test-agent" }, model: { primary: "glm-5.3-flash" } };
}

// The writer reads process.env for guards and reference presence; scrub the
// names this suite controls so ambient values cannot satisfy them, and
// restore the originals afterwards.
const ENV_NAMES = [
	"GATEWAY_MCP_FS_TOKEN",
	"GATEWAY_MCP_SEARCH_TOKEN",
	"MCP_AGENT_TOKEN",
	"GATEWAY_ABSENT_TOKEN",
];
const savedEnv = new Map(ENV_NAMES.map((name) => [name, process.env[name]]));
for (const name of ENV_NAMES) delete process.env[name];
after(() => {
	for (const [name, value] of savedEnv) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

test("a guarded server with satisfied env is written; unsatisfied env drops it", () => {
	const spec = {
		...baseSpec(),
		mcp: [
			{ name: "fs", command: "fs-server", if_env: ["GATEWAY_MCP_FS_TOKEN"] },
			{
				name: "search",
				url: "https://search.example.invalid/mcp",
				if_env: ["GATEWAY_MCP_SEARCH_TOKEN"],
			},
		],
	};
	const agentDir = newAgentDir();

	process.env["GATEWAY_MCP_FS_TOKEN"] = "1";
	const written = writeAgentConfig(spec, agentDir);
	assert.deepEqual(Object.keys(written.mcp.mcpServers), ["fs"]);
	assert.deepEqual(Object.keys(readJson(join(agentDir, "mcp.json")).mcpServers), ["fs"]);

	process.env["GATEWAY_MCP_SEARCH_TOKEN"] = "1";
	const both = writeAgentConfig(spec, newAgentDir());
	assert.deepEqual(Object.keys(both.mcp.mcpServers), ["fs", "search"]);

	delete process.env["GATEWAY_MCP_FS_TOKEN"];
	delete process.env["GATEWAY_MCP_SEARCH_TOKEN"];
	const noneDir = newAgentDir();
	const none = writeAgentConfig(spec, noneDir);
	// The section is present, so the file is still written — with no servers.
	assert.deepEqual(none.mcp.mcpServers, {});
	assert.deepEqual(Object.keys(readJson(join(noneDir, "mcp.json")).mcpServers), []);
});

test(`a ${dollarRef("VAR")} header passes through verbatim as an env reference`, () => {
	const agentDir = newAgentDir();
	const spec = {
		...baseSpec(),
		mcp: [
			{
				name: "search",
				url: "https://search.example.invalid/mcp",
				headers: { Authorization: `Bearer ${dollarRef("MCP_AGENT_TOKEN")}` },
			},
		],
	};
	process.env["MCP_AGENT_TOKEN"] = "sentinel-secret-value";
	try {
		const written = writeAgentConfig(spec, agentDir);
		assert.equal(
			written.mcp.mcpServers["search"].headers.Authorization,
			`Bearer ${dollarRef("MCP_AGENT_TOKEN")}`,
		);
		const onDisk = readFileSync(join(agentDir, "mcp.json"), "utf8");
		assert.ok(onDisk.includes(dollarRef("MCP_AGENT_TOKEN")));
		assert.doesNotMatch(onDisk, /sentinel-secret-value/);
	} finally {
		delete process.env["MCP_AGENT_TOKEN"];
	}
});

test(`a {env:VAR} spec reference is rewritten to the engine's ${dollarRef("VAR")} syntax, unresolved`, () => {
	const agentDir = newAgentDir();
	const spec = {
		...baseSpec(),
		mcp: [
			{
				name: "search",
				url: "https://search.example.invalid/mcp",
				headers: { Authorization: `Bearer {env:MCP_AGENT_TOKEN}` },
			},
		],
	};
	process.env["MCP_AGENT_TOKEN"] = "sentinel-secret-value";
	try {
		const written = writeAgentConfig(spec, agentDir);
		assert.equal(
			written.mcp.mcpServers["search"].headers.Authorization,
			`Bearer ${dollarRef("MCP_AGENT_TOKEN")}`,
		);
		assert.doesNotMatch(readFileSync(join(agentDir, "mcp.json"), "utf8"), /sentinel-secret-value/);
	} finally {
		delete process.env["MCP_AGENT_TOKEN"];
	}
});

test("command and url entries both map to engine config shapes", () => {
	const agentDir = newAgentDir();
	const spec = {
		...baseSpec(),
		mcp: [
			{
				name: "fs",
				command: "{data}/bin/fs-server",
				args: ["--root", "{data}/workspace"],
				env: { FS_ROOT: "{data}/workspace" },
				timeout: 30,
			},
			{
				name: "search",
				url: "https://search.example.invalid/mcp",
				headers: { Accept: "application/json" },
			},
		],
	};
	const dataRoot = join(tmpRoot, `data-${dirCounter}`);
	const written = writeAgentConfig(spec, agentDir);
	assert.deepEqual(written.mcp.mcpServers, {
		fs: {
			command: join(dataRoot, "bin", "fs-server"),
			args: ["--root", join(dataRoot, "workspace")],
			env: { FS_ROOT: join(dataRoot, "workspace") },
			timeout: 30,
		},
		search: {
			url: "https://search.example.invalid/mcp",
			headers: { Accept: "application/json" },
		},
	});
});

test("agent-settings carries memory roots and approvals fields from the spec", () => {
	const agentDir = newAgentDir();
	const dataRoot = join(tmpRoot, `data-${dirCounter}`);
	const spec = {
		...baseSpec(),
		approvals: {
			gatedTools: ["bash"],
			timeoutMs: 120000,
			topicEnv: "GATEWAY_TELEGRAM_TOPIC_APPROVALS",
			severity: "high",
		},
	};
	const written = writeAgentConfig(spec, agentDir);
	assert.deepEqual(written.settings, {
		memory: {
			roots: {
				docs: join(dataRoot, "workspace", "docs"),
				journal: join(dataRoot, "workspace", "journal"),
			},
		},
		approvals: {
			gatedTools: ["bash"],
			timeoutMs: 120000,
			topicEnv: "GATEWAY_TELEGRAM_TOPIC_APPROVALS",
		},
	});
	assert.deepEqual(readJson(join(agentDir, "gateway-agent.json")), written.settings);
});

test("absent mcp writes no mcp.json; absent approvals writes empty approvals with default roots", () => {
	const agentDir = newAgentDir();
	const dataRoot = join(tmpRoot, `data-${dirCounter}`);
	const written = writeAgentConfig(baseSpec(), agentDir);
	assert.equal(written.mcp, undefined);
	assert.equal(existsSync(join(agentDir, "mcp.json")), false);
	assert.deepEqual(written.settings, {
		memory: {
			roots: {
				docs: join(dataRoot, "workspace", "docs"),
				journal: join(dataRoot, "workspace", "journal"),
			},
		},
		approvals: { gatedTools: [] },
	});
	assert.equal(existsSync(join(agentDir, "settings.json")), false);
});

test("a header referencing a missing env variable is a boot error naming it", () => {
	const agentDir = newAgentDir();
	const spec = {
		...baseSpec(),
		mcp: [
			{
				name: "search",
				url: "https://search.example.invalid/mcp",
				headers: { Authorization: `Bearer ${dollarRef("GATEWAY_ABSENT_TOKEN")}` },
			},
		],
	};
	assert.throws(
		() => writeAgentConfig(spec, agentDir),
		(err) => {
			assert.ok(err instanceof AgentConfigError);
			assert.match(err.message, /GATEWAY_ABSENT_TOKEN/);
			return true;
		},
	);
	// Fail-closed before the write: no files from the aborted call.
	assert.equal(existsSync(join(agentDir, "mcp.json")), false);

	const specRefSpec = {
		...baseSpec(),
		mcp: [
			{
				name: "search",
				url: "https://search.example.invalid/mcp",
				headers: { Authorization: `Bearer {env:GATEWAY_ABSENT_TOKEN}` },
			},
		],
	};
	assert.throws(
		() => writeAgentConfig(specRefSpec, agentDir),
		(err) => {
			assert.ok(err instanceof AgentConfigError);
			assert.match(err.message, /GATEWAY_ABSENT_TOKEN/);
			return true;
		},
	);
});

test("the written mcp.json re-reads and passes the shape check", () => {
	const agentDir = newAgentDir();
	const spec = {
		...baseSpec(),
		mcp: [
			{
				name: "fs",
				command: "fs-server",
				args: ["--root", "."],
				env: { FS_ROOT: "." },
				timeout: 30,
			},
			{
				name: "search",
				url: "https://search.example.invalid/mcp",
				headers: { Accept: "application/json" },
			},
			{ name: "local", url: "http://localhost:9090/mcp" },
		],
	};
	const written = writeAgentConfig(spec, agentDir);
	// Independent re-read: the engine's shape rules hold on disk.
	const onDisk = readJson(join(agentDir, "mcp.json"));
	assert.deepEqual(onDisk, written.mcp);
	for (const [name, entry] of Object.entries(onDisk.mcpServers)) {
		if (entry.command !== undefined) {
			assert.equal(typeof entry.command, "string");
			assert.ok(Array.isArray(entry.args));
			assert.ok(entry.args.every((arg) => typeof arg === "string"));
		} else {
			const parsed = new URL(entry.url);
			assert.ok(
				parsed.protocol === "https:" ||
					["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname),
				`${name} url must be https unless loopback`,
			);
		}
		for (const key of ["headers", "env"]) {
			if (entry[key] !== undefined) {
				assert.ok(Object.values(entry[key]).every((value) => typeof value === "string"));
			}
		}
	}
});

test("a non-https remote url fails the shape check after writing", () => {
	const agentDir = newAgentDir();
	const spec = {
		...baseSpec(),
		mcp: [{ name: "legacy", url: "http://mcp.internal.example:9090" }],
	};
	assert.throws(
		() => writeAgentConfig(spec, agentDir),
		(err) => {
			assert.ok(err instanceof AgentConfigError);
			assert.match(err.message, /https/);
			assert.match(err.message, /legacy/);
			return true;
		},
	);
});

test("an mcp name outside the engine's charset fails before mcp.json is written", () => {
	const agentDir = newAgentDir();
	const spec = {
		...baseSpec(),
		mcp: [{ name: "my server", command: "fs-server" }],
	};
	assert.throws(
		() => writeAgentConfig(spec, agentDir),
		(err) => {
			assert.ok(err instanceof AgentConfigError);
			assert.match(err.message, /mcp\[0\]\.name/);
			assert.match(err.message, /my server/);
			return true;
		},
	);
	// Fail-closed before the write: no mcp.json from the aborted call.
	assert.equal(existsSync(join(agentDir, "mcp.json")), false);
});

test("boot writes gateway-agent.json for a spec without mcp or approvals and no mcp.json", async () => {
	const data = join(tmpRoot, `boot-data-${dirCounter + 1}`);
	dirCounter += 1;
	const handle = await startGateway({
		specPath: join(FIXTURES, "boot.json"),
		data,
		port: 0,
		bind: "127.0.0.1",
	});
	try {
		const settings = readJson(join(data, "agent", "gateway-agent.json"));
		assert.deepEqual(settings.memory.roots, {
			docs: join(data, "workspace", "docs"),
			journal: join(data, "workspace", "journal"),
		});
		assert.deepEqual(settings.approvals, { gatedTools: [] });
		assert.equal(existsSync(join(data, "agent", "mcp.json")), false);
		assert.equal(existsSync(join(data, "agent", "settings.json")), false);
	} finally {
		await handle.close();
	}
});
