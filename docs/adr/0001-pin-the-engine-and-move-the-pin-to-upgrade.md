# Pin the engine and upgrade it only by moving the pin

torus runs on one engine version, pinned exactly in `package.json` and shipped inside every binary and image. A pin that breaks is not patched in place. A release moves the pin, because the payload's content hash and the first-launch extraction are keyed on it.

## Considered Options

- **One exact pin, moved by a release** (chosen): every consumer runs the same engine tree, and a bad pin is corrected once for everyone.
- **A version range**: rejected because the payload hash, the container image, and the first-run extraction need one identical dependency tree, not one that drifts with each install.

## Consequences

An engine bump lands as a `feat(deps):` subject with the environment audit and the MCP audit before merge, per [docs/release-workflow.md](../contrib/release-workflow.md). `TORUS_PI_BIN` overrides the binary path for development without touching the pin.
