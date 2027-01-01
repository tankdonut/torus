# torus container image — multi-stage, pinned toolchain.
#
# build stage: compile the single-file bun binary from a source snapshot
# (COPY . . pruned by .dockerignore), then bake the payload
# tree + its npm dependencies (pinned pi engine included) into /out/torus.
#
# runtime stage: node-slim base (via mirror.gcr.io) plus the baked payload at
# /opt/torus —
# torus on PATH is the launcher source run under node (symlinked below):
# with TORUS_ROOT set it boots without extracting to ~/.torus/runtime or
# npm-installing over the network, and subcommand modules import as real
# files, so Node resolves payload dependencies the compiled bundle never
# could. The bun-compiled binary ships beside it as torus-bun, the
# embedded-tree fallback. Runtime tools: tmux, bubblewrap, socat, git,
# ripgrep, notify-send, ast-grep (sg), a pinned typescript-language-server,
# the GitHub CLI gh, openssh-client, procps, jq and tini.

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
ARG ASDF_VERSION=0.20.2
ARG ASDF_SHA256_X86_64=6d45e6fab12f50a259b5643adf06a2e77af30a87300b4402440eda09af467a6d
ARG ASDF_SHA256_AARCH64=356e135a608bdfba34038c1f18c4b82434d7b6d546e30dbf372c61baaa2f442c

FROM mirror.gcr.io/library/node:26.15.1-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build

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

FROM mirror.gcr.io/library/node:26.15.1-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

