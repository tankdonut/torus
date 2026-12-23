# torus container image — multi-stage, pinned toolchain.
#
# build stage: compile the single-file bun binary from a source snapshot
# (COPY . . pruned by .dockerignore), then bake the payload
# tree + its npm dependencies (pinned pi engine included) into /out/torus.
#
# runtime stage: node-slim base (via mirror.gcr.io) plus the baked payload at
# /opt/torus — the
# launcher resolves TORUS_ROOT and boots without extracting to
# ~/.torus/runtime or npm-installing over the network — plus the tools the
# agent needs at runtime: tmux, bubblewrap, socat, git, ripgrep,
# notify-send, ast-grep (sg), a pinned typescript-language-server, the
# GitHub CLI gh, openssh-client, procps, jq and tini.

# BUN_VERSION has no default: ./make.sh image and CI resolve it from
# .tool-versions. Every other input is pinned in this file — the node base
# by manifest-list digest (tag tracks the .tool-versions nodejs pin), and
# ast-grep by release tag plus per-arch sha256.
# Base image comes from mirror.gcr.io (Google's pull-through mirror of Docker
# Official Images): anonymous pulls are not subject to Docker Hub's per-IP
# rate limits, which intermittently red CI on shared runner egress IPs.
# ./make.sh image builds against the same mirror.
ARG BUN_VERSION
ARG AST_GREP_VERSION=0.45.3
ARG AST_GREP_SHA256_X86_64=f8ac830881339d1edee6b2652f54798c0f4da5a827f2db38a08ee31117783ce8
ARG AST_GREP_SHA256_AARCH64=b39cfbc58da4b869a88b8a4bc57bd5deb0d24541e704cf7c257da7b53ec81c8f
# Hand-bump GH_VERSION and both GH_SHA256_* ARGs together; Renovate does not see them.
ARG GH_VERSION=2.106.1
ARG GH_SHA256_X86_64=1bbab1a7006c882dcfb729ea48dd592958b0a681b38da26692018f941955266d
ARG GH_SHA256_AARCH64=b661012cb007e5bb27ddc95946c1a4280d266f93af0c99cae7623b7480b72024

FROM mirror.gcr.io/library/node:26.15.0-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS build

