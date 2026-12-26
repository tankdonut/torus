# Packaged skills guide

Every skill torus packages (`skills/*/SKILL.md`) gets a section below: when to reach for it, and what its workflow leaves on disk when it works. For the portability standard those directories follow (one `SKILL.md` per directory, frontmatter, layout), see [Agent Skills portability](../reference/skills.md); that page is about moving skills between agents, this one is about using them. Skills compose: a spec flows into execution, execution ends in a retro, and the tracker carries the task issues between sessions. The packaged workflow runs six verbs in order: issue triage -> initiative -> spec -> publish -> execute -> retro. Each section below names the stage its skill covers.

## agents-md

Use it when you create or update `AGENTS.md`, initialize agent docs for a repository, or refresh instructions after the structure or its commands change. It's working if the file maps the project layout to entry points in tables, and every convention names the config, hook, or path that enforces it.

## automode-setup

Use it when you want to set up or tune automode for a repository, review what automode has been denying, or establish a trusted-environment config. It's working if a reviewed draft sits at `$TORUS_STATE_DIR/automode-setup-draft.json` and `/automode setup apply` has landed it in `config.json`'s `automode` section.

## git-ops

Use it whenever a task needs a commit or a git-history investigation: blame, bisect, reflog, history questions. Skip it for ordinary code edits. It's working if history carries atomic commits whose messages read as the repository's own narrative, each change landed beside its tests.

## lens-review

Use it when a diff, spec, or landed change needs independent verification passes before you trust it, and as torus-execute's final code-quality pass. It's working if the merged change carries its lens verdicts: an `OKAY` or `REJECT` from each dispatched lens, every severity-rated row pinned to `file:line` with the fix it asks for.

## librarian-research

Load it when researching external libraries, remote repositories, or OSS usage examples beyond a single lookup. It's working if the answer cites official documentation and GitHub permalinks into the exact source lines, with any clones under `$TORUS_SCRATCH_DIR/librarian/`.

## site-design

Use it when restyling a site, redesigning a page, planning a visual direction, or critiquing a design pass. It's working if the page follows a one-section-per-screen layout, and its evidence is real captures and machine-derived numbers rather than mockups.

## systematic-debugging

Use it when you hit any bug, test failure, build failure, or unexpected behavior, before proposing fixes. It's working if a smallest repro runs red, the root cause is named, and a test that failed before the fix passes after it.

## technical-writing

Use it when creating or editing docs, reviewing prose for clarity and structure, or tightening writing that reads as generated. It's working if the review lands as terse `file:line` rows, each naming the style rule the line breaks, and the rewrite adopts them.

## torus-domain-modeling

Use it when discussing codebase terminology, writing or editing `GLOSSARY.md`, or recording an ADR, and as the active discipline while a spec is designed. It's working if each resolved term lands in `GLOSSARY.md` in the turn where it resolves, and a decision that is hard to reverse lands under `docs/adr/`.

## torus-execute

Stage: execute.

Use it when the session names a spec file or says "execute the spec", or, with no spec file, takes work from the tracker. With no spec named, it resumes the spec bound to the session before it falls back to the tracker. It's working if the spec file's checkboxes move and the work ledger at `$TORUS_STATE_DIR/work/<spec stem>.ledger.jsonl` carries a `verified` row behind every done claim, with a `wave-gate` row for each gate command and a final verification wave at the end.

## torus-lsp-setup

Use it when an `lsp_` tool errors, returns nothing for a known language, or you ask to set up, pick, or disable a language server. It's working if `.pi/lsp-client.json` maps the file type to a server on `PATH`, and `lsp_diagnostics` on the original file returns real diagnostics or a clean result.

## torus-spec

Stage: plan.

Use it when the session asks for a spec, says "plan before implementing", or before a change that spans many files. With no explicit request, it derives the destination from the session's own findings. It's working if a decision-complete spec sits at `$TORUS_STATE_DIR/plans/<yyyy-mm-dd>-<slug>.md` with IS/GAP rows, wave structure, per-task acceptance and QA, and a final verification wave, all before implementation starts.

## torus-spec-review

Use it when a spec needs a gate, when the session says gate or review the spec, or before executing a high-stakes spec. With no spec named, it gates the spec the session most recently saved. It's working if the sibling gate report sits at `$TORUS_STATE_DIR/plans/gates/<spec stem>.gate.md`, its rounds re-run until the lenses converge, and the spec's author session amends what they rejected.

## torus-prototype

Use it when you claim a `Type: prototype` decision item from the initiative, or a design fork needs working behavior for the user to choose between two implementations. It's working if the answer sits as a dated `- D<n>` row in the initiative's `## Decision log` (or in the spec's Decisions section when the prototype ran inside a spec), and the throwaway worktree or `$TORUS_SCRATCH_DIR` directory that produced it is deleted with nothing merged.

## torus-research

Use it when the session explicitly asks for research, deep investigation, or a landscape survey: codebase, external, or both. It's working if the journal directory `$TORUS_STATE_DIR/research/<yyyy-mm-dd>-<slug>/` holds `brief.md`, `sources-ledger.md`, the wave digests, and a `REPORT.md` whose every claim carries an `[S<n>]` citation.

## torus-retro

Stage: retro.

Use it when the session says "retro", "retrospective", "what did this spec teach", or "what should change after this spec". With no spec named, it targets the session's own work: the bound spec's ledger, or the session content when no ledger exists. It's working if every proposed check, standard, or steering edit cites the ledger row, gate-report line, or session event behind it, and the proposals wait for the user to pick: a retro proposes, it lands nothing.

## torus-initiative

Stage: initiative.

Use it when the session says "roadmap", starts a long-horizon initiative that needs multi-wave tracking, or wants the next item shaped into a brief for torus-spec. With no file named, it resolves the initiative from the active spec's stamp, then the sole file in the Location directory. It's working if `docs/initiatives/<slug>.md` in the host repository holds spec-slice items in Now/Next/Later lanes plus an append-only decision log, and its decision issues project onto the tracker.

## torus-tdd

Use it when implementing a task test-first, when a dispatch carries a `Seams:` line, or when the session says red-green, test-first, or TDD. It's working if the test fails at the seam first, then passes after the smallest change that satisfies it, one vertical slice at a time.

## torus-publish

Stage: publish.

Use it when the session says "publish the spec", "sync the tracker", "what is on the frontier", or "claim a task issue", or when a second session picks work up from the tracker. With no spec named, the spec-taking commands use the spec bound to the session. No published text carries a path from the authoring machine: the publish gate refuses it, and the fix is a repository-relative reference. It's working if the tracker shows a spec issue with one task issue per wave task, each body opening with its `Spec:`, `Task:`, and `Wave:` lines, and checkbox state syncs back after every change.

## torus-triage

Stage: issue triage.

Use it when the session says "triage", "what needs my attention", "let's look at #42", or "move #42 to ready-for-agent". A raw issue keeps its brief as its whole contract: it never wears a hand-applied kind label or the published-task issue body shape. It's working if each triaged issue or PR carries a recommended state label applied through the tracker CLI, and the agent brief lands as a comment that opens with the disclaimer line.
