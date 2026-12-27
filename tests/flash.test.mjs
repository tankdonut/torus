import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Fast-tier-only mode (torus --flash, or TORUS_FLASH=1): the launcher's flag
// extractor, the chain collapse (the primary tier resolves as the fast tier
// for every consumer), and the session_start pin with its statusline chip.
// TORUS_HOME and TORUS_ROOT land before any extension import (the roster
// loads agents/ at module load), and every built-in provider gets a dummy
// credential so all chain legs are available.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-flash-test-"));
process.env["TORUS_HOME"] = HOME;

const ROOT = mkdtempSync(path.join(tmpdir(), "torus-flash-fixture-root-"));
const FIXTURE_AGENTS = path.join(ROOT, "agents");
mkdirSync(FIXTURE_AGENTS, { recursive: true });
function fixtureAgent(name, description, extra = []) {
	writeFileSync(
		path.join(FIXTURE_AGENTS, `${name}.md`),
		[
			"---",
			`name: ${name}`,
			`description: ${description}`,
			"chain: primary",
			...extra,
			"tools: read",
			"---",
			"",
			`Fixture ${name} body.`,
			"",
		].join("\n"),
		"utf8",
	);
}
fixtureAgent("worker", "Fixture chain-primary worker");
fixtureAgent("bigpin", "Fixture agent pinning a primary-only model", ["model: zai/glm-5.4"]);
process.env["TORUS_ROOT"] = ROOT;

const CREDENTIAL_KEYS = ["ZAI_API_KEY", "OPENCODE_API_KEY", "RADIUS_API_KEY"];
const PREV_CREDENTIALS = Object.fromEntries(CREDENTIAL_KEYS.map((key) => [key, process.env[key]]));
for (const key of CREDENTIAL_KEYS) process.env[key] = "torus-test-dummy";
delete process.env["TORUS_FLASH"];

const { extractFlash } = await import("../runtime/bin/flash.mjs");
const models = await import("../extensions/models/index.ts");
const personas = await import("../extensions/personas.ts");
const modelFallback = await import("../extensions/model-fallback/index.ts");
const { torusChips } = await import("../extensions/statusline-chip.ts");

after(() => {
	for (const key of CREDENTIAL_KEYS) {
		if (PREV_CREDENTIALS[key] === undefined) delete process.env[key];
		else process.env[key] = PREV_CREDENTIALS[key];
	}
	delete process.env["TORUS_FLASH"];
	rmSync(HOME, { recursive: true, force: true });
	rmSync(ROOT, { recursive: true, force: true });
});

const DEFAULT_PRIMARY = [
	"zai/glm-5.4",
	"opencode-go/glm-5.4",
	"radius/glm-5.4",
	"zai/glm-5.3-flash",
	"opencode-go/glm-5.3-flash",
	"radius/glm-5.3-flash",
];
const DEFAULT_FAST = ["zai/glm-5.3-flash", "opencode-go/glm-5.3-flash", "radius/glm-5.3-flash"];

const CONFIG_JSON = path.join(HOME, "config.json");
function writeConfig(value) {
	writeFileSync(CONFIG_JSON, JSON.stringify(value), "utf8");
}
function removeConfig() {
	rmSync(CONFIG_JSON, { force: true });
}

test("extractFlash strips the flag in both spellings from anywhere in argv", () => {
	assert.deepEqual(extractFlash(["a", "--flash", "b"]), { argv: ["a", "b"], sawFlag: true });
	assert.deepEqual(extractFlash(["--flash=1", "-p", "task"]), {
		argv: ["-p", "task"],
		sawFlag: true,
	});
	assert.deepEqual(extractFlash(["--flash", "--flash", "-p"]), { argv: ["-p"], sawFlag: true });
	assert.deepEqual(extractFlash(["-p", "task"]), { argv: ["-p", "task"], sawFlag: false });
});

