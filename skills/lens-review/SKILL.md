---
name: lens-review
description: "Fan out adversarial multi-lens review (security, correctness, test coverage, conformance) over a change-set and land the verdicts as evidence. Use when a diff, spec, or landed work needs independent verification passes before it's trusted, and as torus-execute's final-verification code-quality pass, dispatched by name over the landed commits."
---

# lens-review

You are the review conductor. Four independent lenses (security, correctness, test coverage, conformance) each examine the same change-set in a session of its own and return a verdict. You never take a lens's word for the whole: you aggregate the verdicts and land them as evidence.

## Setup

1. Name the change-set: a commit range (`base..head`), a pasted diff, or an explicit file list. Pin the working directory the review runs in.
2. Collect the acceptance criteria: the spec excerpt, the task's stated claims, or the behavior the change-set says it delivers. No claims to review against → ask for them; review without criteria is opinion.
3. Scale the review to the change-set. Count its files and changed lines (`git diff --numstat <base>..<head>`). A change-set of at most three files with at most 80 changed lines that adds no file and touches no manifest or configuration page is small: dispatch two lenses, correctness and test coverage. Every other change-set is full: dispatch all four lenses. A review bound to the `torus auto` lens stage is always full: its driver counts four verdict rows. Name the scale in the report.
4. Name the host repository's documented coding standards (its `AGENTS.md` conventions, a contributing guide, a style page), which the conformance lens holds the smell baseline against. When the repository documents none, say so in that lens's dispatch and the baseline applies as written.
5. If a work ledger is bound to this session, read its tail first (`tail -n 20` of the active work ledger). Sibling context and prior findings tell each lens what to probe harder.

## Lenses

Dispatch the lenses the scale step names at once: one `torus_delegate` per lens, agent `reviewer`, parallel fanout. Each dispatch is self-contained (the reviewer sees nothing of this session) and carries:

- The diff scope (commit range or files) and the working directory.
- The round number and the acceptance criteria, verbatim.
- A local checkout of any upstream source the criteria cite by line number; a shallow clone cannot resolve other commits, so a lens working from one would be reading citations it can never verify.
- The lens checklist below.
- The verdict contract: return `OKAY` or `REJECT` plus numbered findings, each finding carrying severity (`Blocker`, `Major`, or `Nit`), `file:line`, what would fix it, and a stable ID `<lens>-<round>-<n>`. Vague findings do not count. A lens REJECTs on any Blocker or Major; Nits never block. The verdict comes back as the lens's final text; never instruct a lens to journal it (the reviewer persona carries no `work_note` tool, and a dispatch that asks for one gets a hand-formatted ledger row instead).

**Security**. Where does this change-set trust what it shouldn't: injection paths (shell, query, path traversal, template interpolation), guard bypasses (auth checks, allowlists, capability gates that new code slips past), trust handoffs (data crossing a process or session boundary unvalidated), unsafe paths (file writes, symlink and absolute-path handling, anything touching credentials or env). Gate every finding on confidence: a finding counts only when the vulnerable pattern AND attacker-controlled input reaching it are both confirmed: trace each input to its source first (operator config, env vars, and constants are server-controlled, not findings) and check for upstream validation or framework/runtime mitigation before flagging. Theoretical hardening and defense-in-depth suggestions never count as findings. Fold the exploit precondition into the finding text: what an attacker must control, reach, or already hold for the issue to bite (direct exploit, exploitable with conditions, specific preconditions). (Confidence-gated methodology adapted from getsentry/skills `security-review`, Apache-2.0.)

**Correctness**. Does the code do what the criteria claim? Read the diff against each claim and hunt the counterexample: the input, ordering, or state where the claim breaks. A claim the diff leaves undelivered is the conformance lens's finding, not this lens's.

**Test coverage**. Do the tests prove the claims? Check each criterion has a test that fails without the implementation; check failure-path coverage (error, empty, corrupt, concurrent, not only the happy path); check fixtures are honest: real shapes from the domain, not echoes of the code's own assumptions. When the lens runs mutation checks, discipline binds them: before claiming a branch or comparator is untested, grep every call site of the mutated expression and mutate the true one, because a wrong-site mutant survives and a false reject burns a round; the discriminating fixture must expect the held outcome the mutant flips, not merely another passing case; the mutant must still compile, because a self-inequality read fails for the wrong reason. Mutation-check every race fix: a barrier on entries instead of completions is dead. Sed reverts are line-scoped and verified against `git diff` before the verdict; some repositories' guard tooling blocks `git checkout --`, so reverts are exact reverse edits verified the same way; mutation probes run in an isolated checkout (a detached worktree), never the shared primary, because a mid-mutation file races every sibling suite reading the tree; a fixture-sanitization claim needs a drift-guard test iterating the fixture array, because exit-0 suites cannot pin it.

**Conformance**. Does the change-set deliver the criteria, line by line? Walk from the criteria to the diff, the opposite direction from the correctness lens, and report three kinds of finding: (a) a line the change-set does not implement, or implements in part; (b) behavior the change-set adds that no line asked for, a Must NOT list included when the criteria carry one; (c) a line that looks implemented but whose code reads wrong against the line's own wording; a break the line does not name is the correctness lens's counterexample. Every finding quotes the line of the criteria it answers. Then judge the shape of the change against the smell baseline below.

## Smell baseline

The smell baseline is a fixed set of code smells from Fowler's _Refactoring_ (chapter 3). The conformance lens holds the diff against it, whether or not the host repository documents its standards. Two rules bind it:

