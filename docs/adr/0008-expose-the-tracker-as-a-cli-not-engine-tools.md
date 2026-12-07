# Expose the tracker as one CLI, not engine tools

Every tracker write goes through one command-line tool that the skills invoke under plain node from any directory; no tracker capability is an engine tool. Engine tools are loaded by every spawned engine, so an interactive-only surface would tax each child session for writes it rarely makes. The skills also run under any agent that can run node, whatever engine it has.

## Considered Options

- **A CLI the skills invoke** (chosen): nothing grows what a spawned engine loads, and the same commands serve an interactive session, a second session, and a scheduled run.
- **Engine tools for publish, sync, frontier, and claim**: rejected for the load on every child session and for coupling the tracker to one engine's tool surface.

## Consequences

The CLI re-executes Node with type stripping on when it must, instead of shipping the test suites' resolve hook, as its header comment explains.
