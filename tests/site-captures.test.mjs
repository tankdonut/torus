import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseAnsiScreen } from "../site/src/lib/ansi.mjs";

// The committed captures are the landing's figures: they must show a torus
// install, not the operator's machine.
const repoRoot = path.resolve(import.meta.dirname, "..");
const tuiRoot = path.join(repoRoot, "site", "src", "tui");
const manifest = JSON.parse(readFileSync(path.join(tuiRoot, "captures.json"), "utf8"));
const plain = (file) =>
	parseAnsiScreen(readFileSync(file, "utf8")).map((runs) => runs.map((run) => run.text).join(""));

const captures = manifest.themes.flatMap((theme) =>
	manifest.scenes.map((scene) => {
		const file = path.join(tuiRoot, theme, `${scene}.ans`);
		return { name: `${theme}/${scene}`, file, lines: existsSync(file) ? plain(file) : null };
	}),
);

test("every scene in captures.json is committed for each theme", () => {
	for (const { name, file, lines } of captures) assert.ok(lines, `${name}: ${file} is missing`);
});

test("no scene carries the operator's paths or tmux setup", () => {
	const home = homedir();
	for (const { name, lines } of captures) {
		const text = (lines ?? []).join("\n");
		assert.ok(!text.includes(home), `${name} leaks the home path`);
		assert.ok(!text.includes(repoRoot), `${name} leaks the repo path`);
		assert.ok(
			!text.includes("tmux extended-keys"),
			`${name} carries the tmux extended-keys warning`,
		);
	}
});

/** The skill names the boot header's [Skills] block lists, unwrapped. */
const skillBlock = (lines) => {
	const start = lines.indexOf("[Skills]");
	assert.notEqual(start, -1, "the boot capture shows a [Skills] block");
	const block = [];
	for (const line of lines.slice(start + 1)) {
		if (line.trim() === "") break;
		block.push(line.trim());
	}
	return block.join(" ").split(", ");
};

test("the boot capture lists exactly the packaged skills, in both themes", () => {
	const packagedDir = path.join(repoRoot, "skills");
	const packaged = readdirSync(packagedDir, { withFileTypes: true })
		.filter(
			(entry) => entry.isDirectory() && existsSync(path.join(packagedDir, entry.name, "SKILL.md")),
		)
		.map((entry) => entry.name)
		.sort();
	for (const theme of manifest.themes) {
		const listed = skillBlock(plain(path.join(tuiRoot, theme, "boot.ans")));
		assert.deepEqual(
			listed.every((name) => /^[\w-]+$/.test(name)),
			true,
			`${theme}: unwrapped cleanly: ${listed}`,
		);
		assert.deepEqual([...listed].sort(), packaged, `${theme}/boot`);
	}
});
