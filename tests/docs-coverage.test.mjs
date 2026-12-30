import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const doc = readFileSync(path.join(root, "docs/reference/extensions.md"), "utf8");
const configDocPath = path.join(root, "docs/reference/configuration.md");
const configDoc = readFileSync(configDocPath, "utf8");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

function collectTs(dir, acc = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) collectTs(full, acc);
		else if (entry.name.endsWith(".ts")) acc.push(full);
	}
	return acc;
}

const sources = collectTs(path.join(root, "extensions"))
	.map((f) => readFileSync(f, "utf8"))
	.join("\n");

test("every pi.extensions entry appears in docs/reference/extensions.md", () => {
	for (const entry of pkg.pi.extensions) {
		let name;
		if (entry.startsWith("./node_modules/")) {
			name = entry.split("/")[2];
		} else {
			name = path.basename(entry);
		}
		assert.ok(
			doc.includes(name),
			`docs/reference/extensions.md missing extension: ${name} (${entry})`,
		);
	}
});

test("every registered tool/check name in extensions/ appears in docs/reference/extensions.md", () => {
	const names = [...sources.matchAll(/name:\s*"([a-z_]+)"/g)].map((m) => m[1]);
	assert.ok(names.length > 20, `tool-name extraction looks broken (found ${names.length})`);
	for (const name of new Set(names)) {
		assert.ok(doc.includes(name), `docs/reference/extensions.md missing tool/check name: ${name}`);
	}
});

/**
 * TORUS_* names the concatenated sources read: bracket literals plus reads
 * through a same-name const binding (`const X_ENV = "TORUS_X";
 * process.env[X_ENV]`), which a literal-only match never sees. Const values
 * count in both quote styles, with an optional `: string` annotation, and as
 * backtick literals without interpolation.
 */