# global ARGs only apply to FROM; re-declare to use inside the stage
ARG BUN_VERSION

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl xz-utils unzip \
    && rm -rf /var/lib/apt/lists/*

# scripts/build-binary.sh drives the compile with bun (installer needs unzip).
RUN curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}"
ENV PATH="/root/.bun/bin:${PATH}"

WORKDIR /build
COPY . .

# TARGETARCH is injected by buildx (CI); plain local builds leave it empty
# and the arch falls back to uname -m.
ARG TARGETARCH
RUN set -eux; \
    arch="${TARGETARCH:-$(uname -m)}"; \
    case "$arch" in \
        amd64|x86_64) BUN_TARGET="bun-linux-x64" ;; \
        arm64|aarch64) BUN_TARGET="bun-linux-arm64" ;; \
        *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    ./scripts/build-binary.sh dist/torus --target "$BUN_TARGET"

# Bake the payload tree and npm-ci its dependencies from the payload-native
# lock (pinned engine included) so the runtime image never bootstraps over
# the network and nothing floats at build time. The trailing pi --version
# fails the build if the engine did not land in the tree.
RUN set -eux; \
    node scripts/bake-payload.mjs /out/torus; \
    cd /out/torus; \
    npm ci --no-fund --no-audit --omit=dev --legacy-peer-deps; \
    node_modules/.bin/pi --version

FROM mirror.gcr.io/library/node:26.15.0-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

# tmux bubblewrap socat git ripgrep libnotify-bin ca-certificates: agent
# runtime deps. openssh-client procps jq: SSH remotes, process inspection,
# and shell-side JSON for the sessions that run in this image. tini: PID 1
# that reaps the grandchildren a session's process tree leaves behind.
# curl + unzip: to fetch/extract the pinned ast-grep and gh releases below.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        tmux bubblewrap socat git ripgrep libnotify-bin ca-certificates curl unzip \
        openssh-client procps jq tini \
    && rm -rf /var/lib/apt/lists/*

# ARGs do not cross stages — re-declare.
ARG TARGETARCH
ARG AST_GREP_VERSION
ARG AST_GREP_SHA256_X86_64
ARG AST_GREP_SHA256_AARCH64
ARG GH_VERSION
ARG GH_SHA256_X86_64
ARG GH_SHA256_AARCH64

# ast-grep publishes rust-triple zip assets per release tag (note: tags carry
# no "v" prefix). Resolve the exact asset URL from the GitHub API so a rename
# cannot silently miss the pin; the zip ships both `ast-grep` and a `sg`
# deprecation shim that execs it — install both. The zip is verified against
# the recorded sha256 for its triple before extraction.
RUN set -eux; \
    arch="${TARGETARCH:-$(uname -m)}"; \
    case "$arch" in \
        amd64|x86_64) SG_TRIPLE="x86_64-unknown-linux-gnu"; SG_SHA256="${AST_GREP_SHA256_X86_64}" ;; \
        arm64|aarch64) SG_TRIPLE="aarch64-unknown-linux-gnu"; SG_SHA256="${AST_GREP_SHA256_AARCH64}" ;; \
        *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    asset="$(curl -fsSL "https://api.github.com/repos/ast-grep/ast-grep/releases/tags/${AST_GREP_VERSION}" \
        | grep -oE 'https://[^" ]+/app-'"${SG_TRIPLE}"'\.zip"' \
        | tr -d '"' \
        | head -n 1)"; \
    [ -n "$asset" ]; \
    curl -fsSL "$asset" -o /tmp/sg.zip; \
    echo "${SG_SHA256}  /tmp/sg.zip" | sha256sum -c -; \
    unzip -j /tmp/sg.zip sg ast-grep -d /usr/local/bin; \
    chmod 755 /usr/local/bin/sg /usr/local/bin/ast-grep; \
    rm -f /tmp/sg.zip; \
    sg --version

# gh publishes tar.gz assets under stable names per release tag, so the
# download URL is deterministic and needs no API call. The tarball is
# verified against the recorded sha256 for its arch before extraction.
RUN set -eux; \
    arch="${TARGETARCH:-$(uname -m)}"; \
    case "$arch" in \
        amd64|x86_64) GH_ARCH="amd64"; GH_SHA256="${GH_SHA256_X86_64}" ;; \
        arm64|aarch64) GH_ARCH="arm64"; GH_SHA256="${GH_SHA256_AARCH64}" ;; \
        *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${GH_ARCH}.tar.gz" -o /tmp/gh.tar.gz; \
    echo "${GH_SHA256}  /tmp/gh.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/gh.tar.gz -C /tmp; \
    install -m 755 "/tmp/gh_${GH_VERSION}_linux_${GH_ARCH}/bin/gh" /usr/local/bin/gh; \
    rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_VERSION}_linux_${GH_ARCH}"; \
    gh --version

RUN npm i -g typescript-language-server@5.3.0 typescript@7.0.2

# node images ship a `node` user at UID 1000 — free the uid for torus so
# `id -u` in the container is 1000.
RUN userdel --remove node \
    && useradd --uid 1000 --create-home --shell /bin/bash torus \
    && mkdir -p /workspace && chown torus:torus /workspace

# gh auth setup-git's wiring, baked once: git's HTTPS authentication for
# github.com goes through `gh auth git-credential`, which honors GH_TOKEN,
# so one variable serves gh and git. No commit identity is set here on
# purpose: it belongs to whoever runs torus.
RUN git config --file /home/torus/.gitconfig credential.https://github.com.helper "" \
    && git config --file /home/torus/.gitconfig --add credential.https://github.com.helper "!gh auth git-credential" \
    && chown torus:torus /home/torus/.gitconfig

COPY --from=build --chown=torus:torus /build/dist/torus/bin/torus /usr/local/bin/torus

# Baked payload + node_modules; owned by torus so a degraded bootstrap
# (engine manually wiped, TORUS_ROOT overridden to a bad root) can still
# npm-install in place.
COPY --from=build --chown=torus:torus /out/torus /opt/torus

ENV TERM=xterm-256color
ENV LANG=C.UTF-8
ENV TORUS_ROOT=/opt/torus
WORKDIR /workspace
USER torus
# tini is PID 1: it reaps the grandchildren a session's process tree leaves
# behind. node as PID 1 does not (verified: ten orphans, ten zombies).
ENTRYPOINT ["tini", "--", "torus"]
