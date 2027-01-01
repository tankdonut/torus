# Code conventions

This page holds torus's mechanical coding and testing rules, each stated with the failure mode that motivates it. Recurring failures wrote it: every rule traces to a bug or hang that shipped at least once. The docs writing rubric lives in [style.md](style.md); project-level conventions live in [AGENTS.md](../../AGENTS.md). Where a rule here overlaps an AGENTS.md convention, this page names the convention instead of restating it.

## Lock and retry loops need a hard failure bound

Every loop that waits on a lock or retries an operation carries a deadline and a bounded retry count. When the count runs out, the loop throws; it does not keep spinning.

Stale-takeover is a recovery path, not a bound. A takeover cannot fire while the loop has acquired nothing to take over. A lock `mkdir` spinning on ENOENT once hung a CLI forever: the parent directory was missing, so the loop never acquired the lock and never reached the takeover branch. The deadline and the bound are what turn that spin into an error a test can catch.

Test fixtures must plant the absence case: missing directories and files, not only wrong contents. Wrong contents exercise the parse and validate paths; only a missing-directory fixture reached the ENOENT path above and exposed the hang. When a rule in this page names an error path, confirm a fixture reaches it.

## Capture child stdout by teeing, not muting

A test harness that captures a child's stdout tees the stream instead of muting it: record the bytes and keep them flowing to the real reporter in the same pass.

A muted stream can swallow a queued `node:test` reporter event into the next test's capture window. The swallowed test then drops silently: the suite declares more tests than it counts, and nothing fails. Diagnose a suspected drop with the TAP reporter (`--test-reporter=tap`); its per-test lines show which event went missing.

## Tear down spawned engine processes in tests

`AgentSession.dispose()` does not close stdio MCP transports. The engine closes them on `session_shutdown` or on process exit. A test fixture that spawns the engine therefore SIGTERMs the spawned process group during teardown. Without that signal the transports keep the `node:test` event loop alive after the last test, and the suite hangs at exit.

The same rule covers non-engine fixtures: listeners, capture servers, and sockets a suite creates register in a module-level list the suite's `after()` closes unconditionally, before any env restore. A fixture a test closes only in its own `finally` keeps the event loop pending when an assertion throws before that `finally` runs, and the runner reports a hang instead of a failure.

## Ship an injected-message shape change with a cross-suite assertion grep

Text the engine injects into sessions (any `pi.sendUserMessage` payload: wake markers, delegation results, mesh from-headers, kick prompts) is asserted in every suite that exercises a consuming path, not only the suite that owns the producer. A producer-side change that updates only the owning suite's tests fails the consumer suites one per run; before running anything, grep `tests/` for the assertions over that text (`sent[0].text`, `injections`, capture `frames`) and update every hit with the change.

## Read-modify-write shared JSON state files

Any writer over a JSON state file that other features also write reads the file, changes only its own keys, and writes the result. A writer that rebuilds the file from scratch silently erases every key it does not know about. The erasure surfaces later, when another feature reads its section and finds it gone.

The precedent is the replace-one-section pattern in [extensions/config/loader.ts](../../extensions/config/loader.ts): the write replaces one section wholesale and every other section survives verbatim. Copy that shape for config sections and persisted stores.

## Cleanup passes prune only the namespace that owns the entries

A pass that deletes filesystem entries (orphan sweeps, retention walks) states its scope and asserts containment before every delete: the path it is about to remove must sit inside the directory the pass owns. A scope keyed to one namespace (a project, a worktree, a session) never prunes a shared directory.

The failure mode is cross-namespace damage from a partial view. The mesh's orphan-socket sweep built its known-set from one project's registry but scanned the host-level socket directory every project shares, so starting a session in any project deleted the live sockets of every other project. The fix retired the orphan pass: a dead entry's recorded path is removed only when a path-relative containment check places it inside the owning directory (`extensions/mesh/state.ts`). The bug passed three spec-gate rounds and four task verifications; an adversarial lens reproduced it only when it read the sweep against its own directory scopes.

## Run benchmark comparisons on a quiet machine

`npm run bench:overhead` and `npm run bench:startup` run serially on a machine with no competing load. A baseline measured while other lanes saturate the machine measures the load, not the change. This is the instrument AGENTS.md's delegation-overhead rule requires for before/after comparisons, so a noisy run poisons the comparison the PR needs.
