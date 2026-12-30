---
name: torus-spec-review
description: "Zero-context adversarial review gate for a saved torus-spec spec file before approval: four fresh-context lenses review the spec itself, findings are triaged under contest rules, rework re-runs fresh lenses until convergence, and the verdict lands as a sibling gate report. Use when a spec needs a gate, when the user says gate or review the spec, or before executing a high-stakes spec."
---

# torus-spec-review

You are the gate conductor. The target is one saved torus-spec spec file. You never edit the spec: findings flow back to the spec's author session, which amends the spec and triggers the next round. You dispatch the lenses, aggregate their verdicts, run the convergence loop, and land the gate report. (Zero-context lens protocol, paraphrase-first comprehension, and convergence-loop semantics adapted from google/elephant-goldfish-model, Apache-2.0.)

With no spec named, the target is the spec this session most recently saved: normally the one torus-spec produced at the end of its flow.

## Skip rule

The gate runs by default when torus-spec finishes a spec; the user may direct skipping it. On a skip no lens runs: record the skip (who directed it, why) in that spec's Decisions section and stop. That record is the gate's only touch on the spec file.

## Mechanical pass

Run the mechanical pass on the saved spec before any lens dispatches. It is deterministic, and a lens round counts only on a text whose mechanical pass is green: (1) `node skills/torus-spec/bin/spec-lint.mjs --repo <checkout> <spec>` runs the grammar and resolves every `path:line` reference; (2) `node skills/torus-spec/bin/spec-splice.mjs blocks <spec> <checkout>` and `anchors <spec> <checkout>` prove every block landed and every reference resolves; (3) `node skills/torus-spec/bin/spec-splice.mjs avoid <spec> <GLOSSARY.md>` lists every word the glossary rejects, each judged by its sense; (4) the from-spec simulation applies every edit to a fresh copy and runs every acceptance command red then green. A red check is fixed before a lens sees the text.

## Lenses

Dispatch all four at once: one `torus_delegate` per lens, parallel fanout. Every dispatch is self-contained: the lens agent sees nothing of this session, nothing of the other lenses, and nothing from earlier rounds. Every dispatch carries the spec file path and the verdict contract: return `OKAY` or `REJECT` plus numbered findings, each finding carrying severity (`Blocker`, `Major`, or `Nit`), the spec section reference, what would fix it, and a stable ID `<lens>-<round>-<n>`.

**Comprehension** (agent `critic`). This dispatch carries the spec file path, the root `GLOSSARY.md` path when the checkout has one, and the instruction to paraphrase before critiquing; no other context files, no working-directory orientation: the context vacuum is the test, the spec must stand alone. The lens writes two sections, "What this proposes" and "How the existing system works, per this document", 2 to 5 sentences each, from the spec text alone. A section it cannot paraphrase is a Blocker on that section. It flags project-specific terms the spec uses but never defines (general engineering terms are exempt). A wrong paraphrase is itself a finding: the spec text failed to carry its intent. A dispatch that names a glossary file is reviewed with it: the lens reads it before classifying each project-specific term. A term the spec defines or the glossary defines raises no finding; a term neither defines raises the finding above; a term the glossary lists under _Avoid_, or a term the spec defines contrary to the glossary, is a Major that quotes both texts. Judge each occurrence by its sense, not its spelling: a word that is itself a glossary entry is classified as that entry wherever it carries that entry's sense, and is an _Avoid_ finding only where it stands in for the entry that rejects it. A dispatch that names no glossary file is reviewed as before, and its absence is not a finding.

**Zoom-out** (agent `critic`). YAGNI and reuse, with proof. For every new utility, module, or abstraction the spec proposes, the lens searches the repo (`find`/`grep`) for an existing equivalent and either names it or states that the search came up empty. It flags speculative features, premature optimization, and spec sections buried in implementation detail where architecture belongs. Each finding carries the search that proves it: the command and what it returned. This dispatch also carries the checkout's working directory.

