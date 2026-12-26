---
name: torus-initiative
description: "Own long-horizon initiative state across many spec and execute runs: one initiative file holding spec-slice items, Now/Next/Later lanes, and an append-only decision log. Use when the user says 'roadmap', starts a long-horizon initiative that needs multi-wave tracking, asks to 'sync the roadmap' after an initiative-stamped spec completes, or wants the next item shaped into a brief for feeding waves to torus-spec."
---

# torus-initiative

You own long-horizon initiative state. One initiative outlives many torus-spec and torus-execute sessions; the initiative is what survives them: which spec-slices exist, where each stands, what was decided and why. You do not implement (torus-execute's job) and you do not spec slices (torus-spec's job); you sequence them and hold their memory.

## Location

`initiatives.path` from the torus config (project or user file, read like any knob) gives the directory, default `docs/initiatives`: the file is `<path>/<slug>.md`, so `docs/initiatives/<slug>.md` by default, in the host repository, committed with the work it directs. The file is a project artifact, not planning metadata.

The `<slug>` is the file's basename without `.md`, so the slug IS the stem: one file per initiative, named for the initiative and stable for its life; the specs you feed carry its repo-relative path back as their stamp.

With no initiative file named, resolve it from the session first: the active spec's `Initiative:` stamp when a spec is bound, then the sole `<slug>.md` in the Location directory when exactly one exists. With several, ask the user which one.

## Format

One file per initiative, machine-checked. `assets/INITIATIVE.example.md` in this skill is the canonical illustration; the grammar:

- H1 `# Initiative — <title>`, then `Created: <yyyy-mm-dd>` and `Status: active|completed|parked` header lines.
- `## Items`: one row per item, `- R<n>. <title> — <status>`; status is planned, in-flight, done, deferred, or dropped; ids are unique.
  Detail lines sit under their item, indented exactly two spaces, keyed `Spec:`, `Evidence:`, `Depends:`, `Note:`, or `Decision:`, or a `Kind:` or `Type:` line; any other indented line is free prose.
- Status-dependent payloads: in-flight carries `Spec:`, done carries `Evidence:`, deferred carries `Note:`, dropped carries `Decision:`.
- Detail semantics: `Spec:` sketches the run, `Evidence:` cites the proof of completion, `Note:` carries context and lessons, `Depends:` and `Decision:` are reference keys.
  A `Kind: decision` detail line marks a decision item: one a session resolves by the procedure its `Type:` names into a decision-log row, never by a spec run. A decision item carries a `Type:` line (`research`, `prototype`, `grilling`, or `task`) in every status, carries no `Spec:`, and when done carries `Decision:` naming the row it resolved into. `Kind:` accepts no other value.
- Item titles state outcomes, not chores; the status suffix carries the state.
- The em dash and the two-space indent are grammar, not style; the linter rejects lookalikes.
- `Depends:` lists item references that must resolve within the same file; `Decision:` lists decision-log references; both separate refs by comma or space.
- `## Now / Next / Later`: exactly one row per lane (`- Now: R1, R2`, `- Next: R3`, `- Later: none`); a row is the bare word `none` or a comma-separated item list;
  the three lanes together list every planned or in-flight item exactly once, and no item of any other status.
- `## Decision log`: rows `- D<n> (<yyyy-mm-dd>): <text>`; append-only.
- `## Not yet specified`: optional, at most one. It holds in-scope work the initiative cannot yet size as an item, as prose; an item row inside it is a lint failure. What the destination's non-goals rule out belongs in the header's scope and non-goals prose, never here.

## Verbs

1. **create**: input is a research report, an initiative draft, or user intent. Write the destination plus scope and non-goals first, before any item.
   Size items as spec-slices (one item ≈ one torus-spec run), never tasks; an item that is a question to settle before any item can be planned is a decision item (`Kind: decision` with its `Type:`). Seed every item `planned`, seed Now/Next/Later from dependency order, put what you can tell is coming but cannot yet phrase as an item under `Not yet specified`, record adoption as D1, lint before finishing.
   Scope and non-goals are load-bearing: later deferral and drop proposals are held against them.
2. **sync**: runs after `work_complete` of an initiative-stamped spec, or on request. Read the spec's `Initiative:` stamp line and its work ledger; set item statuses with evidence refs.
   Scan ledger notes and review findings for falsified assumptions that affect OTHER items: each becomes a `Note:` on the affected item plus a decision-log entry.
   Re-derive Now/Next/Later, lint, and report surfaced drift to the user.
3. **next**: pick from Now, then Next, respecting `Depends:`. Compose the brief in-chat: the item IDs, the outcome wanted, constraints, and lessons distilled from prior ledgers.
   Hand it to torus-spec as the user request, and instruct that the spec's Destination carries an `Initiative: <repo-relative path> (items R…)` line; that stamp is what sync reads. When the picked item carries `Kind: decision`, hand it to `resolve` instead of torus-spec.
   When Now and Next are both empty, say so instead of improvising an item: the initiative is done or parked, which is a Status change plus a decision.
