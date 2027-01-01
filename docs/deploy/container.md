# Container image

torus ships as a prebuilt multi-arch image (`linux/amd64` + `linux/arm64`) on GHCR: `ghcr.io/tankdonut/torus`, built by container CI. Each platform builds exactly once per run (amd64 on the test runner, arm64 on a native ARM runner) and pushes by digest. The multi-arch tags are assembled from those digests only after the container test suite has passed against the amd64 build. The build stage compiles the single-file bun launcher from a source snapshot and bakes the payload tree with its npm dependencies.

| Fact | Value |
| ------ | ------- |
| Payload | baked at `/opt/torus` (`TORUS_ROOT`) with npm deps and the pinned pi engine; containers boot offline |
| Base image | `.tool-versions`-pinned `node:*-slim`, pulled via `mirror.gcr.io` (avoids Docker Hub rate limits) |
| Runs as | non-root user `torus` (uid 1000), `WORKDIR /workspace`; a root start with `TORUS_RUN_UID` + `TORUS_RUN_GID` lands as that uid with a resolvable passwd entry: the entrypoint wrapper appends it (name `torus-run`, home from `HOME` else `/tmp/torus-home`) and drops to it via setpriv before tini |
| Env / entrypoint | `TERM=xterm-256color`, `LANG=C.UTF-8`; `ENTRYPOINT /usr/local/bin/torus-entrypoint.sh torus`: the wrapper pre-stages a root start, then execs `tini --` with the container command, so anything after the image name still reaches torus as argv; run a different command through the same pre-stage with `--entrypoint /usr/local/bin/torus-entrypoint.sh` |
| Tags | `latest` on merges to main; `X.Y.Z` and `X.Y` immutable on version tags |

## Quickstart

```sh
docker run --rm -it -v "$PWD:/workspace" ghcr.io/tankdonut/torus
```

Anything after the image name goes to torus as argv. The payload and its npm dependencies (the pinned pi engine included) are baked into the image at `/opt/torus`, and `TORUS_ROOT` points the launcher there. With the baked root in place, containers boot instantly, extract nothing, and need no network access. If `TORUS_ROOT` arrives unset or empty, the binary's embedded payload and dependency tree serve as the in-image fallback, extracted offline inside the container. `--list-models` works with no credentials:

```sh
docker run --rm ghcr.io/tankdonut/torus --list-models
```

## Provider auth

Keyless runs (CI, `--list-models`) stay clean; real agent use needs provider auth. Mount it read-only:

```sh
-v ~/.pi/agent/auth.json:/home/torus/.pi/agent/auth.json:ro
```

A container cannot finish a browser login, so an unattended Radius run authenticates with a service account key. Create the key on the Radius website and pass the variable through the environment; delegated children inherit it:

```sh
-e RADIUS_API_KEY
```

## GitHub auth

The image carries `gh` and a baked `~/.gitconfig` that sends `git`'s HTTPS authentication for github.com through `gh auth git-credential`. One variable covers both the `gh` commands and `git push`:

```sh
docker run --rm -it -e GH_TOKEN -v "$PWD:/workspace" ghcr.io/tankdonut/torus
```

`GH_TOKEN` takes precedence over stored credentials, so a container never needs `gh auth login`. Without a token, `git push` over HTTPS cannot authenticate. Without a terminal to prompt on, `git` fails with a credential error. Exporting `GIT_TERMINAL_PROMPT=0` gives the same failure with `terminal prompts disabled`. The tracker's GitHub backend needs `gh` at the floor the tracker extension defines (`extensions/tracker/github.ts`). The image pins a release above it. `torus /doctor` reports the installed version and the auth state under `github`.

Commits need an identity, and the image bakes none, because identity belongs to whoever runs torus. Pass it as environment variables:

```sh
-e GIT_AUTHOR_NAME -e GIT_COMMITTER_NAME -e GIT_AUTHOR_EMAIL -e GIT_COMMITTER_EMAIL
```

`/doctor` reports the identity a commit would carry under `git identity`. The image also ships `openssh-client`, so an SSH key mounted read-only at `/home/torus/.ssh` serves `git@github.com:` remotes.

## Sandboxing

Not supported inside the container. `TORUS_SANDBOX` (and `TORUS_SANDBOX_DEFAULT`) default to off and should stay off there. The container itself is the isolation boundary, and bwrap's nested user namespaces conflict with container-runtime policy on most hosts (verified: rootless podman, GitHub runners, and Ubuntu 24.04+ hosts with `apparmor_restrict_unprivileged_userns=1`). `torus /doctor` reports the live sandbox state. The image still ships bwrap + socat as part of the full-toolkit inventory below; they are not exercised in-container.

## Versions & updating

`.tool-versions` is the single source of truth for the node and bun versions. CI reads it (`setup-node` `node-version-file`, `setup-bun` `bun-version-file`); `./make.sh image` and the CI platform builds pass the bun pin as a build arg (the base image tag is digest-pinned in the Dockerfile and test-synced to the node pin here). Renovate's asdf updates move the container image versions with no separate bump.

Four pins are renovate blind spots and must be bumped by hand. The Dockerfile `ARG AST_GREP_VERSION` is one. `ARG GH_VERSION` and its two per-arch checksum `ARG`s move together and are the second. `ARG ASDF_VERSION` and its two checksum `ARG`s are the third. The global npm pins for `typescript-language-server`/`typescript` are the fourth. The asdf plugin commits in the plugin step are pinned beside them.

Local build and test mechanics and the GHCR first-publish note live in [docs/contrib/internals.md](../contrib/internals.md).

## What's inside

Full-toolkit flavor:

| Tool | Version / source |
| ------ | ------------------ |
| node + npm | pinned by `.tool-versions` (base image `node:<pin>-slim`) |
| torus payload + pi engine | baked at `/opt/torus` from the repo payload manifest (engine pin promoted from devDependencies), deps resolved through the baked payload lock; the payload ships no `.npmrc` |
| ast-grep (both the `sg` shim and `ast-grep`) | GitHub release pinned by the Dockerfile `ARG AST_GREP_VERSION` |
| gh (GitHub CLI) | GitHub release pinned by the Dockerfile `ARG GH_VERSION`, each arch's tarball verified against a recorded sha256 |
| typescript-language-server / typescript | global npm pins in the Dockerfile's `npm i -g` layer |
| tmux, bubblewrap, socat, git, ripgrep, notify-send (libnotify), openssh-client, procps, jq, tini (PID 1) | apt (distro packages) |
| git credential helper for github.com | baked `/home/torus/.gitconfig`: `gh auth git-credential` (the GitHub auth section) |
| asdf | GitHub release pinned by the Dockerfile `ARG ASDF_VERSION`, each arch's tarball verified against a recorded sha256 |
| go, bun, biome, helm | asdf installs seeded at build from this repository's `.tool-versions`, linked into `/usr/local/bin` |
| asdf plugin sources (nodejs, bun, golang, helm, biome) | git commits pinned in the Dockerfile's plugin step |
| bash, script, which | base image |
