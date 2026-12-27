import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The capture script flips the operator's theme key in the real agent
// settings and pins the capture chains in the real torus config, restoring
// both in teardown. The restore contract broke once on the paths the
// try/catch/finally cannot reach: SIGINT, SIGTERM, and SIGHUP bypassed
// teardown and stranded the last flip (the flips end on light) on the
// operator's disk. These gates pin the contract statically and drive the
// real teardown through a self-signaled stub so a restore that stops
// running fails loudly again.

const scriptPath = fileURLToPath(new URL("../site/scripts/capture-tui.mjs", import.meta.url));
const source = readFileSync(scriptPath, "utf8");
const ORCHESTRATION = "if (PACKAGED_SKILLS.length === 0)";
const REGISTRATION = 'for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {';

test("capture-tui.mjs registers signal teardown before any scene runs", () => {
	const registration = source.indexOf(REGISTRATION);
	const orchestration = source.indexOf(ORCHESTRATION);
	assert.ok(registration !== -1, "signal registration block missing");
	assert.ok(orchestration !== -1, "orchestration block missing");
	assert.ok(
		registration < orchestration,
		"signal registration must precede the orchestration block",
	);
	const saved = source.indexOf("const settingsOriginal = existsSync(agentSettingsPath)");
	const flip = source.indexOf("const setEngineTheme = (theme) => {");
	assert.ok(saved !== -1, "operator settings capture missing");
	assert.ok(flip !== -1, "theme flip helper missing");
	assert.ok(
		saved < flip,
		"operator settings must be saved before the first flip helper is defined",
	);
	const teardownBody = source.slice(source.indexOf("function teardown"), registration);
	assert.ok(
		teardownBody.includes("restoreAgentSettings()"),
		"teardown must restore agent settings",
	);
	assert.ok(
		teardownBody.includes("restoreCaptureChains()"),
		"teardown must restore capture chains",
	);
});

test("capture-tui.mjs restores operator state when signaled mid-run", () => {
	const scratch = mkdtempSync(path.join(tmpdir(), "torus-capture-restore-"));
	const agentDir = path.join(scratch, "agent");
	const torusHome = path.join(scratch, "torus");
	const settingsSentinel =
		'{\n\t"lastChangelogVersion": "0.0.0-test",\n\t"theme": "light/dark"\n}\n';
	const configSentinel = '{\n\t"automode": { "environment": ["fixture"] }\n}\n';
	const stubPath = path.resolve(scriptPath, "../capture-restore-stub.tmp.mjs");
	try {
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(torusHome, { recursive: true });
		const settingsPath = path.join(agentDir, "settings.json");
		const configPath = path.join(torusHome, "config.json");
		writeFileSync(settingsPath, settingsSentinel);
		writeFileSync(configPath, configSentinel);
		// The stub is the real script cut at the orchestration block, so every
		// definition (and the capture of the fixture bytes at import) is live
		// while no scene, probe, or engine runs. The tail corrupts both files
		// the way a theme flip and a chains pin would, then signals the
		// process: the restores must write the sentinel bytes back.
		const stub =
			source.slice(0, source.indexOf(ORCHESTRATION)) +
			'\nwriteFileSync(agentSettingsPath, JSON.stringify({ theme: "light" }));\n' +
			'writeFileSync(captureConfigPath, JSON.stringify({ chains: { primary: ["fake/one"], fast: ["fake/one"] } }));\n' +
			"setTimeout(() => {}, 2500);\n" +
			'process.kill(process.pid, "SIGINT");\n';
		writeFileSync(stubPath, stub);
		const run = spawnSync(process.execPath, [stubPath], {
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, TORUS_HOME: torusHome },
		});
		assert.equal(run.status, 1, `stub exited ${run.status}; stderr: ${run.stderr}`);
		assert.ok(
			(run.stderr ?? "").includes("capture run FAILED"),
			"signaled teardown did not report the failed run",
		);
		assert.equal(
			readFileSync(settingsPath, "utf8"),
			settingsSentinel,
			"agent settings were not restored after the signal",
		);
		assert.equal(
			readFileSync(configPath, "utf8"),
			configSentinel,
			"torus config was not restored after the signal",
		);
	} finally {
		rmSync(stubPath, { force: true });
		rmSync(scratch, { recursive: true, force: true });
	}
});
