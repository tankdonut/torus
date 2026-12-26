# torus auto

`torus auto` drives the whole planning loop unattended: one invocation chains plan → gate → execute → lens, every stage gates on a machine signal from [docs/contrib/machine-contracts.md](../contrib/machine-contracts.md), and the process exits with a structured report. The launcher intercepts `auto` before the engine passthrough (the same rule as `torus serve`): the process is the surface, so the chain runs to completion without a session attached. The source lives in `extensions/auto/index.ts`.

## Setup

Run it from a shell:

```sh
torus auto "Add a --dry-run flag to the import script" --cwd ../repo-clone
```

Every positional word joins into the objective; everything else is a flag (the full list is under [Flags and timeouts](#flags-and-timeouts)). The objective is operator-supplied and reaches the plan child as instruction content, so compose it like a prompt rather than a document to quote.

`--cwd` is required: the driver refuses to start without it. Pass a clone of the repository you drive, not the checkout you work in: unattended execution lands commits, and a failed stage can leave work behind. The clone's primary checkout must be on `main`: the execute stage's worktree tools merge into the primary checkout, and git refuses the same branch in two worktrees, so a linked worktree cannot be the driven checkout. Coordination artifacts (specs, work state, and scratch files) never land in the driven clone. They live in the state root of the project you run the driver from (its invocation-cwd project), and every stage signal reads that one state root.

All refusals exit 2. Parse errors, namely an unknown flag, a flag missing its value, or a non-positive `--stage-timeout-ms`, print the usage text alongside the named error; the remaining startup refusals, such as missing `--cwd` or an objective and `--spec` both absent, print the named error alone.

## Stage loop

The chain is sequential and stops at the first failing stage. Four stages, each with one machine signal:

1. **Plan**: a `builder` delegation authors the spec from a directive task: read `skills/torus-spec/SKILL.md` and follow its format (stamped for the initiative file when `--roadmap` is set). The task names the absolute specs path under the driver's state root, so the child writes the exact file the driver polls; the signal is a new `$TORUS_STATE_DIR/plans/<yyyy-mm-dd>-*.md` file created after the stage started, and the spec path is the stage's output.
2. **Gate**: the driver reads `$TORUS_STATE_DIR/plans/gates/<stem>.gate.md`. A report whose mtime is at or before the snapshot taken before the one-shot spawned is ignored as a previous run's verdict; only a report written after the spawn can pass or block. `GATE BLOCKED` (checked first) fails the stage named `gate-blocked`; `GATE PASS` passes.
3. **Execute**: the driver first runs `git rev-parse --abbrev-ref HEAD` in the driven clone and spawns nothing unless it answers `main`. Then a root one-shot running the torus-execute skill binds the spec with `work_start(<planPath>, assumeApproved: true)` and works each wave's ready tasks in parallel. The signal is `$TORUS_STATE_DIR/work/<slug>.json` flipping to `"status": "complete"`.
4. **Lens**: the driver accepts only typed `verified` rows appended to `$TORUS_STATE_DIR/work/<slug>.ledger.jsonl` after the stage started. Four or more rows with `"verdict": "OKAY"` and zero with `"verdict": "REJECT"` pass; any REJECT fails the stage named `lens-reject`.

Each stage races its per-stage timeout; on timeout the stage fails named `stage-timeout` and its work stops. If the lens one-shot exits with no ledger rows (an unbound session lands verdicts in the final answer instead), the last `VERDICT: OKAY|REJECT` line in its captured stdout decides; with neither signal the stage fails named `lens-verdict-missing`. A gate child that exits with no report at all fails named `gate-report-missing`. A driven clone on another branch, on a detached head, or not a repository fails the execute stage named `execute-not-on-main` before anything spawns. An execute one-shot that exits with the work state file short of `complete` fails the stage named `execute-incomplete (exit <code>)`.

Two stage kinds run under the hood:

- **Delegation stage** (plan): a `runDelegation` child that carries the work tools. The plan child is pinned to the torus-spec skill.
- **Root one-shots** (gate, execute, lens): the driver spawns `node runtime/bin/torus.mjs -a --mode json -p <prompt>` itself. The gate's four-lens fanout, the lens protocol, and the execute stage's worktree tools need the full root session, which delegation children lack. The one-shots anchor to the driver's invocation directory: their project is the artifact root, so their writes to the driver's state are legal, and the driven clone is reached via absolute paths only (every prompt carries it).

The execute one-shot is a full session with the complete tool set, where the earlier delegated child had a restricted one. That is what lets one session run a wave's frontier in parallel through the torus-execute skill: it opens a worktree per ready task under the driven clone's `main`, dispatches a child to each, verifies each done claim, and lands the batch on `main`.

The approver seat: execute binds with `assumeApproved: true`, so the unattended driver is the approving authority and the work ledger journals `approval: "assumed"`. Run `torus auto` only where you accept that contract: every spec that passes the gate executes without a human approval.

## Flags and timeouts

| Flag | Behavior |
| --- | --- |
| `<objective>` | positional; words joined into one task. Required unless `--spec` is set |
| `--cwd <dir>` | required; the driven checkout (a clone whose primary checkout is on `main`) |
| `--roadmap <path>` | stamps the spec against this initiative file's items |
| `--spec <path>` | starts from an existing spec and skips the plan stage; the chain becomes gate → execute → lens |
| `--stage-timeout-ms <n>` | per-stage timeout in milliseconds; default 600000 (10 minutes) |
| `--skills <a,b>` | comma-separated skill names or paths, passed to every stage |

Every stage races `--stage-timeout-ms` from its own start. On timeout the stage fails named and the chain stops: delegation stages are stopped through the delegation registry, one-shot children get `SIGTERM` and then `SIGKILL`. The report and exit code follow the failure.

## Outcomes

The report prints one `stage <name>: ok|FAILED (error) verdict=… artifact=… durationMs=…` line per stage, then a `JSON:` line carrying the whole report. Each stage entry in the JSON has these fields:

| Field | Meaning |
| --- | --- |
| `stage` | `plan`, `gate`, `execute`, or `lens` |
| `ok` | whether the stage's machine signal arrived in time |
| `artifact` | the stage's output where one exists (the spec path) |
| `verdict` | the machine verdict where one exists (gate `PASS`, lens `OKAY`) |
| `error` | the named failure reason on a failed stage |
| `durationMs` | wall time for the stage |

Exit codes: `0` when every attempted stage passed, `1` on the first named stage failure, `2` on a refusal before the chain starts.

## Pull request stage

With `--pr` (or a serve trigger's `github.pr` block: the webhook path's equivalent, whose `title` overrides the spec H1), one more stage runs after a fully passing lens stage: the driver branches the driven clone at its current state (`torus/<spec-stem>`), a branch that carries the commits the execute one-shot landed on the clone's `main` (the driver itself commits nothing beyond those merges). It commits whatever the one-shot left uncommitted, pushes the branch to the repo's `origin`, and opens a pull request with `gh pr create` using the ambient gh auth. The PR title is the spec's H1 title, falling back to the objective when the spec has no H1 (overridable with `--pr-title` or `github.pr.title`); the body carries the stage report.

The author identity is whatever holds the driven repository's push credentials. The merge plane's Bot-authored lane (see the auto-merge workflow) requires an App-typed author (operator setup, like the provider credentials). Without one, the loop ends at the opened PR and the human merges.

The stage fails named on: no `origin` remote, a push failure, or a `gh pr create` failure. A clean tree (the execute stage left nothing uncommitted) still pushes the branch, with no commit made. A blocked gate or a failed execute never opens a PR.

For the raw signals behind each stage, the signal inventory in [docs/contrib/machine-contracts.md](../contrib/machine-contracts.md) is the reference this page summarizes.