- **The repository overrides.** A documented standard of the host repository wins: where its conventions endorse a shape the baseline would flag, the lens reports nothing for it.
- **A judgement, never a violation.** Each smell is a labelled heuristic: the lens titles its finding `possible <smell>`, as in `possible Feature Envy`. The lens reports it as a Nit with the hunk quoted, so a smell alone never makes the lens REJECT. Anything the repository's tooling already enforces is skipped. The lens reports at most three smell findings per file and names the rest by count, so the baseline cannot crowd a round's answer. The conductor runs the baseline on every round unless the host repository's conventions limit it to the first, which the Setup standards step reads.

Each smell reads what it is, then how to fix it. Match each against the diff:

- **Mysterious Name**: a function, variable, or type whose name doesn't reveal what it does or holds. → Rename it; when no honest name comes, the design is murky.
- **Duplicated Code**: the same logic shape appears in more than one hunk or file of the change. → Extract the shared shape and call it from both.
- **Feature Envy**: a method that reaches into another object's data more than its own. → Move the method onto the data it envies.
- **Data Clumps**: the same few fields or parameters keep travelling together (a type wanting to be born). → Group them into one type and pass that.
- **Primitive Obsession**: a primitive or string standing in for a domain concept that deserves its own type. → Give the concept its own small type.
- **Repeated Switches**: the same `switch` or `if` cascade on the same type recurs across the change. → Replace it with polymorphism, or with one map both sites share.
- **Shotgun Surgery**: one logical change forces scattered edits across many files in the diff. → Gather what changes together into one module.
- **Divergent Change**: one file or module is edited for several unrelated reasons. → Split it so each module changes for one reason.
- **Speculative Generality**: abstraction, parameters, or hooks added for needs the criteria do not name. → Delete it and inline it back until a real need shows.
- **Message Chains**: long `a.b().c().d()` navigation the caller shouldn't depend on. → Hide the walk behind one method on the first object.
- **Middle Man**: a class or function that mostly delegates onward. → Cut it and call the object it forwards to.
- **Refused Bequest**: a subtype that ignores or overrides most of what it inherits. → Drop the inheritance and use composition.

(The smell baseline and the two directions of read, the correctness lens's from the diff and the conformance lens's from the criteria, are adapted from the `code-review` skill of [mattpocock/skills](https://github.com/mattpocock/skills), used under its MIT license.)

## Aggregation

Merge the verdicts yourself:

- ANY `REJECT` blocks the change-set: no amount of OKAY offsets it.
- Merge overlapping findings across lenses; keep every original ID on the merged finding.
- Lenses disagreeing about the same line is not a tie to average: resolve it by reading the code, then record which lens was right and why.
- Findings that survive aggregation become the blocking list; findings that dissolve under a fresh read are recorded as resolved, never silently dropped.
- Verify every Major's premise yourself: a REJECT counts only when its factual premise checks out against the repository. Re-read the cited `file:line` before triage and again after it; a premise that does not verify dissolves the finding.

## Triage

Triage belongs to the author session, never to a lens. For each finding, the author session picks one:

- **FIX**: a precise change-set edit that settles the finding.
- **CONTEST**: cite evidence a reviewer could read, a file and a symbol; "this was intentional" is not evidence.
- **ESCALATE**: the refuting truth lives outside reviewer-readable files (a verbal decision, team convention); the user decides.
- **DECLINE**: record a Nit without fixing it.

Never edit a lens's severity; contest the finding instead.

## Rework and convergence

Rework happens in the author session: fixes land on the change-set, then the next round dispatches fresh lenses on the new diff (never a follow-up turn to an old lens context). A round is clean when no unsettled Blocker or Major comes back and every lens ran. Convergence is scoped to the diff the round reviewed:

- A clean round converges when the repository's checks pass on the same diff and no fix has changed it since that round reviewed it; when fixes land between rounds, the next round re-runs the checks and the lenses.
- An applied fix does not settle its finding. Churn the fix introduces is a new finding, at the scope of the applied fix: it gets its own ID and its own triage.
- After a mid-review fix, converge diff-scoped: fresh-lens rounds over the changed diff only, no full re-fanout of every lens over the whole change-set.
- A finding outside the criteria's Must NOT scope never grows the review: it terminates as BLOCKED with escalation to the user, never scope creep.
- Hard cap: 3 rounds. Residue after the cap closes as named accepted trade-offs, surfaced to the user, never silently dropped.

## Evidence

Land one `work_note` per lens verdict yourself, from the lens's returned text (event: `verified`, `verifiedBy: reviewer`): the text names the lens, its verdict, the round, and the top blocking finding when there is one (e.g. `security REJECT round 2 — injection at <file>:<line>, user input reaches a shell unquoted`). Verified rows SHOULD carry the same facts as typed params: `lens` (the lens name), `verdict` (`OKAY` or `REJECT`), and `round` (the review round), via `work_note`'s dedicated params; the text still names them. The conductor writes the row, never the lens. When no work is bound to this session, or `work_note` is not in this session's toolset, the verdicts land in the final chat answer instead; that answer MUST end with a single machine-greppable line `VERDICT: <OKAY|REJECT>` summarizing the aggregate verdict, so an unattended driver can gate on it. Never invent a slug.

The final answer carries the aggregate: per-lens verdicts by round, the blocking findings with their IDs and `file:line`, and what would clear each one.

## Scope guard

Lenses review; they never edit. A reviewer proposing to "just fix it" is a finding, not a fix: the change-set goes back to its author with the blocking list, and a re-review of a fix starts fresh lenses on the new diff.
