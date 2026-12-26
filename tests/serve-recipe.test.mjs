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
const serve = readFileSync(path.join(root, "docs", "reference", "serve.md"), "utf8");
const workflow = readFileSync(path.join(root, ".github", "workflows", "pr-review.yml"), "utf8");

test("the pick-flow recipe implements a task issue test-first and keeps the failing run", () => {
	assert.ok(
		serve.includes(
			"Write the failing test at the task issue's seam before the code that passes it",
		),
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

test("the issue_comment re-triage recipe keeps its load-bearing template sentence", () => {
	assert.ok(
		serve.includes(
			"The reporter replied on this needs-info issue — move it back to needs-triage with the tracker state verb, then summarize the reply.",
		),
		"the re-triage recipe lost the reporter-replied instruction",
	);
});

test("the issue_comment re-triage recipe pins the trust model", () => {
	assert.ok(
		serve.includes("The needs-info labeler's identity anchors trust"),
		"the re-triage recipe lost the labeler-identity anchor",
	);
	assert.ok(
		serve.includes("the issue's reporter is the only trigger"),
		"the re-triage recipe lost the reporter-only trigger",
	);
	assert.ok(
		serve.includes("strangers and stale entries are refused"),
		"the re-triage recipe lost the refusal line",
	);
	assert.ok(
		serve.includes("TORUS_AUTOMODE_PROFILE=ci"),
		"the re-triage recipe lost the CI trust profile line",
	);
	assert.ok(
		serve.includes("discovery-only, never auto-merged"),
		"the re-triage recipe lost the external pull request boundary",
	);
});