# tmux bubblewrap socat git ripgrep libnotify-bin ca-certificates: agent
# runtime deps. openssh-client procps jq: SSH remotes, process inspection,
# and shell-side JSON for the sessions that run in this image. tini: PID 1
# that reaps the grandchildren a session's process tree leaves behind.
# curl + unzip: to fetch/extract the pinned ast-grep and gh releases below.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        tmux bubblewrap socat git ripgrep libnotify-bin ca-certificates curl unzip \
        openssh-client procps jq gawk gnupg tini \
    && rm -rf /var/lib/apt/lists/*

# ARGs do not cross stages — re-declare.
ARG TARGETARCH
ARG AST_GREP_VERSION
ARG AST_GREP_SHA256_X86_64
ARG AST_GREP_SHA256_AARCH64
ARG GH_VERSION
ARG GH_SHA256_X86_64
ARG GH_SHA256_AARCH64
ARG ASDF_VERSION
ARG ASDF_SHA256_X86_64
ARG ASDF_SHA256_AARCH64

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

# asdf ships one static binary per arch under a deterministic release URL, so
# the download needs no API call. The tarball is verified against the recorded
# sha256 for its arch before the binary is installed.
RUN set -eux; \
    arch="${TARGETARCH:-$(uname -m)}"; \
    case "$arch" in \
        amd64|x86_64) ASDF_ARCH="amd64"; ASDF_SHA256="${ASDF_SHA256_X86_64}" ;; \
        arm64|aarch64) ASDF_ARCH="arm64"; ASDF_SHA256="${ASDF_SHA256_AARCH64}" ;; \
        *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/asdf-vm/asdf/releases/download/v${ASDF_VERSION}/asdf-v${ASDF_VERSION}-linux-${ASDF_ARCH}.tar.gz" -o /tmp/asdf.tar.gz; \
    echo "${ASDF_SHA256}  /tmp/asdf.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/asdf.tar.gz -C /tmp asdf; \
    install -m 755 /tmp/asdf /usr/local/bin/asdf; \
    rm -f /tmp/asdf /tmp/asdf.tar.gz; \
    asdf version

RUN npm i -g typescript-language-server@5.3.0 typescript@7.0.2

# node images ship a `node` user at UID 1000 — free the uid for torus so
# `id -u` in the container is 1000.
RUN userdel --remove node \
    && useradd --uid 1000 --create-home --shell /bin/bash torus \
    && mkdir -p /workspace /data && chown torus:torus /workspace /data

# gh auth setup-git's wiring, baked once: git's HTTPS authentication for
# github.com goes through `gh auth git-credential`, which honors GH_TOKEN,
# so one variable serves gh and git. No commit identity is set here on
# purpose: it belongs to whoever runs torus.
RUN git config --file /home/torus/.gitconfig credential.https://github.com.helper "" \
    && git config --file /home/torus/.gitconfig --add credential.https://github.com.helper "!gh auth git-credential" \
    && chown torus:torus /home/torus/.gitconfig

# The compiled binary is the embedded-tree fallback, not the PATH entry: a
# bun bundle's import.meta.url anchors at its virtual filesystem, so
# dynamically imported extension modules cannot resolve payload
# dependencies. PATH resolution goes through the node launcher below.
COPY --from=build --chown=torus:torus /build/dist/torus/bin/torus /usr/local/bin/torus-bun

# Baked payload + node_modules; owned by torus so a degraded bootstrap
# (engine manually wiped, TORUS_ROOT overridden to a bad root) can still
# npm-install in place.
COPY --from=build --chown=torus:torus /out/torus /opt/torus

# The launcher source beside the payload. With TORUS_ROOT=/opt/torus the
# node launcher resolves the payload without extraction; subcommand
# modules import from real paths, so payload dependencies resolve by the
# normal upward node_modules walk.
COPY --from=build --chown=torus:torus /build/runtime/bin/ /opt/torus/runtime/bin/

# asdf's config: plugins come from the table below by URL, never from the
# short-name repository, so neither a build nor a session fetches unpinned
# asdf plugin code.
USER torus
RUN printf 'disable_plugin_short_name_repository = yes\nplugin_repository_last_check_duration = never\n' > /home/torus/.asdfrc

# asdf plugin sources for the tools .tool-versions names, each pinned to a
# commit: `asdf plugin add` takes no ref, so `plugin update` pins. A URL makes
# the add skip the registry sync.
RUN set -eux; \
    asdf plugin add nodejs https://github.com/asdf-vm/asdf-nodejs.git && asdf plugin update nodejs 779c8dc84b3bdab38c2c80622d315c2c3267f74b; \
    asdf plugin add bun https://github.com/cometkim/asdf-bun.git && asdf plugin update bun 804d9603c473ea616fa078f851fa8380246e2c7a; \
    asdf plugin add golang https://github.com/asdf-community/asdf-golang.git && asdf plugin update golang a75b761963d8e6eda1a185c73476da8a75b8d300; \
    asdf plugin add helm https://github.com/Antiarchitect/asdf-helm.git && asdf plugin update helm 3a6dcbba19ca2a7c4bd7c43eb0e2a35736e6bce7; \
    asdf plugin add biome https://github.com/angellist/asdf-biome.git && asdf plugin update biome 7cbb9e0efb9dcb5b7788a44ba807e2fbd0b48bad; \
    asdf plugin list --urls --refs

# Seed: every toolchain .tool-versions names except nodejs, which the base
# image provides at the same pin. The file is copied, never restated, so a pin
# bump reaches the image with no Dockerfile edit. Each seeded executable is
# linked into a staging directory.
COPY .tool-versions /tmp/seed/.tool-versions
RUN set -eux; \
    mkdir -p /home/torus/seeded-bin; \
    for entry in $(awk '$1 != "nodejs" && $1 !~ /^#/ && NF { print $1 "=" $2 }' /tmp/seed/.tool-versions); do \
        plugin="${entry%%=*}"; version="${entry##*=}"; \
        asdf install "$plugin" "$version"; \
        install_dir="$(asdf where "$plugin" "$version")"; \
        for rel in $(ASDF_INSTALL_PATH="$install_dir" ASDF_INSTALL_VERSION="$version" \
            "$HOME/.asdf/plugins/$plugin/bin/list-bin-paths" 2>/dev/null || echo bin); do \
            [ -d "$install_dir/$rel" ] || continue; \
            for bin in "$install_dir/$rel"/*; do \
                [ -f "$bin" ] && [ -x "$bin" ] && ln -sf "$bin" "/home/torus/seeded-bin/$(basename "$bin")"; \
            done; \
        done; \
    done; \
    ls -l /home/torus/seeded-bin

# The seeded toolchains join the image's PATH through symlinks, so `docker run`
# and the docker-gated tests in CI have them with no session. No asdf shim directory joins a PATH.
USER root
RUN set -eux; \
    for bin in /home/torus/seeded-bin/*; do \
        target="$(readlink -f "$bin")"; ln -sfn "$target" "/usr/local/bin/$(basename "$bin")"; \
    done; \
    rm -rf /home/torus/seeded-bin /tmp/seed; \
    # The installs live under $HOME/.asdf; the symlinks must resolve for any
    # uid (bind-mounted checkouts are worked as the runner's uid), so the home
    # itself stays traversable. Nothing secret is baked under it.
    chmod 755 /home/torus; \
    su torus -c 'go version && bun --version && biome --version && helm version --short'
USER torus

# The image is a development box: a session satisfies the checkout's own
# .tool-versions. TORUS_TOOLCHAIN=0 turns that off for one session.
ENV TORUS_TOOLCHAIN=1

ENV TERM=xterm-256color
ENV LANG=C.UTF-8
ENV TORUS_ROOT=/opt/torus
# torus on PATH is the launcher source under node: type stripping is
# native on the base node and registerHooks is available, so subcommand
# boots work without re-exec. The build regenerates payload-assets.mjs
# with bun file-loader imports node cannot parse; the shipped copy is the
# empty stub — embedded-payload resolution is unreachable in an
# uncompiled launcher, and the stub keeps it node-parseable.
USER root
COPY runtime/bin/entrypoint.sh /usr/local/bin/torus-entrypoint.sh
RUN set -eux; \
    printf 'export const PAYLOAD_TREE = null;\nexport const payloadFiles = [];\n' \
        > /opt/torus/runtime/bin/payload-assets.mjs; \
    ln -s /opt/torus/runtime/bin/torus.mjs /usr/local/bin/torus; \
    chmod 0755 /usr/local/bin/torus-entrypoint.sh
USER torus
WORKDIR /workspace
USER torus
# Probes the gateway's /health route on the documented default port
# (4748). A container that overrides --port needs a matching override;
# non-gateway containers stay unhealthy since nothing serves the route.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:4748/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# The entrypoint wrapper pre-stages a root start (a declared TORUS_RUN_UID +
# TORUS_RUN_GID gets a passwd entry and a setpriv drop) and execs tini with
# the container command, so tini stays PID 1 reaping grandchildren. The
# default command is baked into the ENTRYPOINT — the Dockerfile carries no
# CMD — so bare `docker run` execs `tini -- torus` and appended arguments
# ride along as argv.
ENTRYPOINT ["/usr/local/bin/torus-entrypoint.sh", "torus"]
