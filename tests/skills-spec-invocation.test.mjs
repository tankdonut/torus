import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The skills-spec test scans the packaged skills/ directory, and no packaged
// skill carries disable-model-invocation, so its boolean check never runs in
// the ordinary suite. Each leg here copies that validator next to a probe skill
// and runs it there, the way a discovered skill would be checked.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(path.join(tmpdir(), "skills-spec-invocation-"));

after(() => {
	rmSync(dir, { recursive: true, force: true });
});

function probe(frontmatter) {
	const leg = mkdtempSync(path.join(dir, "leg-"));
	cpSync(path.join(root, "skills"), path.join(leg, "skills"), { recursive: true });
	mkdirSync(path.join(leg, "tests"), { recursive: true });
	cpSync(
		path.join(root, "tests", "skills-spec.test.mjs"),
		path.join(leg, "tests", "skills-spec.test.mjs"),
	);
	mkdirSync(path.join(leg, "skills", "zz-probe"));
	writeFileSync(
		path.join(leg, "skills", "zz-probe", "SKILL.md"),
		`---\nname: zz-probe\ndescription: "A discovered skill under test."\n${frontmatter}\n---\n\n# zz-probe\n\nBody.\n`,
		"utf8",
	);
	// A child node --test that inherits the runner's NODE_TEST_CONTEXT believes it is
	// already a test child, runs nothing, and exits 0.
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	return spawnSync(process.execPath, ["--test", path.join(leg, "tests", "skills-spec.test.mjs")], {
		cwd: leg,
		encoding: "utf8",
		env,
	});
}

test("disable-model-invocation admits true and false", () => {
	for (const value of ["true", "false"]) {
		const run = probe(`disable-model-invocation: ${value}`);
		assert.equal(run.status, 0, run.stdout + run.stderr);
	}
});

test("disable-model-invocation rejects every other value by name, a quoted true included", () => {
	const quoted = probe('disable-model-invocation: "true"');
	assert.equal(quoted.status, 1, quoted.stdout);
	assert.match(quoted.stdout, /disable-model-invocation must be true or false, got ""true""/);
	const maybe = probe("disable-model-invocation: maybe");
	assert.equal(maybe.status, 1, maybe.stdout);
	assert.match(maybe.stdout, /disable-model-invocation must be true or false, got "maybe"/);
	const unknown = probe("zz-unknown: true");
	assert.equal(unknown.status, 1, unknown.stdout);
	assert.match(unknown.stdout, /unknown frontmatter field "zz-unknown"/);
});
