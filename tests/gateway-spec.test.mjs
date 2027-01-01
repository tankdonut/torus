import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { SpecError, loadAgentSpec, resolveStreamingConfig } = await import(
	"../extensions/gateway/spec.ts"
);

const FIXTURES = join(import.meta.dirname, "fixtures", "gateway");
const DATA = "/tmp/gateway-agent-data";

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-spec-"));
let specCounter = 0;
after(() => {
	rmSync(tmpRoot, { force: true, recursive: true });
});

function writeSpecText(text) {
	specCounter += 1;
	const file = join(tmpRoot, `spec-${specCounter}.json`);
	writeFileSync(file, text);
	return file;
}

function writeSpec(spec) {
	return writeSpecText(JSON.stringify(spec, null, "\t"));
}

function baseSpec() {
	return { specVersion: 1, agent: { name: "test-agent" }, model: { primary: "glm-5.3-flash" } };
}

/** assert.throws validator asserting the error is a SpecError at exactly `path`. */
function specErrorAt(path) {
	return (err) => {
		assert.ok(err instanceof SpecError, `expected SpecError, got ${String(err)}`);
		assert.equal(err.path, path);
		return true;
	};
}

test("unknown top-level and nested keys fail closed naming the JSON path", () => {
	assert.throws(
		() => loadAgentSpec(join(FIXTURES, "unknown-key.json"), { data: DATA }),
		(err) => {
			assert.ok(err instanceof SpecError);
			assert.equal(err.path, "channels");
			assert.match(err.message, /channels/);
			return true;
		},
	);

	const file = writeSpec({
		...baseSpec(),
		channel: { botToken: "t", groups: { "-1": { requireMention: true, policy: "open" } } },
	});
	assert.throws(() => loadAgentSpec(file, { data: DATA }), specErrorAt("channel.groups.-1.policy"));
});

test("unguarded {env:MISSING} throws; unsatisfied if_env goes inert with a warning", () => {
	const unguarded = writeSpec({
		...baseSpec(),
		automations: { defaultTools: { value: "{env:MISSING_TOOLS}" } },
	});
	assert.throws(
		() => loadAgentSpec(unguarded, { data: DATA, env: {} }),
		(err) => {
			assert.ok(err instanceof SpecError);
			assert.equal(err.path, "automations.defaultTools.value");
			assert.match(err.message, /MISSING_TOOLS/);
			return true;
		},
	);

	const guarded = writeSpec({
		...baseSpec(),
		automations: { defaultTools: { value: "{env:MISSING_TOOLS}", if_env: ["MISSING_TOOLS"] } },
	});
	const guardedLoaded = loadAgentSpec(guarded, { data: DATA, env: {} });
	assert.deepEqual(guardedLoaded.spec.automations.defaultTools, []);
	assert.equal(guardedLoaded.warnings.length, 1);
	assert.match(guardedLoaded.warnings[0], /automations\.defaultTools/);
	assert.match(guardedLoaded.warnings[0], /MISSING_TOOLS/);

	const mcpGuarded = writeSpec({
		...baseSpec(),
		mcp: [{ name: "weather", command: "{env:WEATHER_BIN}", if_env: ["WEATHER_BIN"] }],
	});
	const mcpLoaded = loadAgentSpec(mcpGuarded, { data: DATA, env: {} });
	assert.deepEqual(mcpLoaded.spec.mcp, []);
	assert.equal(mcpLoaded.warnings.length, 1);
	assert.match(mcpLoaded.warnings[0], /weather/);
	assert.match(mcpLoaded.warnings[0], /WEATHER_BIN/);

	const satisfied = writeSpec({
		...baseSpec(),
		mcp: [{ name: "weather", command: "{env:WEATHER_BIN}", if_env: ["WEATHER_BIN"] }],
	});
	const satisfiedLoaded = loadAgentSpec(satisfied, {
		data: DATA,
		env: { WEATHER_BIN: "/usr/bin/weather" },
	});
	assert.deepEqual(satisfiedLoaded.warnings, []);
	assert.equal(satisfiedLoaded.spec.mcp[0].command, "/usr/bin/weather");
});

