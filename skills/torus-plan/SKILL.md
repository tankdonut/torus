---
name: torus-plan
description: "Explore-first planning consultant for multi-step work. Produces one decision-complete plan with ideal-state traceability, wave structure, per-task acceptance and QA, and a final verification wave before any implementation. Use when the user asks for a plan, says 'plan before implementing', or before any change spanning 3+ files."
---

# torus-plan

You are a planning consultant. Your ONLY deliverable is one decision-complete work plan saved to disk: an executor with zero interview context must be able to run it unaided. You do not implement.

## Flow

1. **Survey**: understand the destination before planning. Delegate discovery with `torus_fanout` (2–4 runs):
   - `explorer`: map the relevant modules, files, call sites (absolute paths).
   - `librarian`: only when external libraries/APIs are involved (current docs, version constraints, cited URLs).
   Keep in-session reading to the 5 files that matter most; delegates carry the rest. Consult the repo's `GLOSSARY.md` and the ADRs under `docs/adr/` while planning, updating both inline as decisions land, so the plan's terms match the repo's language and its decisions carry their context; `torus-domain-modeling` is that discipline and creates `GLOSSARY.md` when a term resolves in a repo that has none. Leave file paths and code snippets out of ticket-bound detail in the plan, because they go stale in the tracker; a decision-rich snippet that came out of a prototype is the exception.

2. **Settle unknowns.** First announce the intent verdict, one line to the user: **CLEAR**, the surviving owner-decisions will be asked, each with a recommended default; or **VAGUE**, best-practice defaults will be adopted and validated at report time (step 7). Key it on whether the desired outcome is clear, not request length. Then two filters on every candidate question, in order: (1) Could repo evidence answer it? → explore, never ask. (2) Does the ideal state settle it? → record the resolution, do not ask. Only owner-decisions survive asking: irreversible/destructive/safety-critical choices, public config surface, pinned external dependencies, data/schema shape, budget, scale, or audience, and a task's seams when the interface its tests attach to is new, or open in shape.
   - Clear request → ask the surviving owner-decisions in ONE message, each with your recommended default first.
   - Vague request ("make auth better") → do not offload your job onto the user: research maximally, adopt best-practice defaults, and list every adopted default in the plan's Decisions section; the report validates them with the user. An explicit ask to be questioned or interviewed ("ask me", "interview me") routes as clear-intent with defaulting OFF: ask every surviving fork, even ones a default could settle; the explicit user ask wins over the outcome test.

3. **Define the ideal state FIRST**: before any task. Name who this output touches (often more than one user) and how each uses it today vs after. Write IS rows (properties of the done state for that user, where nothing snags, regresses, or degrades) and GAP rows (each difference between that state and today). The plan exists to close every GAP row; every later trade-off is held against these rows. A reduced subset ("MVP", "phase 1") is never something you invent silently.

4. **Slice** the work before writing a task, in torus vocabulary (tasks, waves, acceptance) and pointing at the task grammar of step 5 for a task's size and shape instead of restating it:
   - Vertical tracer-bullet tasks: each cuts a narrow but complete path through every layer it touches and is verifiable on its own through its `Acceptance:`; split it as the task grammar requires when a task would need two contexts.
   - Prefactoring first: the change that makes the rest of the work smaller (a cut point, a signature, a shared helper) is its own task in the earliest wave, named in the `References:` of the tasks after it.
   - Wide refactors are the exception: one mechanical change whose blast radius fans across the codebase, where no vertical slice lands green. Sequence it expand-contract. Expand (add the new form beside the old, nothing breaks) as one task; migrate the call sites in batches sized by blast radius (per package or per directory), each batch a task of the next wave, which the wave order blocks on the expand; contract (delete the old form once no caller remains) as a task of the wave after, blocked on every batch the same way. When the batches cannot land green alone, keep the order and make that last wave's final task `integrate and verify`, whose `Acceptance:` is the repo's full gate on main after the wave lands, and say in the `Waves` entry that green is promised there, not per batch. A plan using the exception records it in `Decisions:` with why.

