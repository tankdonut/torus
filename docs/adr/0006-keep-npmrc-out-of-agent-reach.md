# Keep .npmrc out of agent reach

`.npmrc` is agent-blocked by the `cc-safety-net` guard, by design, and a human creates it through `./make.sh npmrc` when a development install needs it. The file can clear the user-scope release-age filters, `before=null` with `min-release-age=0`, which hold back releases too fresh to trust. An agent that could write it could switch that protection off.

## Considered Options

- **A human-only `.npmrc`** (chosen): the release-age filters stay under the person's control, and the guard runs in parent sessions and delegated children alike.
- **An agent-writable `.npmrc`**: rejected; the convenience for automated installs does not outweigh a writable switch on a supply-chain protection.

## Consequences

The development `.npmrc` configures development installs only and never ships in the binary's payload, so installs made by the binary keep the user-scope filters.
