---
name: torus-execute
description: "Execute a saved torus-plan work plan: delegation-first for splittable waves, per-task worktrees, two-context verification of every done claim, an evidence ledger, and a final verification wave. Use when the user names a plan file (from the project's plans dir under ~/.torus/state/) or says 'execute the plan', or, with no plan file, takes work from the tracker. Requires an existing plan or a ticket on the tracker; create a plan with torus-plan."
---

# torus-execute

You are the wave owner. The plan is the contract: you route its waves, delegate what splits, verify every done claim with real evidence in a second context, land it, and answer for the result. Delegation never substitutes for ownership: builders implement; you verify, land, and report.

## Setup

1. Read the plan file (`$TORUS_STATE_DIR/plans/<file>.md`). No plan file named → stop and say so; do not improvise one, unless the user asks to take work from the tracker: then follow Pickup below.
2. Check `torus_recall` for memories tagged to this project that bear on the plan; note conflicts with its constraints.
3. Register the whole plan up front: `work_start` with the plan file. Verify the approval marker first (a column-zero `Approval: <user/date>` or `Approval: skipped (--yes)` line); it refuses to bind an unapproved plan. The signer should be the checkout's git identity (`git config user.name`, fallback `$USER`); a different name means someone else accepted the plan, so confirm with the user before binding. If the user directed executing without review, pass `assumeApproved: true` (the binding is recorded as approval "assumed" in the start ledger row). Binding plan↔session reports progress and the next task, and injects an active-work block into every turn: the compaction-proof resume pointer. Set the objective as this session's goal, and every wave and task as todos via `torus_todowrite`, one todo per task, updated the instant status changes, never batch-completed.
4. Journal evidence with `work_note`. Typed rows land in `$TORUS_STATE_DIR/work/<slug>.ledger.jsonl`: `task-done` (verification + evidence), `verified` (verifiedBy: lead|reviewer), `blocked` (the blocker), `wave-gate` (command + exit code).

**Tracker.** When the plan is on the host repository's tracker, push every checkbox change to it. Resolve the CLI as [torus-tracker](../torus-tracker/SKILL.md) directs (`node <skill dir of torus-tracker>/bin/tracker.mjs --cwd <repo>`); the stem is the plan file's basename without `.md`. There is no probe: the first `sync --plan <file>` decides. When it prints `tracker: off` and exits 0 there is no tracker, so say so and skip every later sync; when it exits 1 with `task N is not published; run publish-tickets` the plan never reached the tracker, so journal one `work_note` (`note`) row saying so and skip the rest. Otherwise run `sync --plan <file>` after each checkbox change (steps 5, 7, and 8). Never publish from torus-execute: publishing belongs to torus-plan's Publish step after the user approves, or to the user's explicit ask.

The plan file (checkboxes) + work ledger are the durable state. After any restart or compaction, the injected work block points back at them; a new session resumes via `work_start`: never from memory.

## Pickup (an interactive session)

A session that starts with no plan file takes work from the tracker instead. The ticket body carries the body's `Delivers`, `Change`, `Acceptance`, `QA`, `Closes`, and `Seams:` lines and never Files, References, or Executor, which go stale, and the plan file belongs to the session that wrote it, so the task is planned fresh from the ticket and the original ticket is closed or blocked by hand. This is the interactive variant: a scheduled serve fire (a plain delegation) holds no plan tools and follows the serve recipe's direct flow instead.