function extractEnvReads(text) {
	const consts = new Map(
		[...text.matchAll(/const ([A-Z][A-Z0-9_]*)(?::\s*string)? = (["'`])(TORUS_[A-Z_]+)\2/g)].map(
			(m) => [m[1], m[3]],
		),
	);
	const literals = [...text.matchAll(/process\.env\["(TORUS_[A-Z_]+)"\]/g)].map((m) => m[1]);
	const viaConst = [...text.matchAll(/process\.env\[([A-Z][A-Z0-9_]*)\]/g)]
		.map((m) => consts.get(m[1]))
		.filter((v) => v !== undefined);
	return [...literals, ...viaConst];
}

test("every TORUS_* env read in extensions/ appears in the docs", () => {
	const vars = extractEnvReads(sources);
	assert.ok(vars.length > 15, `env-var extraction looks broken (found ${vars.length})`);
	for (const v of new Set(vars)) {
		assert.ok(
			doc.includes(v) || configDoc.includes(v),
			`docs/reference/extensions.md or docs/reference/configuration.md missing env var: ${v}`,
		);
	}
});

test("env-read extraction resolves const-indirected reads so they cannot skip the docs check", () => {
	const fixture = [
		'export const FOO_ENV = "TORUS_FOO";',
		'const TYPED_ENV: string = "TORUS_BAZ";',
		"const SINGLE_ENV = 'TORUS_Q';",
		'const UNRELATED = "NOT_TORUS";',
		"process.env[FOO_ENV];",
		'process.env["TORUS_BAR"];',
		"process.env[UNBOUND_NAME];",
		"process.env[UNRELATED];",
		"process.env[TYPED_ENV];",
		"process.env[SINGLE_ENV];",
	].join("\n");
	assert.deepEqual(
		new Set(extractEnvReads(fixture)),
		new Set(["TORUS_FOO", "TORUS_BAR", "TORUS_BAZ", "TORUS_Q"]),
	);
});

test("every child extension in engine-child.ts appears in the child-set sentence", () => {
	const childSource = readFileSync(path.join(root, "extensions", "engine-child.ts"), "utf8");
	const children = [
		...childSource.matchAll(/path\.join\(root, "extensions", "([a-z0-9-]+)", "index\.ts"\)/g),
	].map((m) => m[1]);
	assert.ok(children.length >= 5, `child-set extraction looks broken (found ${children.length})`);
	const lineStart = doc.indexOf("Delegated children load:");
	assert.ok(lineStart !== -1, "docs/reference/extensions.md missing the child-set sentence");
	const eol = doc.indexOf("\n", lineStart);
	const sentence = doc.slice(lineStart, eol === -1 ? undefined : eol);
	for (const name of children) {
		assert.ok(
			sentence.includes(`\`${name}\``),
			`docs/reference/extensions.md child-set sentence missing extension: ${name}`,
		);
	}
});

test("docs/reference/skills.md exists and documents Agent Skills portability", () => {
	const skillsDocPath = path.join(root, "docs/reference/skills.md");
	assert.ok(existsSync(skillsDocPath), "docs/reference/skills.md does not exist");
	const skillsDoc = readFileSync(skillsDocPath, "utf8");
	for (const token of ["~/.agents/skills/", "~/.claude/skills/", "agentskills.io"]) {
		assert.ok(skillsDoc.includes(token), `docs/reference/skills.md missing token: ${token}`);
	}
});

test("docs/guides/instructions.md exists and documents AGENTS.md discovery and precedence", () => {
	const instructionsDocPath = path.join(root, "docs/guides/instructions.md");
	assert.ok(existsSync(instructionsDocPath), "docs/guides/instructions.md does not exist");
	const instructionsDoc = readFileSync(instructionsDocPath, "utf8");
	for (const token of ["{{AGENTS}}", "CLAUDE.md", "subdirector"]) {
		assert.ok(
			instructionsDoc.includes(token),
			`docs/guides/instructions.md missing token: ${token}`,
		);
	}
});

test("SECURITY.md exists and documents trust handoffs and disclosure", () => {
	const securityDocPath = path.join(root, "SECURITY.md");
	assert.ok(existsSync(securityDocPath), "SECURITY.md does not exist");
	const securityDoc = readFileSync(securityDocPath, "utf8");
	for (const token of ["config.json", "Disclosure", "cc-safety-net", "torus_monitor"]) {
		assert.ok(securityDoc.includes(token), `SECURITY.md missing token: ${token}`);
	}
});

test("MCP per-agent exposure policy is documented", () => {
	const start = doc.indexOf("### `mcp`");
	assert.ok(start !== -1, "docs/reference/extensions.md missing the mcp section");
	const end = doc.indexOf("\n### ", start);
	const section = doc.slice(start, end === -1 ? undefined : end);
	for (const token of ['exposure: "direct"', 'exposure: "codemode"', "mcp__grep_app__*"]) {
		assert.ok(
			section.includes(token),
			`docs/reference/extensions.md mcp section missing policy token: ${token}`,
		);
	}
});

test("MCP spec status and stateless-server smoke are documented", () => {
	for (const token of ["2025-11-25", "2026-07-28"]) {
		assert.ok(
			doc.includes(token),
			`docs/reference/extensions.md missing MCP spec revision: ${token}`,
		);
	}
	assert.ok(
		doc.includes("MCP spec status"),
		"docs/reference/extensions.md missing the MCP spec status note",
	);
	const smokeDocPath = path.join(root, "docs/contrib/smoke-checklist.md");
	assert.ok(existsSync(smokeDocPath), "docs/contrib/smoke-checklist.md does not exist");
	const smokeDoc = readFileSync(smokeDocPath, "utf8");
	assert.ok(
		smokeDoc.includes("stateless"),
		"docs/contrib/smoke-checklist.md missing stateless MCP smoke",
	);
});

test("release workflow pins the mcp-audit engine-pin bump step", () => {
	const releaseDocPath = path.join(root, "docs/contrib/release-workflow.md");
	assert.ok(existsSync(releaseDocPath), "docs/contrib/release-workflow.md does not exist");
	const releaseDoc = readFileSync(releaseDocPath, "utf8");
	for (const token of ["mcp-audit", "tests/mcp-stateless.test.mjs"]) {
		assert.ok(
			releaseDoc.includes(token),
			`docs/contrib/release-workflow.md missing token: ${token}`,
		);
	}
});

test("docs/bench/efficiency.md documents the overhead bench method", () => {
	const benchDocPath = path.join(root, "docs/bench/efficiency.md");
	assert.ok(existsSync(benchDocPath), "docs/bench/efficiency.md does not exist");
	const benchDoc = readFileSync(benchDocPath, "utf8");
	for (const token of ["bench:overhead", "cache", "## Summary"]) {
		assert.ok(benchDoc.includes(token), `docs/bench/efficiency.md missing token: ${token}`);
	}
});

test("ambient model calls map covers every site and records the no-op decision", () => {
	const start = doc.indexOf("## Ambient model calls");
	assert.ok(start !== -1, "docs/reference/extensions.md missing the Ambient model calls section");
	const end = doc.indexOf("\n## ", start + 1);
	const section = doc.slice(start, end === -1 ? undefined : end);
	for (const token of [
		"session-title",
		"dreamer",
		"comment-checker",
		"monitor",
		"classify(",
		"TORUS_CLASSIFY_MODEL",
	]) {
		assert.ok(section.includes(token), `ambient model calls section missing token: ${token}`);
	}
	assert.ok(
		section.includes("Decision: no-op"),
		"ambient model calls section missing the no-op decision",
	);
	// the no-op is load-bearing: nothing in extensions/ reads the opt-in, so
	// behavior with the env var unset (or set) is identical to the mapped code
	assert.ok(
		!sources.includes("TORUS_CLASSIFY_MODEL"),
		"no-op violated: extensions/ reads TORUS_CLASSIFY_MODEL",
	);
});
test("engine config surfaces section documents all four pinned-engine levers", () => {
	const start = configDoc.indexOf("## Engine config surfaces");
	assert.ok(
		start !== -1,
		"docs/reference/configuration.md missing the Engine config surfaces section",
	);
	const end = configDoc.indexOf("\n## ", start + 1);
	const section = configDoc.slice(start, end === -1 ? undefined : end);
	for (const token of [".pi/mcp.json", "cimd", "samplingParamsByThinkingLevel", "azure"]) {
		assert.ok(section.includes(token), `engine config surfaces section missing token: ${token}`);
	}
});

test("configuration.md covers every registered config section and knob", () => {
	const sectionsSource = readFileSync(
		path.join(root, "extensions", "config", "sections.ts"),
		"utf8",
	);
	const sectionNames = [...sectionsSource.matchAll(/name:\s*"([a-zA-Z]+)"/g)].map((m) => m[1]);
	assert.ok(
		sectionNames.length >= 4,
		`config-section extraction looks broken (found ${sectionNames.length})`,
	);

	const knobRe =
		/knob(?:Boolean|String|Number)\(\s*"(TORUS_[A-Z_]+)"\s*,\s*"([a-zA-Z]+)"\s*,\s*"([a-zA-Z]+)"/g;
	const knobs = [...sources.matchAll(knobRe)].map((m) => `${m[1]}/${m[2]}.${m[3]}`);
	assert.ok(knobs.length >= 10, `knob call-site extraction looks broken (found ${knobs.length})`);

	const found = [...new Set(knobs)].sort();
	const expected = [
		"TORUS_APPROVAL/approval.enabled",
		"TORUS_BANNER/ui.banner",
		"TORUS_BG/monitor.bg",
		"TORUS_CHILD_SESSIONS/roster.childSessions",
		"TORUS_COMMENT_CHECKER/commentChecker.enabled",
		"TORUS_DELEGATE_BACKGROUND/roster.delegateBackground",
		"TORUS_DREAMING/reflection.dreaming",
		"TORUS_FMT_CMD/hashline.fmtCmd",
		"TORUS_GUARDS/guards.enabled",
		"TORUS_HASHLINE/hashline.enabled",
		"TORUS_INTERACTIVE/interactive.enabled",
		"TORUS_MAX_TOOL_OUTPUT/guards.maxToolOutput",
		"TORUS_MESH/mesh.enabled",
		"TORUS_MONITOR/monitor.enabled",
		"TORUS_NOTIFY/notify.enabled",
		"TORUS_PATHMASK/pathmask.enabled",
		"TORUS_REFLECT_TURNS/reflection.reflectTurns",
		"TORUS_SCRATCH_RETENTION_DAYS/fsutil.scratchRetentionDays",
		"TORUS_REFLECTION/reflection.enabled",
		"TORUS_STATUSLINE_COST/ui.statuslineCost",
		"TORUS_TASK_STALE_MIN/team.taskStaleMin",
		"TORUS_TEAM_NOTIFY/team.teamNotify",
		"TORUS_TRACKER/tracker.kind",
		"TORUS_TITLE_MODEL/sessionTitle.titleModel",
		"TORUS_TOOLCHAIN/toolchain.enabled",
		"TORUS_TRUST_DIALOG_TIMEOUT_MS/ui.trustDialogTimeoutMs",
		"TORUS_WAKE/wake.spool",
		"TORUS_WAKE_COALESCE_MS/wake.coalesceMs",
	].sort();
	assert.deepEqual(
		found,
		expected,
		`knob call sites drifted from the static contract\nfound:    ${found.join(", ")}\nexpected: ${expected.join(", ")}`,
	);

	for (const name of new Set(sectionNames)) {
		assert.ok(
			configDoc.includes(`| \`${name}\` |`),
			`docs/reference/configuration.md missing config section row: ${name}`,
		);
	}
	for (const knob of found) {
		const [envName, configKey] = knob.split("/");
		assert.ok(
			configDoc.includes(envName),
			`docs/reference/configuration.md missing knob env var: ${envName}`,
		);
		assert.ok(
			configDoc.includes(configKey),
			`docs/reference/configuration.md missing knob config key: ${configKey}`,
		);
	}
	assert.ok(
		configDoc.includes("approval"),
		"docs/reference/configuration.md missing the approval knob",
	);
	assert.ok(
		/not project-readable/i.test(configDoc),
		"docs/reference/configuration.md missing the not-project-readable contract",
	);
});

test("model chain override section is documented", () => {
	const start = doc.indexOf("### `providers`");
	assert.ok(start !== -1, "docs/reference/extensions.md missing the providers section");
	const end = doc.indexOf("\n### ", start);
	const section = doc.slice(start, end === -1 ? undefined : end);
	for (const token of [
		"`chains` section",
		"TORUS_HOME",
		"non-empty array",
		"falls back",
		"frontmatter",
	]) {
		assert.ok(section.includes(token), `providers section missing token: ${token}`);
	}
});

test("chains-section alternate-provider registration is documented", () => {
	const start = doc.indexOf("### `providers`");
	assert.ok(start !== -1, "docs/reference/extensions.md missing the providers section");
	const end = doc.indexOf("\n### ", start);
	const section = doc.slice(start, end === -1 ? undefined : end);
	for (const token of [
		"providers",
		"openai-completions",
		"ollama",
		"OPENROUTER_API_KEY",
		"SKIPPED",
		"pi.registerProvider",
		"KnownProvider",
		"11434",
	]) {
		assert.ok(section.includes(token), `providers section missing token: ${token}`);
	}
});

test("efficiency doc notes ambient routing follows the fast tier", () => {
	const efficiency = readFileSync(path.join(root, "docs/bench/efficiency.md"), "utf8");
	for (const token of ["ambient", "fast tier", "`chains` section", "local model"]) {
		assert.ok(efficiency.includes(token), `docs/bench/efficiency.md missing token: ${token}`);
	}
});

test("ACP consume section documents the external-agent transport", () => {
	const start = doc.indexOf("### ACP transport (`extensions/acp`)");
	assert.ok(start !== -1, "docs/reference/extensions.md missing the acp section");
	const end = doc.indexOf("\n### ", start);
	const section = doc.slice(start, end === -1 ? undefined : end);
	for (const token of [
		"acp.json",
		"session/prompt",
		"end_turn",
		"fail-closed",
		"session/request_permission",
		"cancelled",
		"initialize",
		"ea16b093",
		"session/load",
		"TORUS_HOME",
	]) {
		assert.ok(section.includes(token), `acp section missing token: ${token}`);
	}
});

test("torus serve section documents routes, auth, config, and the kill switch", () => {
	const start = doc.indexOf("## `torus serve`");
	assert.ok(start !== -1, "docs/reference/extensions.md missing the torus serve section");
	const end = doc.indexOf("\n## ", start + 1);
	const section = doc.slice(start, end === -1 ? undefined : end);
	for (const token of [
		"/health",
		"/run",
		"/runs",
		"TORUS_SERVE",
		"auth.json",
		"tokenPath",
		"Bearer",
		"0600",
		"timingSafeEqual",
		"triggers",
		"everyMinutes",
		"triggers-state.json",
		"X-Hub-Signature-256",
		"github",
	]) {
		assert.ok(section.includes(token), `serve section missing token: ${token}`);
	}
});

test("docs/guides/pi-packages.md exists and documents the pi-package distribution channel", () => {
	const piPackagesDocPath = path.join(root, "docs", "guides", "pi-packages.md");
	assert.ok(existsSync(piPackagesDocPath), "docs/guides/pi-packages.md does not exist");
	const piPackagesDoc = readFileSync(piPackagesDocPath, "utf8");
	for (const token of ["pi install git:", "+path", "pi-package"]) {
		assert.ok(piPackagesDoc.includes(token), `docs/guides/pi-packages.md missing token: ${token}`);
	}
});

test("every packaged skill has its skills-guide heading", () => {
	const guidePath = path.join(root, "docs", "guides", "skills-guide.md");
	assert.ok(existsSync(guidePath), "docs/guides/skills-guide.md does not exist");
	const guide = readFileSync(guidePath, "utf8");
	const headings = new Set([...guide.matchAll(/^## ([a-z0-9-]+)$/gm)].map((m) => m[1]));
	const skillDirs = readdirSync(path.join(root, "skills"), { withFileTypes: true })
		.filter((e) => e.isDirectory() && existsSync(path.join(root, "skills", e.name, "SKILL.md")))
		.map((e) => e.name);
	assert.ok(skillDirs.length > 0, "skill-directory extraction looks broken (found 0)");
	for (const name of skillDirs) {
		assert.ok(headings.has(name), `docs/guides/skills-guide.md missing heading for skill: ${name}`);
	}
});

test("ACP agent serve half is documented", () => {
	const serveDoc = readFileSync(path.join(root, "docs", "reference", "serve.md"), "utf8");
	const serveStart = serveDoc.indexOf("## ACP agent (`torus acp-agent`)");
	assert.ok(serveStart !== -1, "docs/reference/serve.md missing the ACP agent section");
	const serveSection = serveDoc.slice(serveStart);
	for (const token of [
		"acp-agent",
		"session/cancel",
		"-32601",
		"loadSession",
		"-32002",
		"stopReason",
		"end_turn",
		"cancelled",
	]) {
		assert.ok(serveSection.includes(token), `serve.md ACP section missing token: ${token}`);
	}

	const doc = readFileSync(path.join(root, "docs", "reference", "extensions.md"), "utf8");
	const start = doc.indexOf("### ACP transport (`extensions/acp`)");
	assert.ok(start !== -1, "docs/reference/extensions.md missing the acp section");
	const end = doc.indexOf("\n### ", start);
	const section = doc.slice(start, end === -1 ? undefined : end);
	for (const token of [
		"acp-agent",
		"runAcpAgentRole",
		"session/update",
		"agent_message_chunk",
		"method-not-found",
		"fresh headless engine child",
	]) {
		assert.ok(section.includes(token), `acp section missing serve token: ${token}`);
	}
});
