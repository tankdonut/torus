---
name: torus-tracker
description: "Publish a torus plan to the host repository's issue tracker and read execution state back: the plan as a spec issue with one ticket per wave task, sync of checkbox state onto those tickets, the frontier of open unclaimed tickets, and claims. Use when the user says 'publish the plan', 'sync the tracker', 'what is on the frontier', or 'claim a ticket', or when a second session, another user, or a serve run picks up work from the tracker. Works on GitHub through gh, or on local markdown under .torus/issues/."
---

# torus-tracker

You project plans onto the host repository's issue tracker and read execution state back from it. The tracker is a projection of a plan plus a claim surface. A second session, another user, or a scheduled `serve` trigger reads what is ready and takes it without the lead's plan file. You do not plan (torus-plan's job), execute (torus-execute's job), or triage raw issues. Every write goes through one CLI, `bin/tracker.mjs` in this skill's directory.

## Invocation

pi tells you where this skill lives. Resolve `bin/tracker.mjs` against that directory, never against the working directory or a guessed checkout path, and run it under plain node from any directory:

```sh
node <skill dir>/bin/tracker.mjs <command> [options]
```

The CLI exits 0 on success and when the tracker is off; every other status is a refusal or a failure, with the cause on stderr.

## What becomes an issue

- **Spec**: one issue per plan, titled after the plan, with `Plan: <stem>` and the plan's sections in its body and an open checklist of its wave tasks.
- **Tickets**: one per wave task, on GitHub a sub-issue of its spec, blocked by every ticket of the wave before it. The final verification tasks are never published: they verify the range and are not pickable work.
- **Gaps**: a task closed with a gap (`[~]`) keeps its ticket open, marked with the gap label and its reason, because a human decides what follows. It stays off the frontier and blocks nothing.
- **Decision tickets**: once a later skill publishes them.

Never publish torus-execute's work ledger, the plan-review gate report, research journals, review verdicts, a glossary, or ADRs. They are session artifacts or documentation, and the tracker is neither.

## Labels

Every published issue carries exactly one kind label and zero or one `torus:gap`. This skill applies three labels, and `init` creates any that are missing:

- `torus:spec`: a torus plan published as the parent issue.
- `torus:ticket`: one wave task of a published plan.
- `torus:gap`: closed with a gap. A human decides; the ticket is never on the frontier and does not block its dependents.

Three further groups are reserved for skills that ship later. This skill never adds or removes them:

- **State**, one per triaged issue: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`.
- **Category**, one per triaged issue: `bug`, `enhancement`.
- **Decision**: the kind label `torus:decision`, plus one `torus:decision/<type>` per decision ticket.

State and category use the repository's own vocabulary; the names above are GitHub's defaults. The assignee is the claim, and no label marks it.

## Configuration

`tracker.kind` selects the backend: `github`, `local`, `off`, or empty to detect from the `origin` remote (a GitHub remote needs zero configuration). Set it in the user config (`config.json` under the torus home) or the project config (`.torus/config.json`); `TORUS_TRACKER` overrides both. `tracker.labels` renames the three labels one group at a time, through the keys `kind.spec`, `kind.ticket`, and `execution.gap`:

```json
{
  "tracker": {
    "kind": "local",
    "labels": {
      "kind": { "spec": "torus:spec", "ticket": "torus:ticket" },
      "execution": { "gap": "torus:gap" }
    }
  }
}
```

A group present in the user file wins whole over the project file; a group with a missing, empty, or duplicated name falls back to the defaults with a warning on stderr. `docs/configuration.md` in the torus checkout holds the full table.

## Commands

Every command but `init` and `frontier` names its plan. `publish-spec`, `publish-tickets`, and `sync` read the plan file (`--plan <file>`); the others take `--plan <file>` or `--stem <name>` for its stem. The stem is the plan file's basename without `.md`. `--cwd <dir>` names the repository the config, git, and the local store read (default: the working directory). `--plan` and `--evidence-file` resolve against the invoking directory.

| Command | Options | Does | Prints |
| --- | --- | --- | --- |
| `init` | none | ensures the three labels on GitHub | `kind <k>`, `repo <owner/name>` on GitHub, `labels ensured <n>` |
| `publish-spec` | `--plan <file>` | lints the plan and publishes it as the spec | `publish-spec <stem> -> #<ref>` |
| `publish-tickets` | `--plan <file>` | lints, ensures the spec, publishes every wave task the tracker lacks | the `publish-spec` line when the spec was created, then `publish-ticket <id> -> #<ref>` per new ticket, and `edge <id> -> #<ref>` or `parent <id> -> #<ref>` per blocker or parent restated on a resumed run |
| `frontier` | `[--plan <file> \| --stem <name>]` | lists the open, unclaimed, unblocked tickets in wave order | `<stem>:`, then `#<ref>\t<id>\t<title>` per ticket, or `frontier: none` |
| `edge` | `--task <id> --blocked-by <id>` | makes the task's ticket wait on the other | `edge <id> -> #<ref>` |
| `close` | `--task <id> [--evidence-file <path>]` | closes with `Done: task <id> closed <date>` and the file's content as evidence | `close <id> -> #<ref>` |
| `block` | `--task <id> [--reason <text>]` | marks the ticket a gap with the reason | `block <id> -> #<ref>` |
| `claim` | `--task <id> [--as <login>]` | assigns the ticket: `@me` on GitHub, else the repository's `git config user.name`, else `$USER`, else `unknown` | `claim <id> -> #<ref>` |
| `sync` | `--plan <file>` | pushes checkbox state: `[x]` closes its ticket, `[~]` marks the gap with its `blocked by:` reason | `close <id> -> #<ref>`, `block <id> -> #<ref>`, or `sync: no changes` |