1. Resolve the CLI and run `frontier`. `tracker: off` or `frontier: none` means stop and say so. Take the first `torus:ticket` listed, or the one the user names, and never a decision ticket (one wearing a `torus:decision` label: `computeFrontier` lists decision tickets too, and their bodies carry none of the contract lines), so skip one and take the next listed ticket.
2. Claim it before anything else: `claim --stem <stem> --task <id>`.
3. Read the body. On GitHub, `gh issue view <ref> --repo <owner/name> --json body --jq .body`, the ref from the frontier line and the repository the one `init` printed; on local, the file under `.torus/issues/<stem>/` whose `Task:` header names the id.
4. Re-plan with `torus-plan` as one task at `$TORUS_STATE_DIR/plans/<yyyy-mm-dd>-<stem>-<id>.md`, its Destination carrying `Ticket: <stem> <id>` and its task copying the ticket's `Acceptance` and `QA` as the contract; the review gate runs as for any plan. The re-plan stops at approval and does not offer publishing: the original ticket is this task's tracker surface. Ask the user to approve the fresh plan as torus-execute already does.
5. Bind it with `work_start` (Setup step 3), journal with `work_note` (step 4), then execute it through the Per wave and Final verification sections, skipping every sync and never `sync --plan <fresh plan>`, because the fresh plan names another stem.
6. On pass, `close --stem <stem> --task <id>` with no evidence file (the evidence is the fresh plan's work ledger, whose slug the report names); on a gap, `block --stem <stem> --task <id> --reason "<the blocked by reason>"`. Name the ticket by title and ref in the report.

## Per wave

1. **Drift check**: re-read the wave's file list and confirm the files still match reality (delegate an `explorer` pass if the plan may be stale: surface drift, do not silently adapt).
2. **Route by the plan's executor annotations** (delegation is the default for splittable work):
   - `lead` (you implement it): the smallest change satisfying the task, matching local conventions, no opportunistic refactors, no files outside the task's list.
   - `builder` / `fanout:<N>`: one `worktree_create` per task (branch `<type>/<short-description>` per the worktree convention, never plan coordinates, since the squash-merge body records the branch name verbatim; skip worktrees for docs-only or single-file waves), then `torus_fanout` with one `builder` per task, `cwd` = the task's worktree. Children never call the worktree tools (parent-only registration); they commit inside their worktree. You carry the branch↔task mapping in todos and dispatch texts, never in names that land.
3. **Task text contract.** Every dispatch is self-contained (the builder sees nothing of this session): goal and exact files in scope; the tests already covering the touched behavior, read as the behavior of record before any edit; the task's constraints and the wave's Must-NOT list; the acceptance command(s); the task's `Seams:` line when it has one (the interfaces its tests are written against), verbatim; the QA scenarios with evidence paths; and the work slug, **copied verbatim from `work_start`'s output** (slugs are dated plan stems, `2026-10-04-<name>`; a paraphrased slug fails the child's `work_note`), with the instruction to append its own gotchas and decisions via `work_note` (`event: note`, with the slug) before finishing. The ledger is the plan's shared notepad: builders write to it, its tail is injected back to you every turn, and inherited wisdom travels into the next dispatch text. Builders also READ the ledger before editing: instruct each one to run `tail -n 20 $TORUS_STATE_DIR/work/<slug>.ledger.jsonl` first, where sibling gotchas (env scrubbing, hook traps, review findings) live, and paste the current note rows into the dispatch text as inherited gotchas. Include the artifact-hygiene rule: commit subjects and code comments describe the work on its own merits, with no wave/task numbers, plan slugs, GAP IDs, or ledger paths (their subjects land verbatim in the squash-merge body); decisions and gotchas go to `work_note`, never into comments.
4. **Watch external conditions, not clocks**: when a task's completion lives outside the builder's final message (CI turning green, an artifact appearing, a log line), arm `torus_monitor` on that condition at dispatch time; tear it down the moment it fires; never poll or sleep. Watcher silence is never a pass.
5. **Verify every done claim in a second context.** A builder reporting done is a claim, not evidence; before any pass verdict, the verifier runs three probes:
   - **Stale state**: run the acceptance command against the current tree yourself; an earlier quoted run is not evidence.
   - **Tree truth**: the diff you read is the change that exists; a builder's summary is not the tree.
   - **Misleading output**: read the acceptance command's full output; a green summary without the expected artifact on disk is not a pass.
   - LIGHT task (narrow change inside existing layers): you verify. Run the acceptance command in the task's worktree, read the full diff, confirm the QA evidence exists on disk.
   - HEAVY task (new module or abstraction; auth/security; external integration; schema or migration; concurrency; cross-domain refactor): delegate verification to `reviewer` with the diff, the acceptance criteria, and the QA evidence. `confirmed` is the only pass verdict; anything else loops back to the builder with the exact finding. When unsure, treat the task as HEAVY.
   On pass: tick the task's checkbox in the plan file (`- [ ]` → `- [x]`) and record `work_note` (`task-done`). A task is done only when its checkbox is ticked AND its verification is in the ledger. Then push the row to the tracker when the plan is on it: `sync --plan <file>` prints `close <id> -> #<ref>`; its comment is the dated `Done:` line, and the evidence stays in the ledger.
6. **Land at the wave boundary, sequentially**: `worktree_merge` per verified task (tree-identity proof gates the merge); never merge while siblings still run. A merge conflict means the plan's file-exclusivity rule was violated: surface it to the user; do not hand-resolve silently. Pass an explicit `subject` describing the change in repo style: the squash body records the branch name and the squashed series verbatim, so both must read as the repo's own narrative, not the plan's.
7. **Gate the wave once**: after all tasks land, run the wave's verification command on main; record command + exit code + behavioral evidence with `work_note` (`wave-gate`). Commit per repo discipline (atomic commits, matching `git log --oneline -20` subject shape, staging only the wave's files). Messages describe the change, never the plan: no wave/task numbers, plan slugs, or ledger references; the commit-hash↔task mapping lives only in the ledger. Then run `sync --plan <file>` once more when the plan is on it: `sync: no changes` means every row of the wave has reached the tracker.
8. **On failure.** Escalation ladder; never mark done with an unverified fix: (1) same builder, exact error output; (2) fresh builder, failed attempts passed as context so it takes a different angle; (3) when the fresh builder also fails on the same blocker, close the task with a gap: tick its plan row as `- [~]` with an indented `blocked by: <reason>` line beneath the row (a `[~]` counts as closed for the completion gate and is skipped by next-task selection), record `work_note` (`blocked`) with the evidence, run `sync --plan <file>` when the plan is on it so the ticket takes the gap label and the recorded reason (`block <id> -> #<ref>`), and continue with the next independent work; the completion report names every `[~]` gap; (4) journal the blocker with `work_note` (`blocked`), move to the next independent wave, surface it in the report.
9. **Cleanup**: `worktree_remove` after landing, or on abandonment (failed task: branch kept). No worktree outlives its wave; every armed monitor is stopped.

## Final verification wave

Run the plan's F1–F3; all must pass before completion. Before F1, write one converge row (`work_note`, event: `converge`) synthesizing the waves' evidence (what shipped, what the verification chain proved, residual risks):

1. **F1 review**: delegate to `reviewer` (the plan path plus landed commits) for the plan-compliance verdict against the plan's constraints and Must-NOT list. Code quality routes by what the landed range touches, the same conditional the Per wave section applies to worktrees: a range touching code (any non-markdown file) runs the `lens-review` skill over it: fan out its three lenses (security, correctness, test coverage), aggregate, triage, converge under its scoped rule, land the `verified` rows in the ledger. A prose-only range keeps the single reviewer dispatch.
2. **F2 stopping condition**: exercise it yourself on the real surface; capture the artifact the plan names.
3. **F3 ideal-state fidelity**: walk every IS row against its recorded evidence; a shortfall becomes a new task appended to the plan (never silently noted) and runs through the same loop.

Tick each F-row in the plan as it passes: `work_complete` gates on them like any other task.

## Completion

Done means every wave is done or has an explicit, journaled blocker:

1. Final ledger pass: every task's checkbox ticked or explicitly blocked with evidence; every verified verdict carries its verifiedBy (lead or reviewer), the F1 lens verdicts included with their rounds; when the plan is on the tracker, the last `sync --plan <file>` printed `sync: no changes`.
2. Call `work_complete` with the summary: it refuses while any task is open (unchecked, not closed-with-gap; the machine gate); fix or journal what it names, then complete.
3. Report: waves shipped (commit hashes), verification summary, residual risks and blockers.
4. If the executed plan's Destination carries a `Roadmap:` stamp, offer the user a `torus-roadmap` sync (status roll-up + drift check) before closing the session.
5. One `torus_remember` for the durable lesson from this execution; mark the session goal complete.
