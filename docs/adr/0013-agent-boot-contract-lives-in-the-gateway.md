# The agent boot contract lives in the gateway

torus gained a deployment gateway (`torus gateway`) that runs one deployed agent from a fail-closed agent spec. The boot contract it enforces (spec validation, content seeding, per-agent config resolution, deployment shape) is torus product code, shipped in the stock image; there is no separate base image for deployed agents.

The predecessor deployment (the OpenClaw-based `agent-base` image) put the whole boot pipeline in a side image: a Python entrypoint drove the OpenClaw CLI for every config write, channel registration, cron job, and model fallback, and downstream projects shipped only content. When torus became the deployed runtime, that pipeline had no target: every step drives an `openclaw` binary that no longer exists, so the contract could not be reused and its behavior had to be reimplemented somewhere.

## Considered Options

- **The boot contract as torus code, the stock image as the vehicle** (chosen): the loader, seeding, and reconcile are TS modules under `extensions/gateway/`, tested against ported contract fixtures; a deployment is the stock image plus content mounts, and the compose example is the reference deployment. The cost is that the contract now ships with torus releases instead of a side-image release train.
- **Keep `agent-base` and retarget it**: rejected; its entrypoint, spec loader, and cron reconciler are OpenClaw-CLI callers end to end, so "retargeting" means rewriting every module anyway while keeping a second repository and image.
- **A torus-specific base image (a fork of the side-image pattern)**: rejected; it splits the boot contract from the code that enforces it, adds a second publishing surface, and buys nothing the stock image plus mounts does not. The compose example proves the full path with the unpinned-image exception of a release tag.

## Consequences

- Deployments pin `ghcr.io/tankdonut/torus` to a release tag and mount content; a per-repo Dockerfile adds only runtime dependencies and `COPY` lines, preserving the side image's "no project writes boot code" invariant.
- The contract's executable assertions live in torus's test suite (ported from agent-base's contract fixtures), so parity is checked at CI time rather than at image-build time.
- The gateway scheduler is built beside serve's trigger machinery, not on it: serve triggers stay untouched for their existing callers, and the gateway needs directory-driven job files, cron expressions, and restart catch-up that serve's eight-trigger, minute-granularity loop cannot express. The tick/state/fire shape is re-shaped from serve's loop, not copied.
- Migrations from agent-base specs map declaratively (the retired heartbeat keys become a liveness automation job shipped as content; `automations.defaultTools` preserves the bounded job-tool default), documented in the gateway reference.