Publishing is idempotent: a spec or ticket the tracker already holds is reused, so an interrupted `publish-tickets` resumes where it stopped, and a rerun after a complete publish prints nothing. A ticket whose create landed without its parent or blockers (gh creates the issue, then wires it) has them restated on the next run: one `edge <id> -> #<ref>` line per blocker and a `parent <id> -> #<ref>` line. A plan of more than 100 wave tasks, or a wave of more than 50, is refused on every backend before anything is written. A task id no ticket carries fails with `task <id> is not published; run publish-tickets`.

| Exit code | Meaning |
| --- | --- |
| 0 | Done, or `tracker: off` because the kind is `off`. |
| 1 | A failed command, an unknown task, a repeated task id, an unreadable plan or evidence file, or a plan over the publish limits. |
| 2 | Usage, a plan that fails the lint (one `<file>:<line>: <message>` line per violation), an invalid stem, or a symlink at the store, a plan directory, or a spec or ticket file the local store refuses to write through. |
| 3 | `gh` missing, below 2.104.0, or not authenticated; or the kind forced to `github` without a GitHub origin. |

## Backends

- **GitHub** (`github`): every operation is one `gh` command. `gh` must be installed at 2.104.0 or newer, for the sub-issue and dependency flags, and authenticated (`gh auth login`). The spec is a parent issue, tickets are its sub-issues, edges are native blocked-by relationships, and writes are spaced to stay inside GitHub's rate limits. A run killed mid-publish leaves its `torus-tracker-*` body directory under the system temp directory; it holds plan text, evidence-file content, and gap reasons, and it can be deleted.
- **Local** (`local`): committed markdown under `.torus/issues/<stem>/` in the repository, `spec.md` and one `NN-<slug>.md` per ticket, readable and editable by hand. Commit the directory with the work.

The smoke checklist (`docs/smoke-checklist.md`, row 18) exercises the GitHub path against a disposable private repository.

## Flow

1. **Publish**: once a plan is approved, run `init` (on GitHub, once per repository: it creates the labels), then `publish-tickets --plan <file>`. The publish prints the ref of everything it created, and a run that fails inside the tracker ends with a line saying the rerun resumes; a rerun after a complete publish prints nothing.
2. **Sync**: after checkboxes change, run `sync --plan <file>`. It reads every row before the first write, so a row whose ticket is missing changes nothing; then it closes the tickets of `[x]` rows and marks the gaps of `[~]` rows with their recorded reason. `sync: no changes` means the tracker already agrees.
3. **Pick up**: from any checkout, run `frontier` to see what is ready, then `claim --stem <name> --task <id>` to take a ticket. Name the plan by its stem: the plan file belongs to the session that wrote it.

## Credit

The conventions this skill follows (a spec issue, slice tickets beneath it, and the frontier of tickets ready to start) come from [mattpocock/skills](https://github.com/mattpocock/skills), used under its MIT license.
