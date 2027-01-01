---
name: torus-tdd
description: "Test-first loop for one task at pre-agreed Seams: the failing test at the seam, then the smallest change that passes it, one vertical slice at a time, with mocks at system boundaries only. Use when implementing a task test-first, when a dispatch carries a Seams line, or when the user says red-green, test-first, or TDD."
---

# torus-tdd

The loop is red, then green: one failing test at a seam, then the smallest change that passes it. This skill is the guide that keeps the loop's tests worth keeping: where a test goes, what a good test is, how to mock, the anti-patterns, and the rules of every cycle. It is the implementation loop; the bug-fix loop is [systematic-debugging](../systematic-debugging/SKILL.md)'s. Read it before the first test of a task, and again when a test is hard to write. A test that is hard to write is evidence that the seam sits in the wrong place.

## Seams: where tests go

A seam is the public boundary a test observes behavior through: the interface where you see what the code does without reaching inside. Tests live at seams, never against internals. A task's `Seams:` line names the seams its tests are written against. What you do depends on what the dispatch carries:

- **A dispatch that carries a `Seams:` line is the pre-agreement.** torus-spec asked for each seam as an owner-decision when its interface was new, or open in shape, and read the rest from the repository's evidence. Write no test at a seam the dispatch does not name.
- **A dispatch that carries no `Seams:` line** puts the seams where the task's covering tests already are: the tests the dispatch names as covering the touched behavior. A builder introduces no seam of its own.
- **A behavior no named seam can observe is a missing seam.** Record it with `work_note` (event `note`) and name it in your final message. Do not invent an interface.
- **A seam whose shape is in question** (how deep the module is, where the boundary belongs, what the interface exposes) is a design question for the spec, not for the loop. Record it the same way and continue with the next named seam.
- **A component embedding a canvas or grid library (AG Grid, Chart.js, lightweight-charts) has no renderable seam under happy-dom.** Its tests verify the pure mapping functions that feed the library, not the rendered output.
- **A close/drain/grace race on an injected dependency needs at least one test that drives the real subject**: a mock whose `close()` hardcodes the expected outcome cannot discriminate a barrier-on-entries mutant from the real barrier; the mutation dies only against the real code.
- **No dispatch at all** (a task outside a spec, a session working with the user): write the seams down and confirm them with the user before the first test.

## What a good test is

A good test verifies behavior through the public interface and reads like a specification: `user can check out with a valid cart` tells you exactly what capability exists. It survives a refactor, because it does not care about internal structure. Its expected value comes from an independent source of truth: a known-good literal, a worked example, or the task's `Acceptance:` line. Code can change entirely; the tests should not.

One line shows the difference:

```ts
// Tautological: the expected value is recomputed the way the code computes it.
const expected = items.reduce((sum, item) => sum + item.price, 0);
assert.equal(calculateTotal(items), expected);

// Independent: the expected value is a known-good literal.
assert.equal(calculateTotal([{ price: 10 }, { price: 5 }]), 15);
```

A guard is a test on the repository itself: a machine check that a convention holds. Red before green applies to it like any other test. Prove every new machine guard or mutation check by performing the violation once: delete or alter the guarded thing, run the guard, and observe it fire. And assert on structure, not bare substrings: an `includes()`-style assertion over common words passes the mutations the guard was meant to catch.

## Mocks

Mock at system boundaries only: an external API, the network, time and randomness, a database or filesystem the task does not own. Do not mock your own modules, an internal collaborator, or anything the task controls: a mock there couples the test to the implementation.

Design a boundary so a test can stand in for it: pass the dependency in instead of creating it inside the function, and expose one specific function per external operation instead of one generic fetcher with conditional logic inside.

## Anti-patterns

Four shapes make a test worth less than the code it took to write:

- **Implementation-coupled**: the test mocks an internal collaborator, tests a private method, or verifies through a side channel (querying the database instead of using the interface). The tell: the test breaks when you refactor and behavior has not changed.
- **Tautological**: the assertion recomputes the expected value the way the code does, so the test passes by construction and cannot disagree with the code. Expected values come from an independent source of truth.
- **Horizontal slicing**: all the tests first, then all the implementation. Bulk tests verify imagined behavior: the shape of things rather than what a caller sees. They go insensitive to real changes, and they lock the test structure in before anyone understands the implementation. Work in vertical slices instead: one test, then its implementation, then repeat, each test answering what the last cycle taught.
- **Mock drift**: a boundary mock returns, raises, or writes something the real dependency never would, so the test passes against behavior that does not exist. The tell: the test cannot fail on a change in the dependency's real response. Expected behavior comes from an independent source of truth too: a recorded response, the dependency's documentation or types, or a contract test.

## Rules of the loop

- **Red before green.** Write the failing test first, run it, and read its failure: a test that has not failed proves nothing about the code. Then write only enough code to pass it, with no anticipated tests and no speculative features.
- **One slice at a time.** One seam, one test, one minimal change per cycle.
- **Keep the failing run.** Its output is the evidence that the test can fail. Keep it where the task's evidence goes, so the record shows the test failed first.
- **Refactoring is not part of the loop.** It belongs to review ([lens-review](../lens-review/SKILL.md)), not to the red, then green cycle.

## Credit

Adapted from the `tdd` skill of [mattpocock/skills](https://github.com/mattpocock/skills), used under its MIT license: the seams, the four anti-patterns, the rules of the loop, and mocking at system boundaries.
