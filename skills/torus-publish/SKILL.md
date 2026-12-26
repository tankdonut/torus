---
name: torus-publish
description: "Publish a torus plan to the host repository's issue tracker and read execution state back: the plan as a spec issue with one ticket per wave task, the label vocabulary torus issues carry, sync of checkbox state onto those tickets, the frontier of open unclaimed tickets, and claims. Use when the user says 'publish the plan', 'sync the tracker', 'what is on the frontier', or 'claim a ticket', or when a second session, another user, or a serve run picks up work from the tracker, or to look up a tracker CLI command: triage labels, briefs, and an initiative's decision tickets run through the same CLI. Works on GitHub through gh, or on local markdown under docs/issues/."
---

# torus-publish

You project plans onto the host repository's issue tracker and read execution state back from it. The tracker is a projection of a plan plus a claim surface. A second session, another user, or a scheduled `serve` trigger reads what is ready and takes it without the lead's plan file. You do not plan (torus-plan's job), execute (torus-execute's job), triage raw issues (torus-triage's job), or sequence initiatives (torus-initiative's job). Every write goes through one CLI, `bin/publish.mjs` in this skill's directory.

## Invocation

pi tells you where this skill lives. Resolve `bin/publish.mjs` against that directory, never against the working directory or a guessed checkout path, and run it under plain node from any directory:

```sh
node <skill dir>/bin/publish.mjs <command> [options]
```

The CLI exits 0 on success and when the tracker is off; every other status is a refusal or a failure, with the cause on stderr. [torus-triage](../torus-triage/SKILL.md) runs `state` and `brief` through this launcher, and [torus-initiative](../torus-initiative/SKILL.md)'s `project` verb runs `publish-decisions`; this page is the reference for those commands too.

A command that takes `--plan` or `--stem` and names no plan in the user's words uses the plan bound to this session: the one the injected work block names. With nothing bound, ask the user which plan. Do not take the newest file in the plans directory: it may belong to another session.

## What becomes an issue

- **Spec**: one issue per plan, titled after the plan, with `Plan: <stem>` and the plan's sections in its body and an open checklist of its wave tasks.
- **Tickets**: one per wave task, on GitHub a sub-issue of its spec, blocked by every ticket of the wave before it and by the tickets of the tasks its row's `Blocked by:` line names. The final verification tasks are never published: they verify the range and are not pickable work; each opens under the kind label and the `ready-for-agent` state, the one state a published ticket starts with. A ticket's body opens with the lines every backend reads back by their prefix, `Plan:`, `Task:`, and `Wave:`, then `Delivers: <title>` and on GitHub `Part of #<spec>`, a rule, and one `## <Key>` section per published detail key of the plan row, in written order. A list or fenced block a plan writes under a key renders under its section, so enumerated cases read as a list and a command as a block. Files, References, and Executor stay in the plan.
- **Gaps**: a task closed with a gap (`[~]`) keeps its ticket open, marked with the gap label and its reason, because a human decides what follows. It stays off the frontier and blocks nothing.
- **Decision tickets**: one per planned or in-flight initiative item, published by torus-initiative's `project` verb. They sit under a decision spec of their own and wear the decision labels in place of the kind labels. A changed initiative is published again; `sync` reads no initiative.

Never publish torus-execute's work ledger, the plan-review gate report, research journals, review verdicts, a glossary, or ADRs. They are session artifacts or documentation, and the tracker is neither.

A published key may not point into the plan file: no bare line number (`:539`), no plan section (a pointer such as `under ## Edit text`), no `F<n>` task, no `this plan`. A session that picks the ticket up holds no plan to follow the pointer into, so `publish-spec` and `publish-tickets` refuse such a plan with exit 2 (one `<file>:<line>: <message>` line per key); the text rides the key, or the pointer moves to References, which stays in the plan. A published value also reads as bullets, one claim per bullet: a key whose single bullet or paragraph runs past 60 words is refused the same way (`<Key> reads as a prose wall (<n> words in one bullet|paragraph)`), fenced command blocks excepted. No published text carries a path from the authoring machine either: a path under the authoring home, a `~/.torus`-style state spelling, or `$TORUS_STATE_DIR`, in a published key, a title, or a spec section, is refused with exit 2 the same way; write the reference repository-relative. Standard container paths (`/etc/passwd`, `/tmp/torus-home`, `/usr/local/bin`) are not machine detail and publish.

## Labels

The vocabulary holds fifteen labels in five groups. `tracker.labels` can rename them per repository, so the names below are the defaults; `init` creates on GitHub any that the repository lacks:

| Group | Role | Label | Meaning |
| --- | --- | --- | --- |
| Kind | `spec` | `torus:spec` | Marks a torus plan published as the parent issue. |
| Kind | `ticket` | `torus:ticket` | Marks one wave task of a published plan. |
| Execution | `gap` | `torus:gap` | Marks a task closed with a gap. A human decides; the ticket never sits on the frontier or blocks its dependents. |
| State | `needs-triage` | `needs-triage` | Says a maintainer has yet to evaluate the issue. |
| State | `needs-info` | `needs-info` | Says the issue waits on the reporter for more information. |
| State | `ready-for-agent` | `ready-for-agent` | Says the issue is fully specified, so an agent can pick it up. |
| State | `ready-for-human` | `ready-for-human` | Says the issue needs a human to implement. |
| State | `wontfix` | `wontfix` | Says the issue will not be actioned. |
| Category | `bug` | `bug` | Says something is broken or behaves wrongly. |
| Category | `enhancement` | `enhancement` | Says the work is a new feature or an improvement. |
| Decision | `decision` | `torus:decision` | Marks an initiative's decision spec and each decision ticket projected from it. |
| Decision | `research` | `torus:decision/research` | Marks a decision ticket of type `research`: a research spike. |
| Decision | `prototype` | `torus:decision/prototype` | Marks a decision ticket of type `prototype`: a throwaway prototype. |
| Decision | `grilling` | `torus:decision/grilling` | Marks a decision ticket of type `grilling`: a grilling interview that fleshed out a request. |
| Decision | `task` | `torus:decision/task` | Marks a decision ticket of type `task`: a task carved out of a decision. |

Each issue a plan publishes carries exactly one kind label, zero or one execution label, and, for a plan ticket, the `ready-for-agent` state label, which every plan ticket published after this change carries from its create (a rerun never relabels a ticket the tracker already holds). Each triaged issue carries exactly one state label and one category label. A decision ticket whose item carries a `Type:` line adds that type's label.

The commands this skill runs itself, `publish-spec`, `publish-tickets`, `block`, and `sync`, apply the kind and execution labels, and `publish-tickets` also sets each new plan ticket's state to `ready-for-agent`. [torus-triage](../torus-triage/SKILL.md) applies the state and category labels through `state`, and [torus-initiative](../torus-initiative/SKILL.md)'s `project` verb applies the decision labels through `publish-decisions`. The local store keeps no labels: a ticket file's `State:` and `Category:` header lines hold its triage labels, and a published plan ticket's file opens with `State: ready-for-agent`. State and category use the repository's own vocabulary; the names above are the defaults. The assignee is the claim, and no label marks it.

## Configuration

`tracker.kind` selects the backend: `github`, `local`, `off`, or empty to detect from the `origin` remote (a GitHub remote needs zero configuration). Set it in the user config (`config.json` under the torus home) or the project config (`.torus/config.json`); `TORUS_TRACKER` overrides both. `tracker.labels` renames the labels one group at a time, by role: `kind.spec`, `kind.ticket`, and `execution.gap`, then `state.<role>`, `category.<role>`, and `decision.<role>` for each role in the table above:

```json
{
  "tracker": {
    "kind": "local",
    "labels": {
      "kind": { "spec": "torus:spec", "ticket": "torus:ticket" },
      "execution": { "gap": "torus:gap" },
      "state": {
        "needs-triage": "needs-triage",
        "needs-info": "needs-info",
        "ready-for-agent": "ready-for-agent",
        "ready-for-human": "ready-for-human",
        "wontfix": "wontfix"
      },
      "category": { "bug": "bug", "enhancement": "enhancement" },
      "decision": {
        "decision": "torus:decision",
        "research": "torus:decision/research",
        "prototype": "torus:decision/prototype",
        "grilling": "torus:decision/grilling",
        "task": "torus:decision/task"
      }
    }
  }
}
```

A group present in the user file wins whole over the project file. A `state`, `category`, or `decision` override may name a subset of its roles, and the roles it leaves out keep their defaults; a `kind` or `execution` override must name each role of its group. A `kind` or `execution` group with a role missing, or any group with an empty, leading-dash, or duplicated name, falls back to the defaults with a warning on stderr. `docs/reference/configuration.md` in the torus checkout holds the full table.

## Commands

`init` and `attention` name no plan, and `frontier` names one optionally. `publish-spec`, `publish-tickets`, and `sync` read the plan file (`--plan <file>`), `publish-decisions` reads the initiative file (`--roadmap <file>`), and `edge`, `close`, `block`, and `claim` take `--plan <file>` or `--stem <name>`. The stem is the file's basename without `.md`, the plan's or the initiative's. `state` and `brief` address a raw issue with `--issue <n>`, or a published ticket with `--plan <file>` or `--stem <name>` plus `--task <id>`; the two forms never mix.

`--cwd <dir>` names the repository the config, git, and the local store read (default: the working directory). `--plan`, `--roadmap`, and `--evidence-file` resolve against the invoking directory, never against `--cwd`.

