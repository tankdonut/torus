# Name the work artifacts spec and task

The four-term work vocabulary collapses to two: a **spec** is the work specification wherever it lives (the file in session state and the issue that publishes it are one artifact), and a **task** is the unit of work wherever it lives (a checkbox row of the spec file, published as a task issue). "Plan" survives only as the activity of authoring a spec; "ticket" retires to the glossary's _Avoid_ lists. The old model spent two words per artifact to separate the working form from its publication, but the tracker projection never had two things to separate: the plan and the spec were already the same artifact by definition, and the tracker CLI already addressed tickets by task id.

## Considered Options

- **Collapse both pairs: plan→spec, ticket→task** (chosen): one word per artifact; publication is expressed by context ("spec issue", "task issue").
- **ticket→task only**: cheaper, but leaves the plan/spec pair speaking two names for one artifact, the exact overload the projection makes permanent.
- **Keep the four terms**: no churn, but every conversation pays a standing translation tax between speech ("the task on the board") and vocabulary ("the ticket for that task").

## Consequences

The rename touches public surfaces: the `Plan:` body prefix becomes `Spec:`, the default kind label `torus:ticket` becomes `torus:task`, and the skill names follow the artifact; the plans state directory keeps its engine-pinned name. Backends read both spellings of the prefix and both kind labels so repositories with issues published under the old vocabulary keep syncing; new writes use the new names only.
