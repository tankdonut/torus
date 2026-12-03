# Plan — Tracker fixture

## Destination

Every tracker test reads one shared plan fixture, so the parser and the ticket projection agree on the same rows. The fixture mirrors an approved plan: numbered waves with detail lines under each task, a gap row with its reason, and a final verification wave.

## Constraints

- Plain markdown: no tables, no code fences, no links.
- Every wave task carries the same six detail keys plus one prose line.
- The gap row keeps the lowercase `blocked by:` key torus-execute writes.
- No approval marker and no roadmap stamp: both are session artifacts, never fixture content.

## Stopping condition

The fixture parses into eight tasks across two waves and a final verification wave, and the plan lint reports nothing on it.

### Wave 1 — Project the plan onto the tracker

- [ ] 1. Write the shared fixture
  Files: tests/fixtures/tracker-plan.md
  Change: Add the plan every tracker test reads.
  Acceptance: node skills/torus-plan/bin/plan-lint.mjs tests/fixtures/tracker-plan.md exits 0
  QA: Happy path: the grammar suite reads eight tasks from the fixture. Failure path: a fixture whose gap row lost its reason fails the grammar suite.
  Executor: builder
  Closes: GAP-1
  Reads the fixture, never a live plan.
- [ ] 2. Parse the plan once
  Files: extensions/plangrammar.ts, extensions/work/index.ts
  Change: Make the import at extensions/work/index.ts:28 pull the one parser and keep the task wrapper thin.
  Acceptance: npm run typecheck exits 0
  QA: Happy path: the grammar suite asserts waves, detail keys, and line numbers. Failure path: a wave task without an Acceptance line is reported at its own row.
  Executor: builder
  Closes: GAP-2
  Reads the fixture, never a live plan.
- [ ] 3. Render the tracker
  Files: site/src/pages/tracker.astro
  Change: Render the parsed waves and tasks as a tracker page.
  Acceptance: npm run -w site build exits 0
  QA: Happy path: the tracker page lists both waves at localhost:3000/tracker. Failure path: a missing fixture renders an empty tracker, never a throw.
  Executor: builder
  Closes: GAP-3
  Reads the fixture, never a live plan.

### Wave 2 — Sync execution state

- [x] 4. Sync checkbox state
  Files: extensions/work/index.ts
  Change: Project checkbox state onto the tracker rows.
  Acceptance: node --experimental-strip-types --import ./tests/resolve-ts-hook.mjs --test tests/work.test.mjs exits 0
  QA: Happy path: a checked row renders as done. Failure path: an indented checkbox row changes nothing.
  Executor: builder
  Closes: GAP-4
  Reads the fixture, never a live plan.
- [~] 5. Surface gap reasons
  blocked by: fixture gap
  Files: extensions/work/index.ts
  Change: Show the `blocked by:` reason beside a gap row.
  Acceptance: the grammar suite reads detail["blocked by"] on the gap row
  QA: Happy path: the gap row shows its reason. Failure path: a gap row without a reason shows an empty reason.
  Executor: builder
  Closes: GAP-5
  Reads the fixture, never a live plan.

### Final verification wave

- [ ] F1. Plan-compliance review
- [ ] F2. Stopping-condition QA
- [ ] F3. Ideal-state fidelity
