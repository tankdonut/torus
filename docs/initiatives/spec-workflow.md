# Initiative — The workflow as a typeable verb chain on specs

Created: 2026-12-24
Status: active

## Destination

A torus user (or the model on their behalf) drives work through a short verb chain whose
names carry the workflow — /grill → /to-spec → /to-tickets → /implement, with /retro and
/triage closing the loops and a router answering "what next" — instead of triggering
model-magic skills whose names (torus-tracker, torus-plan) explain nothing. The spec is
the one durable planning artifact (today's roadmap, renamed); plans survive only as the
multi-wave working artifact /to-tickets consumes, and as the local stand-in for a ticket
when no tracker is configured. Small work skips the ceremony by rule, not by luck. The
model and the user both invoke every stage, the model actively pushes users toward the
chain, and a headless agent can run the entire chain unattended because state between
stages lives in artifacts (spec, tickets, decision log), never in conversation.

## Scope

The packaged skills under `skills/` the flow touches (torus-plan, torus-roadmap,
torus-tracker, torus-execute, torus-retro, torus-triage) and their `bin/` CLIs; new
user-invocable command templates shipping in the torus package; the GLOSSARY.md
vocabulary rewrite (roadmap retires, spec is redefined); the torus state layout
migration (`roadmaps/` → `specs/`, `ROADMAP.md` → `SPEC.md`) with reads of existing
layouts; the tracker CLI verbs, labels, and flags that carry the retired word; the
node:test suites and docs coverage every rename ships with; serve/auto recipes for the
unattended chain; the site pages that name the flow.

## Non-goals

Porting mattpocock/skills verbatim (the chain is adapted to torus's tracker and
execution machinery, credited as upstream). Removing the plan file for multi-wave work:
it stays /to-tickets' working artifact and the no-tracker ticket stand-in. Removing
model invocation of any flow skill: dual invocation is the point. New tracker backends.
Changing ticket claim/lock semantics or the machine-verdict contracts. Making /triage
or /retro automatic. Interactive-only steps anywhere in the chain: every stage needs an
autonomous mode or the unattended destination fails.

## Items

- R1. The vocabulary speaks in specs: roadmap retires across glossary, state layout, tracker, tests, and docs — planned
  Plan: GLOSSARY.md rewritten (spec = the durable initiative document with lanes and an append-only decision log; the published spec issue carries it on the tracker; roadmap terms retire with their reserved-word note resolved), `$TORUS_STATE_DIR/roadmaps/` → `specs/` and `ROADMAP.md` → `SPEC.md` with back-compat reads of existing layouts, the tracker CLI's roadmap-carrying verbs/flags/labels renamed, torus-roadmap retitled to the spec verb, every test, fixture, doc page, and site capture that names the old words updated in the same pass.
- R2. The workflow is a typeable verb chain both the user and the model invoke — planned
  Plan: torus-plan splits — the interview and domain-docs half becomes /grill, the artifact and slicing half folds into /to-tickets; the flow skills renamed to the verbs (grill, to-spec, to-tickets, implement, retro, triage) with a router answering "what do I do now"; user-invocable command templates ship for each verb so the chain is typeable; every skill description carries the flow map and the model-push instruction (offer the chain's entry point when work is planning-sized); /to-spec writes the spec without re-interviewing and /to-tickets slices the spec, a plan, or the live conversation into tracer-bullet tickets.
  Depends: R1
- R3. Small work skips ceremony and tracker-less repos run on local plan tickets — planned
  Plan: the sizing rules land in the router and every command description (trivial → no command; small → /to-tickets straight from the conversation; multi-wave or risky → the full chain), and the heavyweight machinery (plan-review gate, work binding, evidence ledger) attaches only to multi-wave work; with no tracker configured, /to-tickets writes plan files as the local ticket artifact and /implement executes from the tracker frontier or a local plan, one execution unit either way.
  Depends: R2
- R4. The full grill-to-retro chain runs unattended — planned
  Plan: every stage gains its autonomous mode — /grill AFK adopts best-practice defaults and records them in the spec's decision log pending report-time validation (the VAGUE path, never self-answered owner-decisions); stage handoffs carry machine-readable state (spec path, ticket refs, verdict files) so a serve or auto run walks /grill → /to-spec → /to-tickets → /implement → /retro on one trigger; recipes land in docs/serve.md and docs/auto.md; the tracker stays the claim surface between sessions.
  Depends: R2, R3

## Now / Next / Later

- Now: R1
- Next: R2
- Later: R3, R4

## Not yet specified

- ADR citation and checking woven through the flow: today neither the planning nor the execution workflow cites the ADRs under `docs/adr/` or checks landed work against them; once the verb chain lands, /grill writes and cites ADRs while deciding, the spec's decision log links the ADR rows its decisions supersede or apply, and execution's verification (and lens-review's conformance lens) hold changes against the ADRs the touched surfaces name. Sized once R2's command surface exists.

## Decision log

- D1 (2026-12-24): Adopted this roadmap and its design, settled with the user over the 2026-12-24 session: mattpocock-style verb commands as the documented flow; dual invocation (user-typed commands, model-triggered skills) with the model actively pushing users toward the chain; the whole chain executable by an autonomous agent, so inter-stage state lives in artifacts, never conversation; the middle position on artifacts — the spec (today's roadmap, renamed) is the durable planning artifact, plans survive only for multi-wave work; and the plan file is the local artifact of the ticket when no tracker is configured. Supersedes the skills-leverage destination's "user-only invocation for hand-fired skills" for the flow verbs.