test("flashActive: env 1 turns the mode on, other values stay off, an argv flag counts", () => {
	delete process.env["TORUS_FLASH"];
	assert.equal(models.flashActive(), false);
	process.env["TORUS_FLASH"] = "0";
	assert.equal(models.flashActive(), false);
	process.env["TORUS_FLASH"] = "1";
	assert.equal(models.flashActive(), true);
	delete process.env["TORUS_FLASH"];
	process.argv.push("--flash");
	assert.equal(models.flashActive(), true);
	process.argv.pop();
	process.argv.push("--flash=1");
	assert.equal(models.flashActive(), true, "a --flash=<value> token selects the mode");
	process.argv.pop();
	process.argv.push("--flash=0");
	assert.equal(models.flashActive(), true, "any value selects: values are not read");
	process.argv.pop();
	assert.equal(models.flashActive(), false);
});

test("under flash the primary tier resolves as the fast tier for every consumer", () => {
	removeConfig();
	delete process.env["TORUS_FLASH"];
	assert.deepEqual(models.resolveModels("primary"), DEFAULT_PRIMARY);

	process.env["TORUS_FLASH"] = "1";
	assert.deepEqual(models.resolveModels("primary"), DEFAULT_FAST);
	assert.deepEqual(models.resolveModels("fast"), DEFAULT_FAST);
	assert.equal(models.resolveRequestedModel("primary"), "zai/glm-5.3-flash");
	assert.equal(models.resolveRequestedModel("fast"), "zai/glm-5.3-flash");
	assert.equal(
		models.resolveRequestedModel("zai/glm-5.4"),
		undefined,
		"a primary-only exact id is rejected like a credential-less one",
	);
	assert.equal(
		models.resolveRequestedModel("opencode-go/glm-5.3-flash"),
		"opencode-go/glm-5.3-flash",
	);
	assert.equal(
		models.availableModels().some((m) => m.includes("glm-5.4")),
		false,
	);

	assert.equal(personas.plannedRunModel("worker"), "zai/glm-5.3-flash");
	assert.equal(
		personas.plannedRunModel("bigpin"),
		"zai/glm-5.3-flash",
		"a frontmatter pin outside the fast chain defers to the chain head",
	);
	assert.equal(personas.plannedRunModel("worker", "primary"), "zai/glm-5.3-flash");
	assert.equal(personas.plannedRunModel("worker", "zai/glm-5.4"), undefined);

	const text = personas.rosterText();
	assert.ok(text.includes("flash mode: the primary tier resolves as the fast tier"));
	assert.ok(text.includes("[chain=primary -> zai/glm-5.3-flash]"));
	assert.equal(
		text.includes("glm-5.4"),
		false,
		"roster text names no primary-only model under flash",
	);

	delete process.env["TORUS_FLASH"];
	assert.deepEqual(
		models.resolveModels("primary"),
		DEFAULT_PRIMARY,
		"removing the env restores the tier",
	);
	assert.equal(personas.rosterText().includes("flash mode:"), false);
	assert.equal(personas.plannedRunModel("bigpin"), "zai/glm-5.4");
});

test("under flash a chains-section fast override is what the primary tier resolves as", () => {
	process.env["TORUS_FLASH"] = "1";
	writeConfig({ chains: { fast: ["zai/custom-model"], primary: ["zai/glm-5.4"] } });
	assert.deepEqual(models.resolveModels("primary"), ["zai/custom-model"]);
	assert.deepEqual(models.resolveModels("fast"), ["zai/custom-model"]);
	assert.equal(
		models.resolveRequestedModel("zai/glm-5.4"),
		undefined,
		"a configured primary tier is not reachable under flash",
	);
	delete process.env["TORUS_FLASH"];
	assert.deepEqual(
		models.resolveModels("primary"),
		["zai/glm-5.4"],
		"without the env the configured primary tier is reachable again",
	);
	removeConfig();
	assert.deepEqual(models.resolveModels("primary"), DEFAULT_PRIMARY);
});

function harness(model) {
	const handlers = {};
	const setModelCalls = [];
	const notifies = [];
	const registry = {
		"zai/glm-5.3-flash": { provider: "zai", id: "glm-5.3-flash", contextWindow: 128000 },
		"opencode-go/glm-5.3-flash": {
			provider: "opencode-go",
			id: "glm-5.3-flash",
			contextWindow: 128000,
		},
		"radius/glm-5.3-flash": { provider: "radius", id: "glm-5.3-flash", contextWindow: 128000 },
	};
	const fakePi = {
		on: (event, handler) => {
			handlers[event] = handler;
		},
		setModel: (target) => {
			setModelCalls.push(`${target.provider}/${target.id}`);
			return true;
		},
	};
	const ctx = {
		hasUI: true,
		model,
		modelRegistry: { find: (provider, id) => registry[`${provider}/${id}`] },
		ui: {
			notify: (message, type) => notifies.push({ message, type }),
			theme: { fg: (color, text) => `<${color}>${text}</${color}>` },
		},
	};
	modelFallback.default(fakePi);
	return { handlers, setModelCalls, notifies, ctx };
}

