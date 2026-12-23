# torus kagent harness image: the torus image plus one binary. tini comes
# with the torus image: the entrypoint below starts the adapter through it,
# and a container command replaces an entrypoint, so the chart's documented
# kagent.harness.command names tini as well.
#
# build stage: compile cmd/kagent-torus from this directory's Go module
# (cmd/ and internal/; *_test.go and testdata/ stay out via .dockerignore)
# into a static binary. The builder runs on the build host's platform and
# cross-compiles through GOARCH=$TARGETARCH, the platform arg buildx and
# podman set per target; a builder that leaves it empty gets a host-arch
# binary. The golang base is pinned by manifest-list digest so one tag serves
# every target architecture. No cache mounts, so podman's docker emulation
# builds it.
#
# Both base references are global ARGs, the scope every FROM line expands.
ARG BUILDPLATFORM
ARG TORUS_IMAGE
FROM --platform=$BUILDPLATFORM mirror.gcr.io/library/golang:1.27.5@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS builder
ARG TARGETARCH
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/ cmd/
COPY internal/ internal/
RUN CGO_ENABLED=0 GOARCH=${TARGETARCH} go build -trimpath -ldflags "-s -w" -o /kagent-torus ./cmd/kagent-torus

# runtime stage: TORUS_IMAGE names the base and has no default; ./make.sh
# harness passes it (the published torus image at the package.json version
# unless TORUS_IMAGE overrides the reference). The torus image ends at
# USER torus with no /data, so the harness data tree is prepared as root, the
# binary lands root-owned in /usr/local/bin, and the image returns to USER
# torus. Like the torus image it carries no labels; CI adds them.
FROM ${TORUS_IMAGE}
USER root
RUN mkdir -p /data/adapter /data/torus/sessions /data/workspace && chown -R 1000:1000 /data
COPY --from=builder /kagent-torus /usr/local/bin/kagent-torus
USER torus
WORKDIR /data
EXPOSE 80 8081
ENTRYPOINT ["tini", "--", "/usr/local/bin/kagent-torus"]
