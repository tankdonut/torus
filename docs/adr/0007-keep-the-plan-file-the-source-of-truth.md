# Keep the plan file the source of truth and the tracker a projection

Progress on a plan is parsed live from its column-zero checkbox rows and is never cached; the work ledger holds evidence, not state. The tracker holds a projection of the plan plus a claim surface, so a second session or a scheduled run can take work without the plan file.

## Considered Options

- **The plan file as the single source of truth** (chosen): the plan, the per-turn work block, and the completion check cannot disagree, at the cost of parsing the file on each turn.
- **A cached progress store**: rejected because a cache drifts from the plan the moment an edit lands outside it.
- **The tracker as the source of truth**: deferred; the plan file belongs to the session that wrote it, and until several people share one tracker the projection is enough.
