# Commit the local tracker store as markdown

With the local backend, the tracker lives as markdown under `.torus/issues/` in the repository: one spec file and one ticket file per task, readable and editable by hand, and committed with the work. A store that lives only in one person's runtime directory is not shared. The tracker exists so that a second session or another person can take work from it.

## Considered Options

- **Committed markdown in the repository** (chosen): tickets travel with the repository's history and need no external service.
- **GitHub only**: rejected; a repository without a GitHub remote still needs tickets, and the backend stays selectable per repository.
- **Runtime-only state, never committed**: rejected because tickets would stay with one session's state directory and defeat the purpose.

## Consequences

`tracker.kind` selects the backend per repository or through `TORUS_TRACKER`, per [docs/configuration.md](../reference/configuration.md).
