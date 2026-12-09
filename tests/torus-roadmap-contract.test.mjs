import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// torus-roadmap's grammar and routing prose is pinned the way
// tests/plan-review-contract.test.mjs pins the review surfaces: an edit that
// rewords a rule fails loudly instead of silently changing what a session does.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(path.join(root, "skills", "torus-roadmap", "SKILL.md"), "utf8");

test("decision item and Not yet specified sentences cannot drift", () => {
	assert.ok(
		skill.includes("A `Kind: decision` detail line marks a decision item"),
		"torus-roadmap lost the decision-item marker",
	);
	assert.ok(
		skill.includes(
			"resolves by the procedure its `Type:` names into a decision-log row, never by a plan run",
		),
		"torus-roadmap lost what resolves a decision item",
	);
	assert.ok(
		skill.includes(
			"carries no `Plan:`, and when done carries `Decision:` naming the row it resolved into",
		),
		"torus-roadmap lost the decision item's detail rules",
	);
	assert.ok(
		skill.includes("`Kind:` accepts no other value"),
		"torus-roadmap lost the closed Kind value set",
	);
	assert.ok(
		skill.includes("an item row inside it is a lint failure"),
		"torus-roadmap lost the Not yet specified rule",
	);
	assert.ok(
		skill.includes("hand it to `resolve` instead of torus-plan"),
		"torus-roadmap lost the next verb's routing of a decision item",
	);
	assert.ok(
		skill.includes("set the item `— done` with `Decision: D<n>`"),
		"torus-roadmap lost the resolve verb's bookkeeping",
	);
	assert.ok(
		skill.includes("The one-ticket rule under `project` governs a `resolve` session too."),
		"torus-roadmap lost the resolve verb's pointer to the one-ticket rule",
	);
	assert.ok(
		skill.includes("its answer is a decision-log row, never an edit to the title"),
		"torus-roadmap lost the title-is-the-question rule",
	);
});

test("the create routes, both ends of resolve, and the Not yet specified bullet cannot drift", () => {
	assert.ok(
		skill.includes(
			"an item that is a question to settle before any item can be planned is a decision item (`Kind: decision` with its `Type:`)",
		),
		"torus-roadmap lost the create verb's route for a decision item",
	);
	assert.ok(
		skill.includes(
			"put what you can tell is coming but cannot yet phrase as an item under `Not yet specified`",
		),
		"torus-roadmap lost the create verb's route for work the roadmap cannot yet size",
	);
	assert.ok(
		skill.includes("append `- D<n> (<yyyy-mm-dd>): <text>` to `## Decision log`"),
		"torus-roadmap lost the resolve verb's decision-log row",
	);
	assert.ok(
		skill.includes("whose rerun closes the ticket with its dated Done line"),
		"torus-roadmap lost the resolve verb's closed ticket",
	);
	assert.ok(
		skill.includes("- `## Not yet specified`: optional, at most one."),
		"torus-roadmap lost the Not yet specified bullet of the Format section",
	);
});
