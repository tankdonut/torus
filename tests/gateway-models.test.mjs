import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { resolveModels } = await import("../extensions/gateway/models.ts");

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-models-"));
let dirCounter = 0;
after(() => {
	rmSync(tmpRoot, { force: true, recursive: true });
});

function newAgentDir(label) {
	dirCounter += 1;
	const dir = join(tmpRoot, `${label}-${dirCounter}`, "agent");
	return dir;
}

/** Minimal loaded-spec shape carrying the given model section. */
function makeSpec(model) {
	return {
		specVersion: 1,
		agent: { name: "test-agent" },
		model,
		mcp: [],
	};
}

const LITELLM_SPEC = makeSpec({
	primary: "litellm/glm-5.3-flash",
	fallbacks: ["litellm/glm-5.3-flash-go"],
	compatible: [
		{ name: "litellm", baseUrl: "http://litellm:4000", apiKeyEnv: "GATEWAY_LITELLM_API_KEY" },
	],
});

const LITELLM_ENV = { GATEWAY_LITELLM_API_KEY: "sk-test-value" };

test("litellm-shaped spec produces the compatible-endpoint provider entry with env reference", () => {
	const agentDir = newAgentDir("litellm");

	const modelsJson = resolveModels(LITELLM_SPEC, { agentDir, env: LITELLM_ENV });

	assert.deepEqual(modelsJson.providers, {
		litellm: {
			baseUrl: "http://litellm:4000",
			apiKey: "$GATEWAY_LITELLM_API_KEY",
			api: "openai-completions",
			models: [{ id: "glm-5.3-flash" }, { id: "glm-5.3-flash-go" }],
		},
	});
	assert.equal(modelsJson.$schema, "https://pi.dev/schemas/models.schema.json");
});

test("fallback order is preserved in the written models list", () => {
	const agentDir = newAgentDir("fallback-order");

	const modelsJson = resolveModels(
		makeSpec({
			primary: "litellm/primary-model",
			fallbacks: ["litellm/first-fallback", "litellm/second-fallback", "litellm/primary-model"],
			compatible: [
				{ name: "litellm", baseUrl: "http://litellm:4000", apiKeyEnv: "GATEWAY_LITELLM_API_KEY" },
			],
		}),
		{ agentDir, env: LITELLM_ENV },
	);

	assert.deepEqual(
		modelsJson.providers["litellm"].models.map((entry) => entry.id),
		["primary-model", "first-fallback", "second-fallback"],
	);
});

test("missing credential env throws naming the env variable", () => {
	const agentDir = newAgentDir("missing-credential");

	assert.throws(
		() => resolveModels(LITELLM_SPEC, { agentDir, env: {} }),
		(error) => error.name === "SpecError" && error.message.includes("GATEWAY_LITELLM_API_KEY"),
	);
	assert.throws(
		() => resolveModels(LITELLM_SPEC, { agentDir, env: { GATEWAY_LITELLM_API_KEY: "" } }),
		(error) => error.name === "SpecError" && error.message.includes("GATEWAY_LITELLM_API_KEY"),
	);
	// An empty-string credential value never reaches the file.
	assert.equal(existsSync(join(agentDir, "models.json")), false);
});

test("a model id with no matching compatible entry throws naming the id", () => {
	const agentDir = newAgentDir("unknown-id");

	assert.throws(
		() =>
			resolveModels(
				makeSpec({
					primary: "unknown/glm-5.3-flash",
					fallbacks: [],
					compatible: [
						{
							name: "litellm",
							baseUrl: "http://litellm:4000",
							apiKeyEnv: "GATEWAY_LITELLM_API_KEY",
						},
					],
				}),
				{ agentDir, env: LITELLM_ENV },
			),
		(error) => error.name === "SpecError" && error.message.includes("unknown/glm-5.3-flash"),
	);
	assert.throws(
		() =>
			resolveModels(
				makeSpec({
					primary: "glm-5.3-flash",
					fallbacks: [],
					compatible: [
						{
							name: "litellm",
							baseUrl: "http://litellm:4000",
							apiKeyEnv: "GATEWAY_LITELLM_API_KEY",
						},
					],
				}),
				{ agentDir, env: LITELLM_ENV },
			),
		(error) => error.name === "SpecError" && error.message.includes("glm-5.3-flash"),
	);
});

test("every declared compatible entry is credential-gated, even unreferenced ones", () => {
	const agentDir = newAgentDir("unreferenced-gate");

	assert.throws(
		() =>
			resolveModels(
				makeSpec({
					primary: "litellm/glm-5.3-flash",
					fallbacks: [],
					compatible: [
						{
							name: "litellm",
							baseUrl: "http://litellm:4000",
							apiKeyEnv: "GATEWAY_LITELLM_API_KEY",
						},
						{ name: "spare", baseUrl: "http://spare:4000", apiKeyEnv: "GATEWAY_SPARE_API_KEY" },
					],
				}),
				{ agentDir, env: LITELLM_ENV },
			),
		(error) => error.name === "SpecError" && error.message.includes("GATEWAY_SPARE_API_KEY"),
	);
});

test("unreferenced compatible entries still become provider entries", () => {
	const agentDir = newAgentDir("unreferenced-provider");

	const modelsJson = resolveModels(
		makeSpec({
			primary: "litellm/glm-5.3-flash",
			fallbacks: [],
			compatible: [
				{ name: "litellm", baseUrl: "http://litellm:4000", apiKeyEnv: "GATEWAY_LITELLM_API_KEY" },
				{ name: "spare", baseUrl: "http://spare:4000", apiKeyEnv: "GATEWAY_SPARE_API_KEY" },
			],
		}),
		{ agentDir, env: { ...LITELLM_ENV, GATEWAY_SPARE_API_KEY: "sk-spare" } },
	);

	assert.deepEqual(modelsJson.providers["spare"], {
		baseUrl: "http://spare:4000",
		apiKey: "$GATEWAY_SPARE_API_KEY",
		api: "openai-completions",
		models: [],
	});
});

test("the written file lands at agentDir/models.json with no resolved secret values", () => {
	const agentDir = newAgentDir("file-write");

	const modelsJson = resolveModels(LITELLM_SPEC, { agentDir, env: LITELLM_ENV });

	const file = join(agentDir, "models.json");
	const written = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual(written, modelsJson);
	assert.equal(written.providers["litellm"].apiKey, "$GATEWAY_LITELLM_API_KEY");
	assert.equal(
		written.providers["litellm"].apiKey.includes(LITELLM_ENV.GATEWAY_LITELLM_API_KEY),
		false,
	);

	// writeJson's tmp+rename leaves no residue: models.json is the only file present.
	assert.deepEqual(readdirSync(agentDir), ["models.json"]);
});