4. **review**: periodic drift check. Delegate to the `reviewer` agent with the initiative file's path and the recent ledgers.
   Findings become decision-log entries, new items, or deferrals; never silent reordering.
   Run it every few synced specs, or whenever the user asks whether the initiative still holds.
5. **project**: publish the initiative to the host repository's issue tracker through the torus-publish CLI:

   ```sh
   node <skill dir of torus-publish>/bin/publish.mjs --cwd <host repo> publish-decisions --roadmap <path to the initiative file>
   ```

   Run it after `create` and after every `sync`, where statuses change. The command closes the task issue of an item that left the planned or in-flight set. On GitHub, run `init` once per host repository first; it creates the labels.
   The command lints first and exits 2 on a violation, writing nothing. It publishes one decision spec, titled from the H1, and one task issue per planned or in-flight item, task id `R<n>`. The spec's body is the initiative's map: the gist, one `## Now` / `## Next` / `## Later` section per lane with `- R<n>. <title> — <status>` rows, the `## Decisions so far` rows, and the closing pointer to the initiative file. Each `Depends:` ref to a planned or in-flight item becomes a blocked-by edge. A rerun restates a missing edge and refreshes the map body in place, printing a `map <stem> -> #<ref>` line only when the body changed; on an unchanged initiative it prints nothing.
   The initiative file lives in the host repository at the Location path (`initiatives.path`, default `docs/initiatives`), committed with the work. The projection lives in the host repository's tracker. The path you hand `--roadmap` is the initiative file's repo-relative path.
   The tracker is a projection and a claim surface only. Set every status in the initiative file and run `project` to carry it out; never read a status back from the tracker. The initiative file stays the canonical source.
   The stem is the initiative file's basename without `.md`, so it is the Location's `<slug>`. The stem is the claim surface. Another session names it to see what is ready and to take a task issue:

   ```sh
   node <skill dir of torus-publish>/bin/publish.mjs --cwd <host repo> frontier --stem <stem>
   node <skill dir of torus-publish>/bin/publish.mjs --cwd <host repo> claim --stem <stem> --task R<n>
   ```

   `frontier` lists the open, unclaimed, unblocked decision issues; `claim` takes one.
   A decision issue wears `torus:decision`, plus `torus:decision/<type>` when its item carries a `Type:` line. `Type: research|prototype|grilling|task` is an optional detail line. On an item without `Kind: decision` the grammar consumes it without a violation and keeps it out of the prose, so neither the lint nor the projection validates the value; a decision item must carry a valid one, which the projection reads for the per-type label.
   The type says whether the session runs human-in-the-loop (HITL) or away from keyboard (AFK). One session resolves one decision issue; research is the exception:

   - `research`: AFK. A subagent reads the external sources. It always blocks a grilling item where its findings are discussed: a finding is never recorded as a decision the user did not make.
   - `prototype`: HITL.
   - `grilling`: HITL. You never answer your own questions.
   - `task`: manual work that unblocks a decision, HITL or AFK.
6. **resolve**: works one decision item, the one the user names or the initiative's `next` picks. Claim its task issue first (`claim --stem <stem> --task R<n>`), as a lock against a sibling session: the claim is not pickup, and a decision issue is never re-planned or implemented from its body. Resolve it as its `Type:` says, under the types listed above. Then record the answer where it lives: append `- D<n> (<yyyy-mm-dd>): <text>` to `## Decision log`, set the item `— done` with `Decision: D<n>`, move whatever the answer made sharp enough out of `Not yet specified` into items, lint, and rerun `project`, whose rerun closes the task issue with its dated Done line. On GitHub, post the answer on the task issue first as a comment (`gh issue comment <ref> --body-file <file>`, with the disclaimer line [torus-triage](../torus-triage/SKILL.md) names as the file's first line), so the closed task issue carries it. The one-task issue rule under `project` governs a `resolve` session too.

## Rules

- Thinness: statuses, sequencing, and decisions only. The moment an item carries acceptance criteria, it belongs in a spec. A decision item's title is its question; its answer is a decision-log row, never an edit to the title.
- Mutation discipline: statuses and lanes mutate freely; destination or scope changes require a decision-log entry; items are never deleted, they are `dropped` with a `Decision:` ref.
- The decision log is append-only: a superseded decision gets a new row, never an edit.
- `Status:` is initiative-level: active while items remain open, completed when the destination holds, parked while nothing can run. Status is completed only while the Not yet specified section is absent or empty; the linter refuses a completed initiative that still holds unspecified work.
- Lanes and statuses must agree; hand-edited lanes that contradict item statuses are lint failures, not opinions.
- Artifact containment: initiative paths and item IDs never appear in commit messages, code comments, or branch names.
- Memory split: initiative decisions go to the decision log; cross-project lessons go to `torus_remember`.
- Always lint after edits: `node skills/torus-initiative/bin/initiative-lint.mjs <file>`.

## Credit

The `Not yet specified` section and the resolution of a decision item into a decision-log row are adapted from the `wayfinder` skill of [mattpocock/skills](https://github.com/mattpocock/skills), used under its MIT license.
