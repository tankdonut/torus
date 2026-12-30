# Machine contracts for the planning loop

External drivers can steer a torus planning loop without reading extension source: every stage emits a signal a script can consume. This page (docs/contrib/machine-contracts.md) inventories one signal per stage of the initiative, plan, gate, and execute loop, plus the two verdict surfaces (lens review and delegation runs). Paths use the spelling the runtime exports: `$TORUS_STATE_DIR` for this project's state root, and `TORUS_HOME` (default `~/.torus`) for user-level state; both are defined in [docs/reference/configuration.md](../reference/configuration.md).

## Stage signals

| Stage | Machine signal | How a driver consumes it |
| --- | --- | --- |
| Initiative | `node skills/torus-initiative/bin/initiative-lint.mjs <file>` | Exit 0 clean (`ok <path>`), exit 1 violations (`<path>:<line>: <message>`), exit 2 usage. |
| Plan | `node skills/torus-spec/bin/spec-lint.mjs <file>` | Same exit shape and output lines as initiative lint. |
| Gate | `$TORUS_STATE_DIR/plans/gates/<stem>.verdict.log` (record) and `$TORUS_STATE_DIR/plans/gates/<stem>.gate.md` (report) | The record is the primary signal: read the last `<torus:verdict value="PASS\|BLOCKED" ts="..."/>` marker, appended by the conductor's torus_verdict call; the record is removed at each gate retry, so it only ever holds this run's verdict, and it is absent until that call lands. One exception: after the child exits, a grace window resolves the stage from the record's marker alone, without the report-freshness cross-check, because a conductor that stopped between recording the verdict and writing the report must not deadlock the stage; a fresh report still resolves normally within that window. The report is the evidence artifact and the fallback: when the record carries no marker, grep the report for `GATE PASS` or `GATE BLOCKED`; the report is absent on skipped gates. |
| Execute | `$TORUS_STATE_DIR/work/<slug>.json` and `$TORUS_STATE_DIR/work/<slug>.ledger.jsonl` | Read `status` flipping to `"complete"`, and parse the JSONL ledger rows by their `event` field (`start`, `task-done`, `verified`, `blocked`, `wave-gate`, `note`, `converge`, `complete`). |
| Lens | `verified` ledger rows (bound runs) or the final answer (unbound runs) | Ledger rows are the primary signal: bound runs carry optional `lens` (string), `verdict` (`OKAY` or `REJECT`), and `round` (number) fields. The stdout grep is the last-resort degraded mode: when the ledger carries no typed rows, grep the final answer for the `VERDICT: <OKAY\|REJECT>` line. |
| Delegation | `~/.torus/runs/<id>.json` beacons, serve `POST /run` (`wait: true`), wake-marker details | Beacons carry optional `exitCode`, `error`, and `noProgress` fields; the settled 200 response carries `verdict: {ok, exitCode, turns, stopped, error, noProgress}`; wake details carry the same keys when present. |

The plan stage adds a second signal at bind time: `work_start` refuses to bind a spec that fails the lint, before the approval gate, with `REFUSED — spec lint: …` naming up to 5 violations (`… + N more` past the cap). `assumeApproved` bypasses the approval gate only, so a spec the lint rejects stays unbound under every flag.

This page inventories signals only; how stages compose into a full loop lives in the spec skill ([skills/torus-spec/SKILL.md](../../skills/torus-spec/SKILL.md)). The tools behind each signal are documented in [docs/reference/extensions.md](../reference/extensions.md).

## Backward compatibility

The new fields are fold-ins, not format changes. Delegation beacons load cleanly with `exitCode`, `error`, or `noProgress` absent, and JSON output drops keys that are unset. Ledger rows written before lens typing, including hand-written rows, read fine without `lens`, `verdict`, or `round`. Specs written before the spec lint existed may fail a re-bind with `REFUSED — spec lint: …`; the loud refusal is intended, because a spec the grammar cannot parse has no reliable machine contract. The gate's recorded verdict is a fold-in too: a conductor without the torus_verdict tool writes no verdict record, and the report's ending line still resolves the gate, so existing consumers keep working unchanged.
