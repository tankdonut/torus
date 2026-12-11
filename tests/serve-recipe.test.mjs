import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The unattended surfaces that implement work without a plan carry their
// contracts in task text: the serve pick-flow recipe's trigger and the pull
// request review workflow's prompt. Their load-bearing sentences are pinned
// so an edit that drops a rule fails loudly.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serve = readFileSync(path.join(root, "docs", "serve.md"), "utf8");
const workflow = readFileSync(path.join(root, ".github", "workflows", "pr-review.yml"), "utf8");

test("the pick-flow recipe implements a ticket test-first and keeps the failing run", () => {
	assert.ok(
		serve.includes("Write the failing test at the ticket's seam before the code that passes it"),
		"the pick-flow recipe lost its test-first step",
	);
	assert.ok(
		serve.includes("keep that failing run beside the evidence file"),
		"the pick-flow recipe lost the keep-the-failing-run rule",
	);
});

test("the pull request review asks for the body's claims as a numbered list", () => {
	assert.ok(
		workflow.includes("State the body's claims as a numbered list before reviewing"),
		"the review workflow lost the claims list",
	);
});
