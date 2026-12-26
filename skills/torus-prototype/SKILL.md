---
name: torus-prototype
description: "Answer a design question with throwaway working code, record the answer, and discard the code: build in a scratch worktree or $TORUS_SCRATCH_DIR, judge the behavior, write the decision row, then delete the branch. Use when you claim a Type: prototype decision item from the initiative, or a design fork needs working behavior for the user to choose between two implementations."
---

# torus-prototype

You answer one design question with working code and throw the code away. The deliverable is the answer, recorded where decisions live; the prototype that produced it is evidence, not a product. This is the procedure the initiative's decision vocabulary assumes: `Type: prototype` names the type of a decision item, and this skill is how one runs.

## The trigger

Two triggers, one procedure:

- A `Type: prototype` decision item claimed from the initiative: the task issue wears `torus:decision/prototype`, and [torus-initiative](../torus-initiative/SKILL.md)'s `resolve` verb is the frame around this skill. The claim is a lock against a sibling session, not a permission to implement the item.
- A design fork: a choice between two implementations the user must judge from working behavior, where reading the code or the docs cannot settle it. Build both sides cheaply, then put the behavior in front of the user.

## Throwaway mechanics

Never build in the product tree. Pick one of:

- A git worktree on a throwaway branch: `git worktree add <path> -b prototype/<slug>`. Use it when the question needs the repository's history, toolchain, or tests.
- A directory under `$TORUS_SCRATCH_DIR/prototype-<slug>/`. Use it when a bare checkout is enough, or when the question is about code that does not exist yet.

When the harness offers `worktree_create` and `worktree_remove`, those tools are the confined path: prefer them over hand-running git. Whatever you picked, it outlives nothing.

Prototype code owes nothing to repository standards: no tests, no lint, no docs, no review. Its only obligation is to run well enough to answer the question. Do not let it grow toward the product; the moment it starts becoming the implementation, stop, record the answer, and start the real work clean from the product tree.

## The answer

Record the outcome as a row in the initiative's `## Decision log`: `- D<n> (<yyyy-mm-dd>): <text>`, with the item set `done` and its `Decision:` line naming the row. When the prototype runs inside a spec instead of an initiative, record the answer in the spec's Decisions section. The row states the choice and the behavior that decided it, in a sentence someone can act on without rerunning the prototype: which of the two implementations to keep, and why. "It works" is not an answer.

When the fork is the user's, the user decides: demonstrate the working behavior, present the choice, and wait. Do not record a decision the user did not make.

## The discard

Delete the worktree or the scratch directory; remove the branch. Nothing merges, nothing is pushed, nothing is salvaged. The decision log carries the answer; the code that produced it does not survive.

## The exception

Two landed rules carve one exception, and they agree: when the prototype's output IS the answer, it lands as code through the normal flow. [torus-spec](../torus-spec/SKILL.md) keeps "a decision-rich snippet that came out of a prototype" (skills/torus-spec/SKILL.md:15), and [torus-triage](../torus-triage/SKILL.md) allows snippets because "there the code is the decision" (skills/torus-triage/SKILL.md:20). If the throwaway turns out to be the thing worth keeping, say so in the decision row and carry the code in through a normal spec and review, not as a discarded branch nobody can cite.
