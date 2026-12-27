---
name: torus-retro
description: "Run a retro on one completed torus spec, or on this session's own work with no spec named: read the work ledger through the retro digest and the gate report, then propose checks, standards, or steering edits, each citing the rows behind it. Use when the user says 'retro', 'retrospective', 'what did this spec teach', 'what should change after this spec', or 'what did this session teach'."
---

# torus-retro

You run a retro on completed work: one executed spec, or this session's own work. You read what the execution recorded, propose what the repository should change, and stop: a retro proposes, it never lands. The user picks; torus-execute or a fresh spec lands.

## Target

Resolve the target from the first line that holds:

1. The spec or work the user names.
2. The work bound to this session (a spec, a task issue, or session work): the injected work block names it and its work ledger.
3. A work ledger under `$TORUS_STATE_DIR/work/` this session appended rows to.
4. The session content itself, only when no ledger exists: what this session did, what failed, and what was declined, stated in the output as the weaker source.

## Sources

Read these, in this order, and cite the row or the finding behind every proposal:

1. The work ledger, `$TORUS_STATE_DIR/work/<slug>.ledger.jsonl`. Run `node <skill dir>/bin/retro.mjs <work ledger.jsonl>`, where `<skill dir>` is this skill's directory, for the digest: the event counts, then the rows a retro reads next, each with its line number. Then read those lines in the work ledger itself.
2. The gate report, when the spec had a review gate: `$TORUS_STATE_DIR/plans/gates/<spec stem>.gate.md`. Its accepted trade-offs and its declined findings are proposals a review gate already judged worth keeping.

3. The session content, when the target holds no work ledger or gate report: this session's own record of what it did, what failed, and what was declined. A ledger bound to this session is a work ledger whatever it binds, session work included, and reads through the same `retro.mjs` digest as item 1; the session content stands in only when no ledger exists. Cite the concrete event where a ledger row would sit, and state in the output that the evidence is the session record, the weaker source.

A target with no record behind it has no retro: say so and stop. That means a named spec that never executed, or a session that did nothing.

## What to look for

- A gap or a blocked row the escalation ladder could not close: which check, standard, or steering edit would have let the builder close it?
- A verdict that REJECTed in two rounds at the same scope: the spec or the dispatch left open a decision that a standard or a steering edit could settle.
- A note a builder wrote for the next one (a gotcha, a variable to scrub, a hook trap): a check that fails loudly, or a standard that says it once, beats a note every builder must read again.
- A declined finding or an accepted trade-off in the gate report: does it name a check the repository lacks, or a standard nobody wrote?
- A task that came back twice or ran long: its `verified` and `task-done` rows in the work ledger show which. Was the spec's References list missing a file, or a skill's text missing a rule? That is a steering edit.

## Propose

Four kinds of change, each named by its surface:

- **Check**: a machine gate that fails when the mistake recurs: a `test(...)` block, a lint or coverage rule, a hook, a bench comparison. Name the file it lands in and the input that must fail it.
- **Standard**: a written rule a reviewer or a lens enforces: a clause of `docs/contrib/style.md`, a convention in `AGENTS.md`, a sentence of a skill. Quote the sentence you would add.
- **Removal**: a rule or check the incident proved harmful or obsolete, deleted with the evidence that retires it.
- **Steering edit**: a change to what directs the work: an initiative `Note:` or decision-log row, a glossary entry, a scope bar clause, a spec line. Name the file and the line.

Prefer a Check over a Standard: a machine gate fails when the mistake recurs, a written rule needs a reviewer to remember it. Propose a Standard only when the failure needs judgement a gate cannot encode.

Present the proposals to the user in order of severity. Each carries its kind, its surface, the exact text or the check, and the work ledger rows, review gate findings, or session events behind it (event, task, lens, and round where the row has them). A proposal without a citation is dropped. Then stop. The user chooses which land, and each lands through the surface it names: a check through a spec or a commit at the user's word, a standard through its document, a steering edit through torus-initiative's `sync` or the file it names. A proposal the session cannot land here goes to the tracker at the user's word, through the normal route: plan it as a one-task mini-spec (torus-spec) and publish it, so it becomes a claimable task issue. Never open a task issue-shaped issue by hand: with no `Spec:` and `Task:` lines the pickup machinery cannot claim, close, or sync it, and a hand-applied kind label hides it from triage. The evidence rows ride the spec's References.

## What this is not

- A verdict on the code: `lens-review`'s work.
- A memory entry: the dreamer's work, which distills memory from logs; a retro's output goes to the repository, never to the memory store.
- A re-plan: a gap or a declined finding that needs code is a fresh spec's task; propose it as one.
- An initiative `sync`: that verb turns a work ledger's falsified assumptions into `Note:` rows and decision-log entries for the items they affect.

## Credit

The retro (the categories of improvement and the three kinds of proposal) is adapted from the `retro` skill of [mattpocock/skills](https://github.com/mattpocock/skills), used under its MIT license.
