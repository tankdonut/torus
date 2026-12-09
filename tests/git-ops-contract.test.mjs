import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// git-ops's pull request body shape is pinned the way
// tests/plan-review-contract.test.mjs pins the review surfaces: an edit that
// rewords a rule fails loudly instead of silently changing what every pull
// request carries.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(path.join(root, "skills", "git-ops", "SKILL.md"), "utf8");

test("pull request body shape sentences cannot drift", () => {
	assert.ok(
		skill.includes("the smallest view that makes the change clear"),
		"git-ops lost the smallest-view rule",
	);
	assert.ok(skill.includes("show a before and an after"), "git-ops lost the evidence rule");
	assert.ok(
		skill.includes("Door: <one-way or two-way>"),
		"git-ops lost the door line of the template",
	);
	assert.ok(
		skill.includes("a one-way door cannot be walked back; a two-way door can."),
		"git-ops lost the door definitions",
	);
	assert.ok(
		skill.includes("opens, edits, or merges nothing unless the user asked for that operation"),
		"git-ops lost the PR mode's safety line",
	);
});