test("split_csv on an empty csv names the env var; merge unions with the stored list", () => {
	const empty = writeSpec({
		...baseSpec(),
		automations: { defaultTools: { value: "{env:EMPTY_TOOLS}", split_csv: true } },
	});
	assert.throws(
		() => loadAgentSpec(empty, { data: DATA, env: { EMPTY_TOOLS: " , ," } }),
		(err) => {
			assert.ok(err instanceof SpecError);
			assert.match(err.message, /split_csv/);
			assert.match(err.message, /EMPTY_TOOLS/);
			return true;
		},
	);

	const merged = writeSpec({
		...baseSpec(),
		automations: {
			defaultTools: {
				stored: ["read", "grep"],
				value: "{env:EXTRA_TOOLS}",
				split_csv: true,
				merge: true,
			},
		},
	});
	const mergedLoaded = loadAgentSpec(merged, {
		data: DATA,
		env: { EXTRA_TOOLS: "bash, grep , read" },
	});
	assert.deepEqual(mergedLoaded.spec.automations.defaultTools, ["read", "grep", "bash"]);

	const replaced = writeSpec({
		...baseSpec(),
		automations: {
			defaultTools: { stored: ["read"], value: "{env:EXTRA_TOOLS}", split_csv: true },
		},
	});
	const replacedLoaded = loadAgentSpec(replaced, { data: DATA, env: { EXTRA_TOOLS: "bash" } });
	assert.deepEqual(replacedLoaded.spec.automations.defaultTools, ["bash"]);
});

test("{data} resolves to the provided data root in every string position", () => {
	const file = writeSpec({
		...baseSpec(),
		model: {
			primary: "m",
			compatible: [{ name: "litellm", baseUrl: "{data}/litellm", apiKeyEnv: "KEY" }],
		},
		memory: { search: { enabled: true, extraPaths: ["{data}/docs"] } },
		mcp: [
			{
				name: "fs",
				command: "{data}/bin/fs",
				args: ["--root", "{data}/ws"],
				env: { ROOT: "{data}/ws" },
				headers: { "X-Root": "{data}/ws" },
			},
		],
		automations: { dir: "{data}/automations" },
		seed: {
			workspace: "{data}/seed/ws",
			skills: ["{data}/seed/skills"],
			docs: ["{data}/seed/docs"],
		},
	});
	const { spec, warnings } = loadAgentSpec(file, { data: DATA });
	assert.deepEqual(warnings, []);
	assert.equal(spec.model.compatible[0].baseUrl, `${DATA}/litellm`);
	assert.deepEqual(spec.memory.search.extraPaths, [`${DATA}/docs`]);
	assert.equal(spec.mcp[0].command, `${DATA}/bin/fs`);
	assert.deepEqual(spec.mcp[0].args, ["--root", `${DATA}/ws`]);
	assert.deepEqual(spec.mcp[0].env, { ROOT: `${DATA}/ws` });
	assert.deepEqual(spec.mcp[0].headers, { "X-Root": `${DATA}/ws` });
	assert.equal(spec.automations.dir, `${DATA}/automations`);
	assert.equal(spec.seed.workspace, `${DATA}/seed/ws`);
	assert.deepEqual(spec.seed.skills, [`${DATA}/seed/skills`]);
	assert.deepEqual(spec.seed.docs, [`${DATA}/seed/docs`]);
});

test("unknown braces are errors", () => {
	const unknownToken = writeSpec({ ...baseSpec(), automations: { dir: "{bogus}" } });
	assert.throws(() => loadAgentSpec(unknownToken, { data: DATA }), /unknown template token/);

	const unclosed = writeSpec({ ...baseSpec(), automations: { dir: "{unclosed" } });
	assert.throws(() => loadAgentSpec(unclosed, { data: DATA }), /unclosed brace/);
});

test("channel.botToken referencing a missing env yields a warning and an inert channel", () => {
	const inert = writeSpec({ ...baseSpec(), channel: { botToken: "{env:GATEWAY_TG_TOKEN}" } });
	const inertLoaded = loadAgentSpec(inert, { data: DATA, env: {} });
	assert.equal(inertLoaded.spec.channel.botToken, null);
	assert.equal(inertLoaded.warnings.length, 1);
	assert.match(inertLoaded.warnings[0], /GATEWAY_TG_TOKEN/);
	assert.match(inertLoaded.warnings[0], /channel\.botToken/);

	const configured = writeSpec({ ...baseSpec(), channel: { botToken: "{env:GATEWAY_TG_TOKEN}" } });
	const configuredLoaded = loadAgentSpec(configured, {
		data: DATA,
		env: { GATEWAY_TG_TOKEN: "tok" },
	});
	assert.equal(configuredLoaded.spec.channel.botToken, "tok");
	assert.deepEqual(configuredLoaded.warnings, []);

	const otherMissing = writeSpec({
		...baseSpec(),
		channel: { botToken: "literal", dmAllowlist: { value: "{env:UNSET_LIST}" } },
	});
	assert.throws(
		() => loadAgentSpec(otherMissing, { data: DATA, env: {} }),
		(err) => {
			assert.ok(err instanceof SpecError);
			assert.equal(err.path, "channel.dmAllowlist.value");
			assert.match(err.message, /UNSET_LIST/);
			return true;
		},
	);
});

