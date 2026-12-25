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
		skill.includes("Door: <one-way or two-way; destructive or hard to reverse is one-way>"),
		"git-ops lost the door line of the template",
	);
	assert.ok(
		skill.includes("A one-way door cannot be walked back; a two-way door can."),
		"git-ops lost the door definitions",
	);
	assert.ok(
		skill.includes("a claim that the tests pass is not one"),
		"git-ops lost the evidence-tier rule",
	);
	assert.ok(
		skill.includes("be most suspicious when it says two-way"),
		"git-ops lost the door-call skepticism rule",
	);
	assert.ok(
		skill.includes("start the body at this heading, with no preamble"),
		"git-ops lost the no-preamble rule",
	);
	assert.ok(
		skill.includes("opens, edits, or merges nothing unless the user asked for that operation"),
		"git-ops lost the PR mode's safety line",
	);
});

test("the PR entry of the Mode Gate, the blast radius, and the three sections cannot drift", () => {
	assert.ok(
		skill.includes("- `PR`: write or check a pull request body."),
		"git-ops lost the PR entry of the Mode Gate",
	);
	assert.ok(
		skill.includes("- Blast radius: <one phrase: what else this change can affect>"),
		"git-ops lost the blast radius line of the template",
	);
	assert.ok(
		skill.includes("Otherwise the body has three sections, in this order:"),
		"git-ops lost the three-section rule",
	);
	assert.ok(
		skill.includes("When the repository carries a pull request template"),
		"git-ops lost the pull request template rule",
	);
	assert.ok(
		skill.includes("## Summary\n\n<the smallest view that makes the change clear"),
		"git-ops lost the Summary section of the template",
	);
	assert.ok(
		skill.includes("## Evidence\n\n- Before:"),
		"git-ops lost the Evidence section of the template",
	);
	assert.ok(
		skill.includes("## Merge danger\n\n- Door:"),
		"git-ops lost the Merge danger section of the template",
	);
});
