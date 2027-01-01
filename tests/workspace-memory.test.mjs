import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const { searchWorkspace, DEFAULT_LIMIT, PREVIEW_CHARS } = await import(
	"../extensions/workspace-memory/search.ts"
);
const workspaceMemory = await import("../extensions/workspace-memory/index.ts");

// A sandbox mirrors the gateway data layout: <data>/agent/gateway-agent.json
// carries the memory roots, and the docs + journal trees live under
// <data>/workspace. `outside` is a sibling of the data dir for escape probes.
function makeSandbox() {
	const root = mkdtempSync(path.join(tmpdir(), "torus-wsmem-"));
	const dataDir = path.join(root, "data");
	const agentDir = path.join(dataDir, "agent");
	const docs = path.join(dataDir, "workspace", "docs");
	const journal = path.join(dataDir, "workspace", "journal");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(docs, { recursive: true });
	mkdirSync(journal, { recursive: true });
	return { root, dataDir, agentDir, docs, journal, outside: path.join(root, "outside") };
}

function writeConfig(agentDir, config) {
	writeFileSync(path.join(agentDir, "gateway-agent.json"), `${JSON.stringify(config)}\n`, "utf8");
}

function captureStderr(fn) {
	const original = process.stderr.write;
	let captured = "";
	process.stderr.write = (chunk) => {
		captured += String(chunk);
		return true;
	};
	try {
		fn();
	} finally {
		process.stderr.write = original;
	}
	return captured;
}

/** Runs the extension factory against a fake pi with the sandbox agent dir. */
function registerCaptured(agentDir) {
	const tools = [];
	const fakePi = { registerTool: (tool) => tools.push(tool) };
	const previous = process.env["PI_CODING_AGENT_DIR"];
	process.env["PI_CODING_AGENT_DIR"] = agentDir;
	try {
		const warning = captureStderr(() => workspaceMemory.default(fakePi));
		return { tools, warning };
	} finally {
		if (previous === undefined) delete process.env["PI_CODING_AGENT_DIR"];
		else process.env["PI_CODING_AGENT_DIR"] = previous;
	}
}

test("workspace-memory is registered in pi.extensions", () => {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.ok(pkg.pi.extensions.includes("./extensions/workspace-memory"));
});

test("searchWorkspace ranks the higher-frequency doc first and hits both roots", () => {
	const s = makeSandbox();
	writeFileSync(
		path.join(s.docs, "deploy-runbook.md"),
		"# Ferry deploy runbook\n\nThe ferries timetable gates the deploy window.\nCheck the ferries timetable twice; a missed ferry rolls the deploy.\n",
	);
	writeFileSync(
		path.join(s.journal, "2026-01-02.md"),
		"# Daily note\n\nCaught up on the ferries schedule once.\n",
	);
	writeFileSync(path.join(s.docs, "unrelated.md"), "# Gardening\n\ncompost and mulch only\n");
	const hits = searchWorkspace({ roots: [s.docs, s.journal], query: "ferries timetable" });
	assert.equal(hits.length, 2, "unmatched files stay out of the results");
	assert.equal(hits[0].path, path.join(s.docs, "deploy-runbook.md"));
	assert.equal(hits[1].path, path.join(s.journal, "2026-01-02.md"));
	assert.ok(hits[0].score > hits[1].score, "more query-word coverage ranks first");
	assert.ok(hits[0].preview.includes("ferries"));
	assert.ok(!hits[0].preview.includes("\n"), "previews are single-line");
});

test("previews are capped at 220 chars and squash whitespace", () => {
	const s = makeSandbox();
	writeFileSync(path.join(s.docs, "long.md"), `# Long\n\n${"ferry schedule note ".repeat(40)}\n`);
	writeFileSync(path.join(s.docs, "short.md"), "# Short\n\nferry line one\n\nline two\n");
	const hits = searchWorkspace({ roots: [s.docs], query: "ferry" });
	assert.equal(hits.length, 2);
	const capped = hits.find((hit) => hit.path.endsWith("long.md"));
	const short = hits.find((hit) => hit.path.endsWith("short.md"));
	assert.equal(capped.preview.length, PREVIEW_CHARS);
	assert.ok(capped.preview.endsWith("…"));
	assert.equal(short.preview, "# Short ferry line one line two");
});

