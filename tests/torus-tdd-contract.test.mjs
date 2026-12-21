import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// torus-tdd's loop is pinned the way tests/plan-review-contract.test.mjs pins
// the review surfaces: the skill is the guide a builder follows at a
// seam, so an edit that rewords a rule fails loudly instead of silently
// changing how every dispatched task is tested.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(path.join(root, "skills", "torus-tdd", "SKILL.md"), "utf8");

test("the seam rules cannot drift", () => {
	assert.ok(
		skill.includes("Write no test at a seam the dispatch does not name"),
		"torus-tdd lost the pre-agreed seam rule",
	);
	assert.ok(
		skill.includes("A builder introduces no seam of its own"),
		"torus-tdd lost the rule for a dispatch without a Seams line",
	);
	assert.ok(
		skill.includes("A behavior no named seam can observe is a missing seam"),
		"torus-tdd lost the missing-seam rule",
	);
	assert.ok(
		skill.includes("is a design question for the plan, not for the loop"),
		"torus-tdd lost the routing of a seam whose shape is in question",
	);
	assert.ok(
		skill.includes("write the seams down and confirm them with the user before the first test"),
		"torus-tdd lost the confirm-with-the-user rule outside a dispatch",
	);
});

test("what a good test is cannot drift", () => {
	assert.ok(
		skill.includes("verifies behavior through the public interface and reads like a specification"),
		"torus-tdd lost the public-interface rule",
	);
	assert.ok(
		skill.includes("Its expected value comes from an independent source of truth"),
		"torus-tdd lost the independent expected value rule",
	);
	assert.ok(
		skill.includes("assert.equal(calculateTotal([{ price: 10 }, { price: 5 }]), 15);"),
		"torus-tdd lost the known-good literal of its example",
	);
});

test("the mock rule cannot drift", () => {
	assert.ok(skill.includes("Mock at system boundaries only"), "torus-tdd lost the boundary rule");
	assert.ok(
		skill.includes("pass the dependency in instead of creating it inside the function"),
		"torus-tdd lost the dependency-injection rule",
	);
});

test("the four anti-patterns and their tells cannot drift", () => {
	for (const name of [
		"Implementation-coupled",
		"Tautological",
		"Horizontal slicing",
		"Mock drift",
	]) {
		assert.ok(skill.includes(`**${name}**`), `torus-tdd lost the ${name} anti-pattern`);
	}
	assert.ok(
		skill.includes("the test breaks when you refactor and behavior has not changed"),
		"torus-tdd lost the tell of an implementation-coupled test",
	);
	assert.ok(
		skill.includes("passes by construction and cannot disagree with the code"),
		"torus-tdd lost the tell of a tautological test",
	);
	assert.ok(
		skill.includes("all the tests first, then all the implementation"),
		"torus-tdd lost the tell of horizontal slicing",
	);
	assert.ok(
		skill.includes("one test, then its implementation, then repeat"),
		"torus-tdd lost the vertical slice",
	);
	assert.ok(
		skill.includes("the test cannot fail on a change in the dependency's real response"),
		"torus-tdd lost the tell of mock drift",
	);
});

test("the rules of the loop cannot drift", () => {
	assert.ok(
		skill.includes("Write the failing test first, run it, and read its failure"),
		"torus-tdd lost red before green",
	);
	assert.ok(
		skill.includes("One seam, one test, one minimal change per cycle"),
		"torus-tdd lost one slice at a time",
	);
	assert.ok(
		skill.includes("Refactoring is not part of the loop"),
		"torus-tdd lost the review ownership of refactoring",
	);
});

test("the credit cannot drift", () => {
	assert.ok(
		skill.includes("[mattpocock/skills](https://github.com/mattpocock/skills)"),
		"torus-tdd lost its credit link",
	);
	assert.ok(skill.includes("used under its MIT license"), "torus-tdd lost its credit license");
});

test("the loop keeps the failing run and the builder learns the worktree facts once", () => {
	assert.ok(skill.includes("Keep the failing run"), "torus-tdd lost the keep-the-failing-run rule");
});