| Command | Options | Does | Prints |
| --- | --- | --- | --- |
| `init` | none | ensures the labels on GitHub and writes `docs/agents/tracker.md` when the repository lacks it | `kind <k>`, `repo <owner/name>` on GitHub, `labels ensured <n>` |
| `publish-spec` | `--plan <file>` | lints the plan (the grammar, then the ticket-bound rules) and publishes it as the spec | `publish-spec <stem> -> #<ref>` |
| `publish-tickets` | `--plan <file>` | lints, ensures the spec, publishes every wave task the tracker lacks, each under the kind label and the ready-for-agent state, its body naming the spec | the `publish-spec` line when the spec was created, then `publish-ticket <id> -> #<ref>` per new ticket, and `edge <id> -> #<ref>` or `parent <id> -> #<ref>` per blocker or parent restated on a resumed run |
| `publish-decisions` | `--roadmap <file>` | lints the initiative file and projects it: the spec under the decision label, one ticket per planned or in-flight item, the `Depends:` edges, and the closing of a ticket whose item left those statuses | the `publish-spec` line when it created the spec, then `publish-ticket <R<n>> -> #<ref>` per new ticket, `edge <R<n>> -> #<ref>` per wired edge or `parent <R<n>> -> #<ref>` restated on a rerun, and `close <R<n>> -> #<ref>` per retired ticket; a rerun on an unchanged initiative prints nothing |
| `frontier` | `[--plan <file> \| --stem <name>]` | lists the open, unclaimed, unblocked tickets in wave order | `<stem>:`, then `#<ref>\t<id>\t<title>` per ticket, or `frontier: none` |
| `attention` | `[--age <days>]` | lists the triage buckets, each oldest first: the raw issues with no state label, the `needs-triage` ones, the `needs-info` ones whose reporter spoke after the label went on, and the two-state conflicts as their own section; PRs carry an `[issue]`/`[PR]` tag and only external ones are listed | `<bucket> (<n>):`, then `#<ref>\t[issue\|PR]\t<age>d\t<title>` plus the state roles per line, or `attention: none` |
| `labels` | none | prints the resolved label vocabulary, the mapping every query and `state` call uses | `<group> <role> <label>` per role, fifteen lines in vocabulary order |
| `edge` | `--task <id> --blocked-by <id>` | makes the task's ticket wait on the other | `edge <id> -> #<ref>` |
| `close` | `--task <id> [--evidence-file <path>]` | closes with `Done: task <id> closed <date>` and the file's content as evidence | `close <id> -> #<ref>` |
| `block` | `--task <id> [--reason <text>]` | marks the ticket a gap with the reason | `block <id> -> #<ref>` |
| `claim` | `--task <id> [--as <login>]` | assigns the ticket: `@me` on GitHub, else the repository's `git config user.name`, else `$USER`, else `unknown`; on GitHub a second line reminds the agent to reference the issue so it closes on merge | `claim <id> -> #<ref>`, then on GitHub `closes on merge: put "Closes #<ref>" in the PR body or a commit message` |
| `state` | `(--issue <n> \| (--plan <file> \| --stem <name>) --task <id>) --state <name> [--category <name>]` | sets the state label and, with `--category`, the category label, each named by role; the other labels of that group come off | `state <target> -> <label>` per applied label, where `<target>` is `#<n>` or the task id |
| `brief` | `(--issue <n> \| (--plan <file> \| --stem <name>) --task <id>) --evidence-file <path>` | posts one comment: the disclaimer line, a blank line, then the file verbatim | `brief <target> -> #<ref>` on GitHub, `brief <target>` on local |
| `sync` | `--plan <file>` | pushes checkbox state: `[x]` closes its ticket, `[~]` marks the gap with its `blocked by:` reason | `close <id> -> #<ref>`, `block <id> -> #<ref>`, or `sync: no changes` |

Publishing is idempotent: a spec or ticket the tracker already holds is reused, so an interrupted `publish-tickets` or `publish-decisions` resumes where it stopped, and a rerun after a complete publish prints nothing. A ticket whose create landed without its parent or blockers (gh creates the issue, then wires it) has them restated on the next run: one `edge <id> -> #<ref>` line per blocker and a `parent <id> -> #<ref>` line. A plan of more than 100 wave tasks, or a wave of more than 50, is refused on every backend before anything is written; the same two limits hold an initiative's open items and the `Depends:` refs of one item. A ticket with more than 50 blockers is refused the same way. A `Blocked by:` id with no earlier task row is refused by the plan lint before anything is written, naming the id. A task id no ticket carries fails with `task <id> is not published; run publish-tickets`.

`init` says nothing about the pointer on success. `labels ensured <n>` counts the distinct labels of the resolved vocabulary: 15 under the defaults, and 0 on the local store, which keeps none. A pointer write that fails warns once on stderr, and `init` still exits 0.