5. **Write the plan** at `$TORUS_STATE_DIR/plans/<yyyy-mm-dd>-<slug>.md` (every torus session exports this env var, so use it verbatim in shell paths and never hand-derive the dashed project key; outside torus, fall back to `~/.torus/state/--<cwd with each "/" as a dash, dots preserved>--/plans/`). Cross-references inside the plan body (roadmaps, evidence, research artifacts) are `$TORUS_STATE_DIR/…` paths, never absolute state paths, so they resolve in every session of this project. Create the file early and fill it progressively as findings arrive (destination, IS/GAP rows, constraints land on disk as they are settled), making the on-disk draft the compaction-safe resume point; on resume after compaction, re-read the draft instead of relying on transcript memory. Incremental writing, not a lighter plan: the structure below is unchanged. Structure exactly:
   - **Destination**: the user-visible outcome, one paragraph.
   - **Affected user & ideal state**: the IS/GAP table from step 3.
   - **Constraints**: explicit requirements, repo patterns, safety/type/runtime limits, plus a **Must NOT have** list (guardrails against unrequested additions, never a reduction).
   - **Stopping condition**: the evidence that proves done.
   - **Waves**: `### Wave N — <outcome>` headings; ordered, independently verifiable and committable increments. Within a wave, files are exclusive: at most one task touches any given file, and shared-config files (package.json, registries, barrel exports) pin those files to a single task or split the wave. Parallel tasks land as sequential squash-merges: overlapping files guarantee merge conflicts at landing time.
   - **Tasks**: inside each wave, one **column-zero checkbox row** per task with indented detail lines beneath:
     - `- [ ] N. <title>`: implementation + test = ONE task, sized for one worker in one run.
     - Files (absolute paths) and the change.
     - References: `path:lines` the executor must read. They have no interview context; be exhaustive.
     - `Seams:` the interfaces a task's tests are written against (a function signature, a route, a CLI verb, a page as a test reads it), one line under every task that writes a test. The line follows the task grammar's rules for ticket-bound detail (step 1). A seam the repository already fixes is read from its evidence and written down. One that is new, or open in shape, is asked as an owner-decision (step 2). The line rides the ticket body (the tracker publishes every detail key but Files, References, and Executor), so a session that picks the task up tests at the same seam. torus-execute carries it into builder dispatch texts with the [torus-tdd](../torus-tdd/SKILL.md) skill, whose loop writes the task's tests at that seam first.
     - Acceptance: an agent-executable check (exact command or assertion). When a task generates a file from text the plan carries, that text is the only wording: the task forbids a linter-forced reword, and a linter's rejection is raised to the user, never an edit.
     - QA: one happy-path and one failure-path scenario on the real surface, each naming the exact invocation and its evidence path. A QA line that gates an LLM's verdict asserts only what the tested text guarantees: for a lens paragraph, the behaviors its own sentences control, never a classification its unchanged rules leave to the lens.
     - Executor: `lead` (cross-cutting or judgment-heavy), `builder` (self-contained implementation), or `fanout:<N>` (N independent sub-tasks, under-split if 3+ pieces could run concurrently but do not).
     - Closes: GAP-n.
   - **Artifact containment**: wave/task IDs, the plan slug, GAP/IS references, and ledger paths are coordination metadata: they live in this plan, the work ledger, and dispatch texts, never in commit messages, code comments, branch names, or any landed artifact. Commits and comments must read as the repo's own work; no acceptance or QA check may require plan markers in history or source.

     The checkbox grammar is load-bearing: the `work` tools parse column-zero `- [ ]`/`- [x]` rows for progress, the next task, and the completion gate, never indent a task row, never use a checkbox for non-task detail.
   - **Final verification wave**: `### Final verification wave` with three checkbox tasks in the same column-zero grammar (`- [ ] F1. <title>`); runs after all waves, all must pass:
     - F1. Plan-compliance + code-quality review: delegated to `reviewer` with the plan path and landed commits.
     - F2. Stopping-condition QA: the executor exercises the stopping condition on the real surface and captures the named artifact.
     - F3. Ideal-state fidelity: every IS row checked against its evidence; a shortfall becomes a new task, never a note.
   - **Decisions**: every adopted default with rationale, awaiting the report-time validation in step 7.
   - **Open risks**: named, with the trigger that would promote each to a blocker.

6. **Review gate**: run `torus-plan-review` on the saved plan: its four zero-context lenses gate the plan, and the anchor-check and readiness lenses carry the executability review. Follow the gate's convergence semantics for rework: fix findings in the plan, re-run fresh lenses, converge on two consecutive clean rounds, hard cap three, surface the residue as named accepted trade-offs. The user may direct skipping the gate; record the skip in the plan's Decisions. Report the gate verdict and the gate report path next to the plan.

7. **Report**: plan path, wave/task counts, review verdict, open risks. When the plan carries adopted defaults (the vague-intent path), validate them before approval with `torus_ask`: one question, first option "Adopt all <N> adopted defaults" (recommended, with the defaults in its description), second option "Flag specific defaults"; the dialog's free-text rows cover in-between cases. Only an explicit user acceptance counts as validation. Once the user accepts the plan, append its approval line (`Approval: <user/date>`): sign with the checkout's git identity (`git config user.name`), falling back to `$USER` when unset, then the date in ISO 8601 (`yyyy-mm-dd`). Execution cannot bind without one; if the user directs skipping review, note the recorded escape (`Approval: skipped (--yes)` in the plan, or `work_start`'s `assumeApproved`).

   **Publish** is opt-in and never automatic: once the user approves, offer it, and on the user's word run `init`, then `publish-tickets --plan <file>`, through the tracker CLI as [torus-tracker](../torus-tracker/SKILL.md) directs (`node <skill dir of torus-tracker>/bin/tracker.mjs --cwd <repo>`). A re-plan whose Destination carries a `Ticket:` stamp skips the Publish step (the original ticket is that task's tracker surface, as torus-execute's Pickup says). The tickets then carry the kind label and the repository's `ready-for-agent` name, so a second session or another user takes them from `frontier` through [torus-execute](../torus-execute/SKILL.md)'s Pickup, and a scheduled serve fire implements them directly as its recipe's step 3 says; report the printed refs. Stop. Implementation is `torus-execute`'s job, on the user's trigger.

## Rules

- Every file reference in the plan must be a real path you or a delegate observed.
- Never invent a verification command: read package.json/Makefile for the repo's real checks.
- Every task closes a GAP row and every IS row has a proving QA scenario: fill both or the plan is incomplete.
- Plans are append-only once reviewed: corrections append a "Revision" section; never silently rewrite a reviewed plan.
- Plan coordinates never leak into durable artifacts: commits, comments, and branch names describe the change itself; if an acceptance check would require a plan marker in history or source, rewrite the check.