test("searchWorkspace honors limit, defaults to 8, and answers an empty query with no hits", () => {
	const s = makeSandbox();
	for (let i = 1; i <= 10; i += 1) {
		const dir = i % 2 === 0 ? s.journal : s.docs;
		writeFileSync(
			path.join(dir, `note-${String(i).padStart(2, "0")}.md`),
			`# Note ${i}\n\nchartbeat reading ${i}\n`,
		);
	}
	const limited = searchWorkspace({ roots: [s.docs, s.journal], query: "chartbeat", limit: 2 });
	assert.equal(limited.length, 2);
	const unbounded = searchWorkspace({ roots: [s.docs, s.journal], query: "chartbeat" });
	assert.equal(DEFAULT_LIMIT, 8);
	assert.equal(unbounded.length, DEFAULT_LIMIT);
	assert.deepEqual(searchWorkspace({ roots: [s.docs], query: "   " }), []);
});

test("rejected-config roots are fail-closed: no tool plus one stderr warning", () => {
	const s = makeSandbox();
	mkdirSync(s.outside, { recursive: true });
	const badRoots = [
		{
			label: "root outside the data dir",
			roots: { docs: s.outside, journal: s.journal },
			expect: "escapes the agent data dir",
		},
		{ label: "mistyped root", roots: { docs: 42 }, expect: "must be a string" },
		{
			label: "relative root",
			roots: { docs: "workspace/docs" },
			expect: "must be an absolute path",
		},
	];
	for (const bad of badRoots) {
		writeConfig(s.agentDir, { memory: { roots: bad.roots } });
		const { tools, warning } = registerCaptured(s.agentDir);
		assert.equal(tools.length, 0, bad.label);
		assert.ok(warning.includes("[torus: workspace-memory]"), bad.label);
		assert.ok(warning.includes(bad.expect), `${bad.label}: warning names the config slot`);
	}
});

test("a symlinked root that escapes the data dir is rejected too", () => {
	const s = makeSandbox();
	mkdirSync(s.outside, { recursive: true });
	writeFileSync(path.join(s.outside, "secret.md"), "# outside\n");
	symlinkSync(s.outside, path.join(s.dataDir, "workspace", "leaked"));
	writeConfig(s.agentDir, {
		memory: { roots: { docs: path.join(s.dataDir, "workspace", "leaked") } },
	});
	const { tools, warning } = registerCaptured(s.agentDir);
	assert.equal(tools.length, 0);
	assert.ok(warning.includes("escapes the agent data dir"));
});

test("absent or empty config registers no tool and prints nothing", () => {
	const s = makeSandbox();
	const cases = [
		{ label: "missing gateway-agent.json", config: undefined },
		{ label: "empty settings object", config: {} },
		{ label: "memory section without roots", config: { memory: {} } },
		{ label: "empty roots object", config: { memory: { roots: {} } } },
		{ label: "both root slots unset", config: { memory: { roots: { docs: "", journal: null } } } },
	];
	for (const disabled of cases) {
		if (disabled.config !== undefined) writeConfig(s.agentDir, disabled.config);
		const { tools, warning } = registerCaptured(s.agentDir);
		assert.equal(tools.length, 0, disabled.label);
		assert.equal(warning, "", `${disabled.label}: the inert path prints nothing`);
	}
});

test("valid config registers memory_search and executes against the roots", async () => {
	const s = makeSandbox();
	writeFileSync(
		path.join(s.docs, "runbook.md"),
		"# Ferries\n\nthe ferries timetable gates deploys\n",
	);
	writeFileSync(path.join(s.journal, "2026-01-02.md"), "# Note\n\nferries sighting\n");
	writeConfig(s.agentDir, {
		memory: { roots: { docs: s.docs, journal: s.journal } },
		approvals: { gatedTools: [] },
	});
	const { tools, warning } = registerCaptured(s.agentDir);
	assert.equal(warning, "", "the happy path prints nothing");
	assert.equal(tools.length, 1);
	const tool = tools[0];
	assert.equal(tool.name, "memory_search", "consumer automation allowlists that exact name");
	assert.ok(tool.parameters.properties["query"]);
	assert.ok(tool.parameters.properties["limit"]);
	const result = await tool.execute("wsmem-1", { query: "ferries" });
	assert.deepEqual(
		result.structuredContent.hits.map((hit) => hit.path).sort(),
		[path.join(s.docs, "runbook.md"), path.join(s.journal, "2026-01-02.md")].sort(),
	);
	assert.ok(result.content[0].text.includes("runbook.md"));
	for (const hit of result.structuredContent.hits) {
		assert.ok(hit.preview.length > 0);
		assert.ok(hit.preview.length <= PREVIEW_CHARS);
		assert.equal(typeof hit.score, "number");
	}
	const zero = await tool.execute("wsmem-2", { query: "nonexistent" });
	assert.deepEqual(zero.structuredContent.hits, []);
	assert.ok(zero.content[0].text.includes("no workspace docs match"));
});
