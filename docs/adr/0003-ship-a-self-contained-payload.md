# Ship a self-contained payload of extensions, agents, and skills

A binary or image embeds one payload: the `extensions/`, `agents/`, and `skills/` directories with their dependency tree installed at build time, the pinned engine included. First launch extracts it into the runtime directory and installs nothing. An install on the user's machine, the earlier default and now the `TORUS_BOOTSTRAP=network` opt-in, needs the network and resolves against whatever the registry serves.

## Considered Options

- **A tree packed at build time** (chosen): every consumer runs the tree the build resolved, and the build fails loudly when the registry is unreachable.
- **An `npm install` on first launch**: the default in earlier builds, demoted to the `TORUS_BOOTSTRAP=network` opt-in because it needs the network on first run and, without a matching payload lock, re-resolves on user machines.
- **Shipping the whole repository**: rejected; the engine loads only those three directories, and the rest would be dead weight in every artifact.

## Consequences

A new extension, agent, or skill reaches users only by living in one of the three directories. The container test suite guards the baked payload wiring, per [docs/internals.md](../contrib/internals.md).
