# Plan — Tracker fixture

## Destination

Every tracker test reads one shared spec fixture, so the parser and the task-issue projection agree on the same rows. The fixture mirrors an approved spec: its four spec sections, a `## Waves` heading, numbered waves with detail lines under each task, a gap row with its reason, and a final verification wave.

## Affected user & ideal state

| User | Today | After |
| --- | --- | --- |
| Tracker author | Writes a fixture per suite, each drifting from the parser | Reads one shared fixture whose rows the grammar suite pins |
| Task-issue reader | Sees where the work happens and who does it in a task-issue body | Reads what the task delivers, with the spec file keeping the rest |
| Gap reader | Guesses why a gap closed | Reads the recorded `blocked by:` reason |

## Constraints

- Plain markdown outside the ideal-state table: no code fences, no links.
- Every wave task carries the same seven detail keys plus one prose line; task 3 writes its detail lines as nested bullets.
- The gap row keeps the lowercase `blocked by:` key torus-execute writes.
- No approval marker and no roadmap stamp: both are session artifacts, never fixture content.

## Stopping condition

The fixture parses into eight tasks across two waves and a final verification wave, and the spec lint reports nothing on it.

## Waves

Each wave is one independently verifiable increment, and no file is touched by two tasks of the same wave.

### Wave 1 — Project the spec onto the tracker

- [ ] 1. Write the shared fixture
  Files: tests/fixtures/tracker-plan.md
  Change: Add the spec every tracker test reads, shaped by the parser at extensions/specgrammar.ts:103-149.
  References: extensions/specgrammar.ts:103-149, tests/spec-grammar.test.mjs
  Acceptance: node skills/torus-spec/bin/spec-lint.mjs tests/fixtures/tracker-plan.md exits 0
  QA: Happy path: the grammar suite reads eight tasks from the fixture. Failure path: a fixture whose gap row lost its reason fails the grammar suite.
  Executor: builder
  Closes: GAP-1
  Reads the fixture, never a live spec.
- [ ] 2. Parse the plan once
  Files: extensions/specgrammar.ts, extensions/work/index.ts
  Change: Make the import at extensions/work/index.ts:28 pull the one parser and keep the task wrapper thin.
  References: extensions/specgrammar.ts:103-149, extensions/work/index.ts:28
  Acceptance: npm run typecheck exits 0
  QA: Happy path: the grammar suite asserts waves, detail keys, and line numbers. Failure path: a wave task without an Acceptance line is reported at its own row.
  Executor: builder
  Closes: GAP-2
  Reads the fixture, never a live spec.
- [ ] 3. Render the tracker
  Change: Render the parsed waves and tasks as a tracker page.
  Acceptance: npm run -w site build exits 0
  - Files: site/src/pages/tracker.astro
  - References: site/src/pages/tracker.astro, site/AGENTS.md
  - QA: Happy path: the tracker page lists both waves at localhost:3000/tracker. Failure path: a missing fixture renders an empty tracker, never a throw.
  - Executor: builder
  - Closes: GAP-3
  - Reads the fixture, never a live spec.

### Wave 2 — Sync execution state

- [x] 4. Sync checkbox state
  Files: extensions/work/index.ts
  Change: Project checkbox state onto the tracker rows.
  References: extensions/work/index.ts:121-159
  Acceptance: node --experimental-strip-types --import ./tests/resolve-ts-hook.mjs --test tests/work.test.mjs exits 0
  QA: Happy path: a checked row renders as done. Failure path: an indented checkbox row changes nothing.
  Executor: builder
  Closes: GAP-4
  Reads the fixture, never a live spec.
- [~] 5. Surface gap reasons
  blocked by: fixture gap
  Files: extensions/work/index.ts
  Change: Show the `blocked by:` reason beside a gap row.
  References: extensions/work/index.ts:121-159
  Acceptance: the grammar suite reads detail["blocked by"] on the gap row
  QA: Happy path: the gap row shows its reason. Failure path: a gap row without a reason shows the recorded no-reason line.
  Executor: builder
  Closes: GAP-5
  Reads the fixture, never a live spec.

### Final verification wave

- [ ] F1. Plan-compliance review
- [ ] F2. Stopping-condition QA
- [ ] F3. Ideal-state fidelity
