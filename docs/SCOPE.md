# Scope

torus is the harness layer over the pinned [pi](https://github.com/earendil-works/pi) engine: roster, delegation, the terminal interface, and memory. This page states what this repository accepts, so issue triage holds every request against the same bar.

## The bar

A request is in scope when both hold:

- It changes how a session delegates, observes, remembers, or is configured.
- It needs no change to the engine's own source. The engine is a pinned, replaceable dependency, so engine features go upstream.

## Out of scope

- Engine features: new engine tools, model providers, and terminal fundamentals belong in pi. torus pins and composes them.
- npm distribution: the `torus` name on the npm registry belongs to an unrelated project. Releases ship as binaries, a container image, and a pi package.

## Unclear requests

A request that fails the bar on first reading gets one round of questions under the `needs-info` label. A rejection closes as `wontfix` and records the concept under `docs/out-of-scope/`.