test("mcp entries require command XOR url", () => {
	const both = writeSpec({
		...baseSpec(),
		mcp: [{ name: "x", command: "c", url: "https://x.example.invalid" }],
	});
	assert.throws(() => loadAgentSpec(both, { data: DATA }), specErrorAt("mcp[0]"));

	const neither = writeSpec({ ...baseSpec(), mcp: [{ name: "x" }] });
	assert.throws(() => loadAgentSpec(neither, { data: DATA }), specErrorAt("mcp[0]"));
});

test("file-level failures carry the file path; specVersion is checked before any other key", () => {
	const missing = join(tmpRoot, "does-not-exist.json");
	assert.throws(() => loadAgentSpec(missing, { data: DATA }), specErrorAt(missing));

	const unparseable = writeSpecText("{oops");
	assert.throws(() => loadAgentSpec(unparseable, { data: DATA }), specErrorAt(unparseable));

	const badVersion = writeSpec({ specVersion: 2, bogus: true });
	assert.throws(() => loadAgentSpec(badVersion, { data: DATA }), /unsupported specVersion 2/);
});

test("fixture valid.json loads to the expected typed shape", () => {
	const { spec, warnings } = loadAgentSpec(join(FIXTURES, "valid.json"), { data: DATA });
	assert.deepEqual(warnings, []);
	assert.equal(spec.specVersion, 1);
	assert.deepEqual(spec.agent, { name: "fixture-agent" });
	assert.deepEqual(spec.model, {
		primary: "glm-5.3-flash",
		fallbacks: ["glm-5.3"],
		compatible: [
			{ name: "litellm", baseUrl: `${DATA}/models/litellm`, apiKeyEnv: "GATEWAY_LITELLM_API_KEY" },
		],
	});
	assert.deepEqual(spec.channel, {
		botToken: "fixture-bot-token",
		dmAllowlist: ["100", "200"],
		groups: { "-42": { requireMention: true, allowFrom: ["100"] } },
		topics: { alerts: { topicEnv: "GATEWAY_TELEGRAM_TOPIC_ALERTS" } },
		mediaMaxMb: 20,
	});
	assert.deepEqual(spec.memory, { search: { enabled: true, extraPaths: [`${DATA}/docs`] } });
	assert.deepEqual(spec.mcp, [
		{
			name: "fs",
			command: `${DATA}/bin/fs-server`,
			args: ["--root", `${DATA}/workspace`],
			env: { FS_ROOT: `${DATA}/workspace` },
			headers: {},
			timeout: 30,
		},
		{
			name: "search",
			url: "https://search.example.invalid/mcp",
			args: [],
			env: {},
			headers: { Authorization: "Bearer fixture-key" },
		},
	]);
	assert.deepEqual(spec.approvals, {
		gatedTools: ["bash"],
		timeoutMs: 120000,
		topicEnv: "GATEWAY_TELEGRAM_TOPIC_APPROVALS",
		severity: "high",
	});
	assert.deepEqual(spec.automations, {
		dir: `${DATA}/automations`,
		model: "glm-5.3-flash",
		defaultTools: ["read", "grep"],
	});
	assert.deepEqual(spec.seed, {
		workspace: `${DATA}/seed/workspace`,
		skills: [`${DATA}/seed/skills`],
		docs: [`${DATA}/seed/docs`],
	});
});

function streamingSpec(streaming) {
	const file = writeSpec({ ...baseSpec(), channel: { botToken: "t", streaming } });
	return loadAgentSpec(file, { data: DATA }).spec.channel;
}

function defaultResolved() {
	return { mode: "off", labels: ["Working"], maxLines: 8, maxLineChars: 120, toolProgress: false };
}

test("streaming section loads and resolves defaults for the unset keys", () => {
	const channel = streamingSpec({ mode: "progress", progress: { maxLines: 4 } });
	assert.deepEqual(channel.streaming, { mode: "progress", progress: { maxLines: 4 } });
	assert.deepEqual(resolveStreamingConfig(channel), {
		mode: "progress",
		labels: ["Working"],
		maxLines: 4,
		maxLineChars: 120,
		toolProgress: false,
	});
});

