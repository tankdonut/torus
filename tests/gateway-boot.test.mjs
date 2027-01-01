import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { startGateway } = await import("../extensions/gateway/index.ts");
const { SpecError, loadAgentSpec } = await import("../extensions/gateway/spec.ts");
const { SeedError } = await import("../extensions/gateway/seed.ts");

const FIXTURES = join(import.meta.dirname, "fixtures", "gateway");
const VERSION = JSON.parse(
	readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"),
).version;

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-boot-"));
let dataCounter = 0;
after(() => {
	rmSync(tmpRoot, { force: true, recursive: true });
});

function newData() {
	dataCounter += 1;
	return join(tmpRoot, `data-${dataCounter}`);
}

/** `${NAME}` built so the source never carries the literal sequence. */
function dollarRef(name) {
	return `$\{${name}}`;
}

test("boot seeds fixture siblings, prepares the agent dir, and serves /health", async () => {
	const data = newData();
	const handle = await startGateway({
		specPath: join(FIXTURES, "boot.json"),
		data,
		port: 0,
		bind: "127.0.0.1",
	});
	try {
		assert.equal(
			readFileSync(join(data, "workspace", "AGENTS.md"), "utf8"),
			readFileSync(join(FIXTURES, "workspace", "AGENTS.md"), "utf8"),
		);
		assert.ok(existsSync(join(data, "skills", "hello", "SKILL.md")));
		assert.ok(existsSync(join(data, "docs", "hello.md")));
		assert.ok(existsSync(join(data, "agent")));
		const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { ok: true, version: VERSION });
	} finally {
		await handle.close();
	}
});

test("close() releases the listener", async () => {
	const data = newData();
	const handle = await startGateway({
		specPath: join(FIXTURES, "boot.json"),
		data,
		port: 0,
		bind: "127.0.0.1",
	});
	const port = handle.port;
	await handle.close();
	await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
});

test("unknown-key spec rejects at the loader boundary with the JSON path", async () => {
	const data = newData();
	assert.throws(
		() => loadAgentSpec(join(FIXTURES, "unknown-key.json"), { data }),
		(err) => err instanceof SpecError && err.message.startsWith('channels: unknown key "channels"'),
	);
	// The launcher awaits startGateway and maps any rejection to stderr plus
	// exit 1, so the rejection itself is the exit-1 trigger; assert it
	// surfaces from startGateway before anything materializes in the data root.
	await assert.rejects(
		startGateway({
			specPath: join(FIXTURES, "unknown-key.json"),
			data,
			port: 0,
			bind: "127.0.0.1",
		}),
		(err) => err instanceof SpecError && err.message.startsWith("channels: unknown key"),
	);
	assert.equal(existsSync(join(data, "agent")), false);
});

test("a missing seed source aborts the boot naming the path", async () => {
	const data = newData();
	await assert.rejects(
		startGateway({
			specPath: join(FIXTURES, "seed-missing.json"),
			data,
			port: 0,
			bind: "127.0.0.1",
		}),
		(err) => err instanceof SeedError && err.path === join(data, "missing-seed"),
	);
	assert.equal(existsSync(join(data, "agent")), false);
});

test("boot writes a spec {env:NAME} mcp header as an engine env reference with no secret at rest", async () => {
	const data = newData();
	const dummy = "boot-test-dummy-token";
	const prev = process.env.GATEWAY_TEST_MCP_TOKEN;
	process.env.GATEWAY_TEST_MCP_TOKEN = dummy;
	let handle;
	try {
		handle = await startGateway({
			specPath: join(FIXTURES, "boot-token-ref.json"),
			data,
			port: 0,
			bind: "127.0.0.1",
		});
		const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
		assert.equal(res.status, 200);
		const onDisk = readFileSync(join(data, "agent", "mcp.json"), "utf8");
		assert.equal(
			JSON.parse(onDisk).mcpServers.search.headers.Authorization,
			`Bearer ${dollarRef("GATEWAY_TEST_MCP_TOKEN")}`,
			"the agent-dir writer must rewrite the spec token into the engine's reference form",
		);
		assert.ok(
			onDisk.includes(dollarRef("GATEWAY_TEST_MCP_TOKEN")),
			"the reference form reaches disk",
		);
		assert.ok(!onDisk.includes(dummy), "the resolved secret must appear nowhere in the file");
	} finally {
		if (prev === undefined) delete process.env.GATEWAY_TEST_MCP_TOKEN;
		else process.env.GATEWAY_TEST_MCP_TOKEN = prev;
		if (handle !== undefined) await handle.close();
	}
});
