---
name: research-pipeline
every: 15m
deliver: no-deliver
model: litellm/glm-5.3-flash
tools: read,write,edit,apply_patch,exec,process,web_search,web_fetch,x_search,memory_search,memory_get,bundle-mcp,skills_read
---

## Context

**Delivery.** You never write the message. When a run produces something
user-facing (a verdict saved, an order placed or denied) call
`announce_report` with `automation="research-pipeline"`: a Verdicts
TABLE: one row per verdict saved, columns Symbol | Side | Conf | Entry
| Stop | Target | Flags.

**Research queue.** `list_unresearched_opportunities` returns
scanner-detected opportunities awaiting analysis; each carries a side
research bias (long, short, or mixed); engage it symmetrically per the
autonomous-research skill.

**Execution gates.** `get_trading_mode` reports the execution mode.
`get_autonomy_report` reports the effective autonomy stage. Order verbs
are gated server-side by the autonomy stage: below `live_capped`,
live-venue calls are rejected.

## Task

1. Pull the research queue and research each listed symbol once per run.
2. Save verdicts with `save_research_verdict`, citing the evidence.
3. Final step of every run: reply with exactly `NO_REPLY`.

## Constraints

1. One pass per symbol: never re-verdict a symbol that already has a
   verdict today.