async function startSession(h, reason = "startup") {
	await h.handlers.session_start({ type: "session_start", reason }, h.ctx);
}

test("session_start under flash: off-chain models move to the fast head, on-chain models stay, chip always", async () => {
	delete process.env["TORUS_FLASH"];
	torusChips().clear();
	let h = harness({ provider: "zai", id: "glm-5.4", contextWindow: 128000 });
	await startSession(h);
	assert.deepEqual(h.setModelCalls, [], "no flag, no pin");
	assert.equal(torusChips().get(modelFallback.FLASH_STATUS_KEY), undefined, "no flag, no chip");

	process.env["TORUS_FLASH"] = "1";
	h = harness({ provider: "zai", id: "glm-5.4", contextWindow: 128000 });
	await startSession(h);
	assert.deepEqual(h.setModelCalls, ["zai/glm-5.3-flash"]);
	assert.deepEqual(h.notifies, [
		{ message: "flash: session model set to zai/glm-5.3-flash", type: "info" },
	]);
	assert.equal(torusChips().get(modelFallback.FLASH_STATUS_KEY), "<accent>flash</accent>");

	h = harness(undefined);
	await startSession(h);
	assert.deepEqual(
		h.setModelCalls,
		["zai/glm-5.3-flash"],
		"a session with no model yet lands on the fast head",
	);

	h = harness({ provider: "opencode-go", id: "glm-5.3-flash", contextWindow: 128000 });
	await startSession(h, "resume");
	assert.deepEqual(
		h.setModelCalls,
		[],
		"a resumed session on the fast chain keeps its recorded model",
	);
	assert.deepEqual(h.notifies, []);
	assert.equal(torusChips().get(modelFallback.FLASH_STATUS_KEY), "<accent>flash</accent>");

	h = harness({ provider: "zai", id: "glm-5.4", contextWindow: 128000 });
	h.ctx.modelRegistry.find = () => undefined;
	await startSession(h);
	assert.deepEqual(h.setModelCalls, [], "a head the registry lacks leaves the session alone");
	assert.deepEqual(h.notifies, []);
	assert.equal(
		torusChips().get(modelFallback.FLASH_STATUS_KEY),
		"<accent>flash</accent>",
		"the chip still marks the mode",
	);
	delete process.env["TORUS_FLASH"];
});

test("session_start under flash with no credentialed fast model leaves the session untouched, chip painted", async () => {
	process.env["TORUS_FLASH"] = "1";
	const saved = Object.fromEntries(CREDENTIAL_KEYS.map((key) => [key, process.env[key]]));
	const savedAgentDir = process.env["PI_CODING_AGENT_DIR"];
	const emptyAgentDir = mkdtempSync(path.join(tmpdir(), "torus-flash-empty-agent-"));
	for (const key of CREDENTIAL_KEYS) delete process.env[key];
	// The credential gate also reads the engine's auth.json and models.json in
	// the agent dir; an empty dir makes every provider unavailable regardless
	// of this machine's logins.
	process.env["PI_CODING_AGENT_DIR"] = emptyAgentDir;
	try {
		torusChips().clear();
		const h = harness({ provider: "zai", id: "glm-5.4", contextWindow: 128000 });
		await startSession(h);
		assert.deepEqual(h.setModelCalls, [], "no credentialed fast model: no pin, no crash");
		assert.deepEqual(h.notifies, []);
		assert.equal(
			torusChips().get(modelFallback.FLASH_STATUS_KEY),
			"<accent>flash</accent>",
			"the chip still marks the mode",
		);
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		if (savedAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
		else process.env["PI_CODING_AGENT_DIR"] = savedAgentDir;
		rmSync(emptyAgentDir, { recursive: true, force: true });
		delete process.env["TORUS_FLASH"];
	}
});
