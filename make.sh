#!/usr/bin/env bash
# torus developer bootstrap. Subcommand-based; grow it as needed.
# Run npmrc yourself: a human creates .npmrc.
# Decision record: docs/adr/0006-keep-npmrc-out-of-agent-reach.md
set -euo pipefail

cd "$(dirname "$0")"

cmd="${1:-help}"

case "$cmd" in
	typecheck)
		npx tsc --noEmit
		;;
	lint)
		npm run lint
		;;
	test)
		npm test
		;;
	smoke)
		timeout 60 node runtime/bin/torus.mjs --list-models >/dev/null
		echo "smoke: keyless load ok"
		;;
	build)
		./scripts/build-binary.sh "${2:-}" ${3:+--target "$3"}
		;;
	image)
		BUN_VERSION="$(awk '$1=="bun"{print $2}' .tool-versions)"
		docker build --build-arg BUN_VERSION="$BUN_VERSION" -t "${2:-torus:dev}" .
		;;
	image-test)
		TORUS_CONTAINER_TESTS=1 TORUS_IMAGE="${2:-torus:dev}" node --experimental-strip-types --import ./tests/resolve-ts-hook.mjs --test tests/container.test.mjs
		;;
	harness)
		version="$(node -p "require('./package.json').version")"
		docker build -f adapters/kagent/Dockerfile adapters/kagent --build-arg TORUS_IMAGE="${TORUS_IMAGE:-ghcr.io/tankdonut/torus:$version}" -t "${2:-torus-kagent:dev}"
		;;
	harness-test)
		cd adapters/kagent && go vet ./... && go test ./...
		;;
	harness-image)
		# Resolve an immutable reference to a published harness image tag for
		# the chart's kagent.harness.image. buildx reports the multi-arch index
		# digest; podman's docker emulation reports the pulled platform's
		# manifest digest, which pins that platform.
		tag="${2:-$(node -p "require('./package.json').version")}"
		ref="ghcr.io/tankdonut/torus-kagent:$tag"
		if ! docker pull "$ref" >/dev/null 2>&1; then
			echo "make.sh: ghcr.io/tankdonut/torus-kagent:$tag is not published (docker pull failed)" >&2
			exit 1
		fi
		# podman's docker emulation answers `docker buildx version` but not
		# `imagetools inspect --format`, and it prints a banner on stdout for
		# both, so the tool probe cannot be trusted and neither output is
		# clean: take the last digest-looking line from whichever source ran.
		digest="$(docker buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}' 2>/dev/null || true)"
		digest="$(printf '%s' "$digest" | grep -o 'sha256:[0-9a-f]\{64\}' | tail -1 || true)"
		if [ -z "$digest" ]; then
			digest="$(docker image inspect --format '{{.Digest}}' "$ref" || true)"
			digest="$(printf '%s' "$digest" | grep -o 'sha256:[0-9a-f]\{64\}' | tail -1 || true)"
		fi
		echo "$ref@$digest"
		;;
	link)
		npm link
		which torus || true
		;;
	check)
		./make.sh typecheck
		./make.sh lint
		./make.sh test
		./make.sh smoke
		echo "check: all green"
		;;
	dev-gate)
		npm ci
		./make.sh check
		./make.sh build
		./make.sh harness-test
		helm lint --strict --quiet deploy/helm/torus
		node --experimental-strip-types --import ./tests/resolve-ts-hook.mjs --test tests/helm-chart.test.mjs
		npm run site:build
		echo "dev-gate: all green"
		;;
	npmrc)
		if [[ -f .npmrc ]]; then
			echo ".npmrc already exists:"
			cat .npmrc
			exit 0
		fi
		# before=null + min-release-age=0 clear the user-scope release-age
		# filters at project scope (npm precedence: project .npmrc > user
		# .npmrc). "null" is not a valid min-release-age duration — npm leaves
		# the cooldown active — so 0 disables it explicitly. legacy-peer-deps
		# matches how the repo installs while pi-lsp-client declares wildcard
		# peers on host-bundled packages. Decision record:
		# docs/adr/0006-keep-npmrc-out-of-agent-reach.md
		printf 'before=null\nmin-release-age=0\nlegacy-peer-deps=true\n' > .npmrc
		echo "created .npmrc:"
		cat .npmrc
		;;
	help)
		cat <<'EOF'
usage: ./make.sh <command>

commands:
  npmrc     create the dev-only project .npmrc (never ships in the payload; clears before/min-release-age filters, sets legacy-peer-deps)
  typecheck tsc --noEmit
  lint      biome check (lint + format + import order)
  test      node test suite (tests/)
  smoke     keyless engine load through the launcher
  build     build the single-file binary (scripts/build-binary.sh [dist-dir] [--target t])
  image     build the container image from Dockerfile (pins from .tool-versions)
  image-test run the container test suite (TORUS_IMAGE=<tag> to override)
  harness   build the kagent harness image from the torus image (TORUS_IMAGE=<ref> to override)
  harness-test run the Go vet and tests of adapters/kagent
  harness-image print ghcr.io/tankdonut/torus-kagent@<digest> for a published tag ([tag], default: the package.json version)
  link      npm link the torus bin
  check     typecheck + lint + test + smoke
  help      show this help
EOF
		;;
	*)
		echo "make.sh: unknown command '$1' (see ./make.sh help)" >&2
		exit 1
		;;
esac
