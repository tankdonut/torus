import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// A skill's CLI decides whether it is the main module by comparing its own
// URL with the path it was run by. Through a symlinked skill directory (how
// docs/reference/serve.md tells a serve run to expose a skill to pi) that comparison
// fails and the script exits silently, printing nothing. The comparison must
// resolve the run-by path first.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(path.join(tmpdir(), "symlinked-skill-cli-"));
symlinkSync(path.join(root, "skills"), path.join(dir, "skills"));

after(() => {
	rmSync(dir, { recursive: true, force: true });
});

const THROUGH_LINK = [
	["torus-retro/bin/retro.mjs", /usage/],
	["torus-spec/bin/spec-lint.mjs", /usage/],
	["torus-initiative/bin/initiative-lint.mjs", /usage/],
];

for (const [script, usage] of THROUGH_LINK) {
	test(`${script} run through a symlinked skill directory still runs and prints its usage`, () => {
		const run = spawnSync(process.execPath, [path.join(dir, "skills", script)], {
			encoding: "utf8",
		});
		assert.equal(run.status, 2, `stdout: ${run.stdout}\nstderr: ${run.stderr}`);
		assert.match(run.stderr, usage);
	});
}
