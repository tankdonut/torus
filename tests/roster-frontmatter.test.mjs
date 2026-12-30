import assert from "node:assert/strict";
import { test } from "node:test";

// roster frontmatter contract: agents/*.md frontmatter IS the agent
// definition. parseAgentFile must accept the full field set, apply defaults,
// reject description-less files, and keep the body prompt intact for
// marker substitution.

const { parseAgentFile, AGENTS } = await import("../extensions/personas.ts");

test("parses the full frontmatter field set", () => {
	const raw = [
		"---",
		"name: librarian",
		"description: External-reference researcher",
		"chain: fast",
		"mode: child",
		"aliases: research, docs",
		"tools: read, bash",
		"---",
		"",
		"TORUS AGENT body text",
	].join("\n");
	const def = parseAgentFile("librarian.md", raw);
	assert.ok(def);
	assert.equal(def.name, "librarian");
	assert.equal(def.description, "External-reference researcher");
	assert.equal(def.chain, "fast");
	assert.deepEqual(def.commandAliases, ["research", "docs"]);
	assert.deepEqual(def.tools, ["read", "bash"]);
	assert.ok(def.promptBody?.includes("TORUS AGENT body text"));
	assert.ok(!def.promptBody.includes("name: librarian"), "frontmatter leaked into prompt body");
});

test("defaults: unknown chain falls back to primary, name falls back to filename", () => {
	const raw = "---\ndescription: x\n---\nbody";
	const def = parseAgentFile("build.md", raw);
	assert.ok(def);
	assert.equal(def.name, "build");
	assert.equal(def.chain, "primary");
	assert.equal(def.commandAliases, undefined);
});

test("rejects files without frontmatter or without description", () => {
	assert.equal(parseAgentFile("x.md", "no frontmatter at all"), null);
	assert.equal(parseAgentFile("x.md", "---\nname: x\n---\nbody"), null);
});

test("sandbox: ro and full parse onto the AgentDef", () => {
	const ro = parseAgentFile("watcher.md", "---\ndescription: x\nsandbox: ro\n---\nbody");
	assert.ok(ro);
	assert.equal(ro.sandbox, "ro");
	const full = parseAgentFile("watcher.md", "---\ndescription: x\nsandbox: full\n---\nbody");
	assert.ok(full);
	assert.equal(full.sandbox, "full");
});

test("sandbox: unknown value drops the field and emits a notice naming the file and value", () => {
	const captured = [];
	const original = console.error;
	console.error = (...args) => captured.push(args.map(String).join(" "));
	try {
		const def = parseAgentFile("watcher.md", "---\ndescription: x\nsandbox: bogus\n---\nbody");
		assert.ok(def);
		assert.equal(def.sandbox, undefined);
	} finally {
		console.error = original;
	}
	assert.equal(captured.length, 1, `expected exactly one notice, got ${captured.length}`);
	assert.ok(captured[0].includes("watcher.md"), `notice must name the file, got: ${captured[0]}`);
	assert.ok(
		captured[0].includes("bogus"),
		`notice must name the dropped value, got: ${captured[0]}`,
	);
});

test("sandbox: value-less key and absent key leave no field", () => {
	const valueless = parseAgentFile("watcher.md", "---\ndescription: x\nsandbox:\n---\nbody");
	assert.ok(valueless);
	assert.equal(valueless.sandbox, undefined);
	const absent = parseAgentFile("watcher.md", "---\ndescription: x\n---\nbody");
	assert.ok(absent);
	assert.equal(absent.sandbox, undefined);
});

test("repo roster invariants: current agents load, leader present, librarian carries research alias", () => {
	assert.ok(AGENTS.length >= 5, `expected >=5 agents, got ${AGENTS.length}`);
	const leader = AGENTS.find((a) => a.name === "leader");
	assert.ok(leader, "leader persona missing");
	const librarian = AGENTS.find((a) => a.name === "librarian");
	assert.ok(librarian?.commandAliases?.includes("research"), "librarian alias research missing");
});

test("keyless roster agents carry no sandbox field (leader, builder, dreamer)", () => {
	for (const name of ["leader", "builder", "dreamer"]) {
		const agent = AGENTS.find((a) => a.name === name);
		assert.ok(agent, `${name} persona missing`);
		assert.equal(agent.sandbox, undefined, `${agent.promptFile}: unexpected sandbox field`);
	}
});

test("dispatchToolWarning: task naming a tool outside the persona's allowlist warns, with wildcard coverage honored", async () => {
	const { dispatchToolWarning } = await import("../extensions/roster/index.ts");
	const reviewer = dispatchToolWarning(
		"reviewer",
		"Verify the claim, then append a work_note row: event verified, verifiedBy reviewer.",
	);
	assert.ok(reviewer, "reviewer has no work_note — a dispatch naming it must warn");
	assert.match(reviewer, /"work_note" \(matched: "[^"]*append a work_note row/);
	assert.match(reviewer, /reviewer persona/);
	const negated = dispatchToolWarning("reviewer", "Findings only; do not edit files.");
	assert.ok(negated, "reviewer has no edit — naming it must warn");
	assert.match(
		negated,
		/matched: "[^"]*do not edit files/,
		"the warning quotes the matched region so the lead can judge prose negation",
	);
	assert.equal(
		dispatchToolWarning("builder", "Implement X, then journal a work_note row."),
		undefined,
		"builder grants work_note",
	);
	assert.equal(
		dispatchToolWarning("reviewer", "Grep the diff for trust handoffs."),
		undefined,
		"grep is in the reviewer allowlist",
	);
	assert.equal(
		dispatchToolWarning("looker", "Use look_at on the capture."),
		undefined,
		"looker grants look_at",
	);
	assert.equal(
		dispatchToolWarning("nonexistent-agent", "work_note please"),
		undefined,
		"unknown agent warns nothing",
	);
});