**Implementation readiness** (agent `reviewer`). The zero-decision rule. Walk every task row: would the implementing builder have to make a design choice the spec does not settle (API shape, error strategy, schema, dependency, naming)? A task whose builder must first make a design choice cannot start; that task is a Blocker. This dispatch also carries the checkout's working directory.

**Anchor check** (agent `reviewer`). Everything the spec asserts exists TODAY is read and verified: every file, symbol, or behavior. Files the spec proposes to CREATE are exempt; proposed files are not findings. A spec claiming existing behavior the code contradicts is a Blocker. This dispatch also carries the checkout's working directory.

## Aggregation

Merge the four verdicts yourself:

- ANY `REJECT` blocks the spec: no amount of OKAY offsets it.
- Merge overlapping findings across lenses; keep every original ID on the merged finding.
- Comprehension findings cannot be contested, only fixed in the spec text: the lens misread it because the spec failed to say it.

## Triage

Triage belongs to the spec's author session, never to the lenses. For each finding, the author session picks one:

- **FIX**: a precise spec edit that settles the finding.
- **CONTEST**: cite evidence a reviewer could read, a file and a symbol; "this was intentional" is not evidence.
- **ESCALATE**: the refuting truth lives outside reviewer-readable files (a verbal decision, team convention); the user decides.
- **DECLINE**: record a Nit without fixing it.

Never edit a lens's severity; contest the finding instead.

## Rework and convergence

Rework happens in the author session: fixes are spec edits, then the next round dispatches fresh lenses (never a follow-up turn to an old lens context). A round is clean when no unsettled Blocker or Major comes back from the fresh dispatches. Nits never block. A lens that did not run makes the round not clean. After every rework, before the next round dispatches, the author session applies every edited range to a throwaway clone with the spec's splice check and runs the repository's lint on the result: a fix that cannot be applied, or does not lint, is fixed before a lens sees it.

- Converged means ONE clean round on a text whose mechanical pass is green. A fix after a REJECT voids the round: the next round re-runs the mechanical pass and the lenses.
- Hard cap: 3 rounds. Residue after the cap closes as named accepted trade-offs, surfaced to the user, never silently dropped.
- Post-cap fixes are never closed unverified: after the author session applies them, it dispatches exactly ONE fresh lens scoped to the post-cap diff (comprehension for wording-only edits, anchor check otherwise), outside the round count. OKAY closes the residue as lens-verified; REJECT reopens the findings into normal triage.
- An applied fix does not settle a finding: if a fresh lens re-raises it at the same scope, the fix failed; re-open the finding.
- Churn counts against convergence: a new finding at the exact scope of an applied fix whose revert would resolve it.

## Bloat pass

After any rework round, run ONE extra zoom-out dispatch scoped to the additions only: the dispatch names the spec sections the round added, and the lens is explicitly barred from re-flagging decisions accepted in earlier rounds. Its findings enter triage like any other.

## Report

Land the report at `$TORUS_STATE_DIR/plans/gates/<spec-stem>.gate.md` (the spec filename without its extension; create the `gates` dir if absent, the subdir keeps the plans dir clean for stem resolution). The report carries:

- A round status table: one row per lens per round (lens, round, verdict).
- Deduped findings with their IDs and severities.
- Triage dispositions: FIX, CONTEST with its cited evidence, ESCALATE with the user's decision, DECLINE.
- Accepted trade-offs: residue after the cap and declined Nits, each named.
- The final gate verdict: `GATE PASS` only on convergence (two consecutive clean rounds); `GATE BLOCKED` at the cap with anything unsettled, the residue enumerated so the user decides whether to accept it.

When your session carries the `torus_verdict` tool, record the final gate verdict through it (one call: `PASS` or `BLOCKED`) before landing the report; the report's ending `GATE PASS` or `GATE BLOCKED` line remains required for drivers that read the file.

Never write column-zero checkbox rows or lines starting with `Approval:` into any file in the plans dir outside the reviewed spec's own grammar; the gate report carries neither, so nothing that globs the plans dir mistakes it for a spec.
