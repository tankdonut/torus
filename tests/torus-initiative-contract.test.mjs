import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// torus-initiative's grammar and routing prose is pinned the way
// tests/plan-review-contract.test.mjs pins the review surfaces: an edit that
// rewords a rule fails loudly instead of silently changing what a session does.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(path.join(root, "skills", "torus-initiative", "SKILL.md"), "utf8");

test("decision item and Not yet specified sentences cannot drift", () => {
	assert.ok(
		skill.includes("A `Kind: decision` detail line marks a decision item"),
		"torus-initiative lost the decision-item marker",
	);
	assert.ok(
		skill.includes(
			"resolves by the procedure its `Type:` names into a decision-log row, never by a spec run",
		),
		"torus-initiative lost what resolves a decision item",
	);
	assert.ok(
		skill.includes(
			"carries no `Spec:`, and when done carries `Decision:` naming the row it resolved into",
		),
		"torus-initiative lost the decision item's detail rules",
	);
	assert.ok(
		skill.includes("`Kind:` accepts no other value"),
		"torus-initiative lost the closed Kind value set",
	);
	assert.ok(
		skill.includes("an item row inside it is a lint failure"),
		"torus-initiative lost the Not yet specified rule",
	);
	assert.ok(
		skill.includes("hand it to `resolve` instead of torus-spec"),
		"torus-initiative lost the next verb's routing of a decision item",
	);
	assert.ok(
		skill.includes("set the item `— done` with `Decision: D<n>`"),
		"torus-initiative lost the resolve verb's bookkeeping",
	);
	assert.ok(
		skill.includes("The one-task issue rule under `project` governs a `resolve` session too."),
		"torus-initiative lost the resolve verb's pointer to the one-task issue rule",
	);
	assert.ok(
		skill.includes("its answer is a decision-log row, never an edit to the title"),
		"torus-initiative lost the title-is-the-question rule",
	);
});

test("the create routes, both ends of resolve, and the Not yet specified bullet cannot drift", () => {
	assert.ok(
		skill.includes(
			"an item that is a question to settle before any item can be planned is a decision item (`Kind: decision` with its `Type:`)",
		),
		"torus-initiative lost the create verb's route for a decision item",
	);
	assert.ok(
		skill.includes(
			"put what you can tell is coming but cannot yet phrase as an item under `Not yet specified`",
		),
		"torus-initiative lost the create verb's route for work the initiative cannot yet size",
	);
	assert.ok(
		skill.includes("append `- D<n> (<yyyy-mm-dd>): <text>` to `## Decision log`"),
		"torus-initiative lost the resolve verb's decision-log row",
	);
	assert.ok(
		skill.includes("whose rerun closes the task issue with its dated Done line"),
		"torus-initiative lost the resolve verb's closed task issue",
	);
	assert.ok(
		skill.includes("- `## Not yet specified`: optional, at most one."),
		"torus-initiative lost the Not yet specified bullet of the Format section",
	);
});