test("a spec without a streaming section resolves mode off and every default", () => {
	const file = writeSpec({ ...baseSpec(), channel: { botToken: "t" } });
	const { spec } = loadAgentSpec(file, { data: DATA });
	assert.equal(spec.channel.streaming, undefined);
	assert.deepEqual(resolveStreamingConfig(spec.channel), defaultResolved());
	assert.deepEqual(resolveStreamingConfig(undefined), defaultResolved());
});

test("streaming.mode: off loads; mode: block aborts quoting the offending value", () => {
	const channel = streamingSpec({ mode: "off" });
	assert.equal(channel.streaming.mode, "off");
	assert.equal(resolveStreamingConfig(channel).mode, "off");

	const file = writeSpec({
		...baseSpec(),
		channel: { botToken: "t", streaming: { mode: "block" } },
	});
	assert.throws(
		() => loadAgentSpec(file, { data: DATA }),
		(err) => {
			assert.ok(err instanceof SpecError);
			assert.equal(err.path, "channel.streaming.mode");
			assert.match(err.message, /"block"/);
			return true;
		},
	);
});

test("label and labels resolve to the settled label pool", () => {
	const hidden = streamingSpec({ mode: "progress", progress: { label: false } });
	assert.deepEqual(hidden.streaming.progress, { label: false });
	assert.deepEqual(resolveStreamingConfig(hidden).labels, []);

	const pinned = streamingSpec({ progress: { label: "Working", labels: ["A", "B"] } });
	assert.deepEqual(resolveStreamingConfig(pinned).labels, ["Working"]);

	const pool = streamingSpec({ progress: { labels: ["A", "B"] } });
	assert.deepEqual(resolveStreamingConfig(pool).labels, ["A", "B"]);

	const tokens = streamingSpec({ progress: { labels: ["{data}/label"] } });
	assert.deepEqual(resolveStreamingConfig(tokens).labels, [`${DATA}/label`]);

	const empty = writeSpec({
		...baseSpec(),
		channel: { botToken: "t", streaming: { progress: { labels: [""] } } },
	});
	assert.throws(
		() => loadAgentSpec(empty, { data: DATA }),
		specErrorAt("channel.streaming.progress.labels[0]"),
	);
});

test("maxLines and maxLineChars reject zero, negatives, and fractions", () => {
	for (const [key, value] of [
		["maxLines", 0],
		["maxLines", -1],
		["maxLines", 1.5],
		["maxLineChars", 0],
		["maxLineChars", -1],
		["maxLineChars", 1.5],
	]) {
		const file = writeSpec({
			...baseSpec(),
			channel: { botToken: "t", streaming: { progress: { [key]: value } } },
		});
		assert.throws(
			() => loadAgentSpec(file, { data: DATA }),
			specErrorAt(`channel.streaming.progress.${key}`),
		);
	}
});

test("toolProgress loads as a boolean and rejects other types", () => {
	const channel = streamingSpec({ mode: "progress", progress: { toolProgress: true } });
	assert.deepEqual(channel.streaming.progress, { toolProgress: true });
	assert.equal(resolveStreamingConfig(channel).toolProgress, true);

	const file = writeSpec({
		...baseSpec(),
		channel: { botToken: "t", streaming: { progress: { toolProgress: "yes" } } },
	});
	assert.throws(
		() => loadAgentSpec(file, { data: DATA }),
		specErrorAt("channel.streaming.progress.toolProgress"),
	);
});

test("unknown keys anywhere under streaming abort the boot naming the path", () => {
	const top = writeSpec({
		...baseSpec(),
		channel: { botToken: "t", streaming: { narration: true } },
	});
	assert.throws(
		() => loadAgentSpec(top, { data: DATA }),
		specErrorAt("channel.streaming.narration"),
	);

	const nested = writeSpec({
		...baseSpec(),
		channel: { botToken: "t", streaming: { progress: { commandText: "x" } } },
	});
	assert.throws(
		() => loadAgentSpec(nested, { data: DATA }),
		specErrorAt("channel.streaming.progress.commandText"),
	);

	const shape = writeSpec({
		...baseSpec(),
		channel: { botToken: "t", streaming: { progress: "fast" } },
	});
	assert.throws(
		() => loadAgentSpec(shape, { data: DATA }),
		specErrorAt("channel.streaming.progress"),
	);
});