The `--issue <n>` form addresses a raw issue or pull request on GitHub; the local store holds no raw issues, so `state` refuses the form. `--state` and `--category` take role names (`ready-for-agent`, `bug`), and each applied label prints the name the tracker carries, which `tracker.labels` may have renamed. `brief` reads the evidence file before it posts, so an unreadable file changes nothing. `publish-decisions` lints the initiative before it writes, takes its stem from the initiative file's basename, and on the local store refuses a stem whose spec was published under another label.

| Exit code | Meaning |
| --- | --- |
| 0 | Done, or `tracker: off` because the kind is `off`. |
| 1 | A failed command, an unknown task, a repeated task id, an unreadable plan, initiative file, or evidence file, or a plan or initiative file over the publish limits. |
| 2 | Usage; a `--state` or `--category` value that is not a role of the resolved vocabulary, with the resolved names in the message; `--issue` on the local store, which holds no raw issues; a plan that fails the grammar lint or the ticket-bound lint, or an initiative file that fails the lint (one `<file>:<line>: <message>` line per violation); an initiative stem whose local spec was published under another label; an invalid stem; or a symlink at the store, a plan directory, or a spec or ticket file the local store refuses to write through. |
| 3 | `gh` missing, below 2.104.0, or not authenticated; or the kind forced to `github` without a GitHub origin. |

## Backends

- **GitHub** (`github`): every operation is one `gh` command. `gh` must be installed at 2.104.0 or newer, for the sub-issue and dependency flags, and authenticated (`gh auth login`). The spec is a parent issue, tickets are its sub-issues, edges are native blocked-by relationships, and writes are spaced to stay inside GitHub's rate limits. A run killed mid-publish leaves its `torus-tracker-*` body directory under the system temp directory; it holds plan text, evidence-file content, and gap reasons, and it can be deleted.
- **Local** (`local`): committed markdown under `docs/issues/<stem>/` in the repository, `issue.md` and one `NN-<slug>.md` per ticket; the ticket file's header carries `Plan:`, `Task:`, and `Wave:`, so its body block opens on `Delivers:` without them, and a published plan ticket's file opens with `State: ready-for-agent` after `Assignee:`; readable and editable by hand. Commit the directory with the work.

The smoke checklist (`docs/contrib/smoke-checklist.md`, row 18) exercises the GitHub path against a disposable private repository.

## Flow

1. **Publish**: once a plan is approved, run `init`, then `publish-tickets --plan <file>`. On GitHub, `init` runs once per repository and creates the labels; the tickets then share the surface with triage, since every plan ticket published after this change carries the `ready-for-agent` state a triaged brief reaches. On both backends it writes `docs/agents/tracker.md` when the repository lacks it, a pointer for agents to the backend, the vocabulary, and the conventions; a file that exists stays as it is. The publish prints the ref of everything it created, and a run that fails inside the tracker ends with a line saying the rerun resumes; a rerun after a complete publish prints nothing.
2. **Sync**: after checkboxes change, run `sync --plan <file>`; torus-execute runs it after each checkbox change when the plan is on the tracker. It reads every row before the first write, so a row whose ticket is missing changes nothing; then it closes the tickets of `[x]` rows and marks the gaps of `[~]` rows with their recorded reason. `sync: no changes` means the tracker already agrees.
3. **Pick up**: from any checkout, run `frontier` to see what is ready, then `claim --stem <name> --task <id>` to take a ticket. Name the plan by its stem: the plan file belongs to the session that wrote it. Then follow [torus-execute](../torus-execute/SKILL.md)'s Pickup: take the first `torus:ticket` listed (check the labels before claiming, since the frontier line carries none), because a decision ticket (one wearing a `torus:decision` label) is never Pickup work: it resolves through [torus-initiative](../torus-initiative/SKILL.md)'s `project` flow; plan one task fresh from the ticket body and close or block the original ticket with `close --stem --task` or `block --reason`, the evidence staying in the fresh plan's work ledger; never `sync` the fresh plan, which names another stem. A scheduled serve fire holds no plan tools: it implements the ticket from its body directly, writes the evidence file the serve recipe names, and closes or blocks the original with `--evidence-file` or `--reason`, as the serve recipe's step 3 says.
4. **Triage and decide**: hand raw issues and pull requests to [torus-triage](../torus-triage/SKILL.md), which reads the resolved vocabulary with `labels`, applies state and category labels with `state`, and posts briefs with `brief`. Publish an initiative through [torus-initiative](../torus-initiative/SKILL.md)'s `project` verb, which runs `publish-decisions --roadmap <file>`; the decision tickets then appear on `frontier` and take claims like any plan's.

## Credit

The conventions this skill follows (a spec issue, slice tickets beneath it, and the frontier of tickets ready to start) come from [mattpocock/skills](https://github.com/mattpocock/skills), used under its MIT license.
