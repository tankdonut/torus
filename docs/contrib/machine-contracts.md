# Machine contracts for the planning loop

External drivers can steer a torus planning loop without reading extension source: every stage emits a signal a script can consume. This page (docs/contrib/machine-contracts.md) inventories one signal per stage of the initiative, plan, gate, and execute loop, plus the two verdict surfaces (lens review and delegation runs). Paths use the spelling the runtime exports: `$TORUS_STATE_DIR` for this project's state root, and `TORUS_HOME` (default `~/.torus`) for user-level state; both are defined in [docs/reference/configuration.md](../reference/configuration.md).

## Stage signals

| Stage | Machine signal | How a driver consumes it |
| --- | --- | --- |
| Initiative | `node skills/torus-initiative/bin/initiative-lint.mjs <file>` | Exit 0 clean (`ok <path>`), exit 1 violations (`<path>:<line>: <message>`), exit 2 usage. |
| Plan | `node skills/torus-spec/bin/spec-lint.mjs <file>` | Same exit shape and output lines as initiative lint. |
| Gate | `$TORUS_STATE_DIR/plans/gates/<stem>.gate.md` | Grep for `GATE PASS` or `GATE BLOCKED`; the file is absent on skipped gates. |
| Execute | `$TORUS_STATE_DIR/work/<slug>.json` and `$TORUS_STATE_DIR/work/<slug>.ledger.jsonl` | Read `status` flipping to `"complete"`, and parse the JSONL ledger rows by their `event` field (`start`, `task-done`, `verified`, `blocked`, `wave-gate`, `note`, `converge`, `complete`). |
| Lens | `verified` ledger rows (bound runs) or the final answer (unbound runs) | Bound runs carry optional `lens` (string), `verdict` (`OKAY` or `REJECT`), and `round` (number) fields; unbound runs end the final answer with a `VERDICT: <OKAY\|REJECT>` line to grep. |
| Delegation | `~/.torus/runs/<id>.json` beacons, serve `POST /run` (`wait: true`), wake-marker details | Beacons carry optional `exitCode`, `error`, and `noProgress` fields; the settled 200 response carries `verdict: {ok, exitCode, turns, stopped, error, noProgress}`; wake details carry the same keys when present. |

The plan stage adds a second signal at bind time: `work_start` refuses to bind a spec that fails the lint, before the approval gate, with `REFUSED — spec lint: …` naming up to 5 violations (`… + N more` past the cap). `assumeApproved` bypasses the approval gate only, so a spec the lint rejects stays unbound under every flag.

This page inventories signals only; how stages compose into a full loop lives in the spec skill ([skills/torus-spec/SKILL.md](../../skills/torus-spec/SKILL.md)). The tools behind each signal are documented in [docs/reference/extensions.md](../reference/extensions.md).

## Backward compatibility

The new fields are fold-ins, not format changes. Delegation beacons load cleanly with `exitCode`, `error`, or `noProgress` absent, and JSON output drops keys that are unset. Ledger rows written before lens typing, including hand-written rows, read fine without `lens`, `verdict`, or `round`. Specs written before the spec lint existed may fail a re-bind with `REFUSED — spec lint: …`; the loud refusal is intended, because a spec the grammar cannot parse has no reliable machine contract.
