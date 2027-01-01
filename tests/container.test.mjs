import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Static drift guards (always on, no docker) + docker-gated dynamic smokes for
// the torus container image and the kagent harness image built on top of it.
// Dynamic tests only run under `TORUS_CONTAINER_TESTS=1` (what
// ./make.sh image-test sets); they probe an already-built image and never
// build one. The harness cases are keyed on TORUS_KAGENT_IMAGE and skip
// while it is unset, so ./make.sh image-test (torus only) runs clean.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
const entrypointSh = readFileSync(path.join(root, "runtime", "bin", "entrypoint.sh"), "utf8");
const kagentDockerfile = readFileSync(path.join(root, "adapters", "kagent", "Dockerfile"), "utf8");
const toolVersions = readFileSync(path.join(root, ".tool-versions"), "utf8");
const dockerignore = readFileSync(path.join(root, ".dockerignore"), "utf8");
const ciWorkflow = readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");
const makeSh = readFileSync(path.join(root, "make.sh"), "utf8");
const chartReadme = readFileSync(path.join(root, "deploy", "helm", "torus", "README.md"), "utf8");
const chartValues = readFileSync(path.join(root, "deploy", "helm", "torus", "values.yaml"), "utf8");
const kubernetesDoc = readFileSync(path.join(root, "docs", "deploy", "kubernetes.md"), "utf8");

function dockerfileArg(name) {
	const match = dockerfile.match(new RegExp(`^ARG ${name}=(\\S+)$`, "m"));
	return match?.[1];
}

function toolPin(plugin) {
	const match = toolVersions.match(new RegExp(`^${plugin} (\\S+)$`, "m"));
	return match?.[1];
}

const nodePin = toolPin("nodejs");
const astGrepPin = dockerfileArg("AST_GREP_VERSION");
const ghPin = dockerfileArg("GH_VERSION");
const asdfPin = dockerfileArg("ASDF_VERSION");

test("container: bun version comes from .tool-versions; node base is a Dockerfile literal", () => {
	const bunPin = toolPin("bun");
	assert.ok(bunPin, ".tool-versions must contain a bun pin");
	assert.ok(
		/^ARG BUN_VERSION$/m.test(dockerfile),
		"Dockerfile must declare bare ARG BUN_VERSION — bun is pinned in .tool-versions, not defaulted",
	);
	assert.ok(
		makeSh.includes(`BUN_VERSION="$(awk '$1=="bun"{print $2}' .tool-versions)"`),
		"./make.sh image must resolve BUN_VERSION from .tool-versions (bun)",
	);
	assert.ok(
		makeSh.includes(`--build-arg BUN_VERSION="$BUN_VERSION"`),
		"./make.sh image must pass BUN_VERSION as a docker build-arg",
	);
	assert.ok(
		!/^ARG NODE_VERSION/m.test(dockerfile),
		"Dockerfile must not declare NODE_VERSION — the base is digest-pinned",
	);
	assert.ok(
		!makeSh.includes("NODE_VERSION"),
		"./make.sh must not pass NODE_VERSION — the base is digest-pinned",
	);
});

test("container: every FROM is digest-pinned at the .tool-versions nodejs version", () => {
	const froms = [...dockerfile.matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
	assert.ok(froms.length > 0, "no FROM lines found in Dockerfile");
	const digests = new Set();
	for (const image of froms) {
		const parsed = /^([^:@\s]+):([^:@\s]+)@sha256:([0-9a-f]{64})$/.exec(image);
		assert.ok(parsed, `FROM ${image} must be <repo>:<tag>@sha256:<digest>`);
		const [, repo, tag, digest] = parsed;
		assert.notEqual(tag.toLowerCase(), "latest", `FROM ${image} must not float on :latest`);
		assert.equal(
			repo,
			"mirror.gcr.io/library/node",
			`FROM ${image} must keep the mirror.gcr.io host`,
		);
		assert.equal(
			tag,
			`${nodePin}-slim`,
			`FROM tag must equal the .tool-versions nodejs pin (${nodePin}), only adding the -slim variant`,
		);
		digests.add(digest);
	}
	assert.equal(digests.size, 1, "both stages must build from the same digest");
});

test("container: ast-grep zip is checksum-verified before unzip", () => {
	for (const [name, triple] of [
		["AST_GREP_SHA256_X86_64", "x86_64-unknown-linux-gnu"],
		["AST_GREP_SHA256_AARCH64", "aarch64-unknown-linux-gnu"],
	]) {
		const recorded = dockerfileArg(name);
		assert.ok(recorded, `Dockerfile must record ARG ${name} — the ${triple} zip has no checksum`);
		assert.match(recorded, /^[0-9a-f]{64}$/, `${name} must be a sha256 hex constant`);
	}
	const verifyAt = dockerfile.indexOf("sha256sum -c -");
	const unzipAt = dockerfile.indexOf("unzip -j /tmp/sg.zip");
	assert.ok(
		verifyAt !== -1 && unzipAt !== -1 && verifyAt < unzipAt,
		"the ast-grep zip must pass sha256sum -c before unzip",
	);
	assert.ok(
		/\$\{AST_GREP_SHA256_X86_64\}/.test(dockerfile) &&
			/\$\{AST_GREP_SHA256_AARCH64\}/.test(dockerfile),
		"the verify step must compare against the recorded per-arch constants",
	);
});

test("container: runtime-stage apt install ships every agent runtime dep", () => {
	const froms = [...dockerfile.matchAll(/^FROM\s+\S+/gm)];
	const runtimeStage = dockerfile.slice(froms.at(-1).index);
	const lines = runtimeStage.split("\n");
	const start = lines.findIndex((line) => line.includes("apt-get install -y"));
	assert.ok(start !== -1, "runtime stage has no apt-get install line");
	let end = start + 1;
	while (end < lines.length && lines[end - 1].endsWith("\\")) end++;
	const aptText = lines.slice(start, end).join("\n");
	for (const pkg of [
		"tmux",
		"bubblewrap",
		"socat",
		"git",
		"ripgrep",
		"libnotify-bin",
		"ca-certificates",
		"openssh-client",
		"procps",
		"jq",
		"tini",
	]) {
		assert.ok(
			new RegExp(`\\b${pkg}\\b`).test(aptText),
			`runtime apt install is missing package: ${pkg}`,
		);
	}
});

test("container: Dockerfile keeps the wrapper entrypoint, non-root user, no CMD, no build-stage npmrc", () => {
	// The wrapper owns the root pre-stage; the default command is baked into
	// the ENTRYPOINT, so bare `docker run` execs `tini -- torus` through it
	// and appended arguments ride along as argv. No CMD line: the kagent
	// image inherits the base's entrypoint shape, never a default command.
	assert.ok(
		dockerfile.includes('ENTRYPOINT ["/usr/local/bin/torus-entrypoint.sh", "torus"]'),
		'Dockerfile must keep ENTRYPOINT ["/usr/local/bin/torus-entrypoint.sh", "torus"]',
	);
	assert.ok(
		dockerfile.includes("COPY runtime/bin/entrypoint.sh /usr/local/bin/torus-entrypoint.sh"),
		"the entrypoint wrapper must be baked at /usr/local/bin/torus-entrypoint.sh",
	);
	assert.ok(
		!dockerfile.includes("COPY --chmod"),
		"the wrapper's executable bit must come from a plain RUN chmod 0755 — COPY --chmod is BuildKit-only and the plain docker build path must keep working",
	);
	const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf("FROM "));
	assert.ok(
		runtimeStage.includes("chmod 0755 /usr/local/bin/torus-entrypoint.sh"),
		"the runtime stage must chmod 0755 the baked entrypoint wrapper",
	);
	assert.ok(/^USER torus$/m.test(dockerfile), "Dockerfile must set USER torus");
	assert.ok(
		!/^CMD/m.test(dockerfile),
		"the Dockerfile must carry no CMD line — the default command lives in the ENTRYPOINT",
	);
	assert.ok(
		!dockerfile.includes("./make.sh npmrc"),
		"the build stage must not generate a .npmrc — the payload ships none and its npm ci passes --legacy-peer-deps explicitly",
	);
	// The wrapper reads the declared-uid pair (set-ness via the \${VAR+x}
	// expansion, so empty values behave as set and non-numeric values surface
	// setpriv's failure). The gate is pinned verbatim: a guard reading only
	// one of the two variables would let a half-present pair fall through as
	// root instead of exiting nonzero.
	assert.ok(
		entrypointSh.includes(
			`if [ "\${TORUS_RUN_UID+x}" = "x" ] || [ "\${TORUS_RUN_GID+x}" = "x" ]; then`,
		),
		"the guard gate must test both TORUS_RUN_UID and TORUS_RUN_GID — either side alone is a half-present pair and must take the failure path, never fall through",
	);
	assert.ok(
		entrypointSh.includes(`home="\${HOME:-/tmp/torus-home}"`),
		"the passwd entry's home must come from the caller's HOME, else /tmp/torus-home",
	);
	assert.ok(
		entrypointSh.includes("torus-run:x:%s:%s::%s:/bin/bash"),
		"the passwd entry must carry the torus-run name, the declared uid/gid, an empty GECOS, and the /bin/bash shell",
	);
	assert.ok(
		entrypointSh.includes(
			'exec setpriv --reuid "$TORUS_RUN_UID" --regid "$TORUS_RUN_GID" --clear-groups tini -- "$@"',
		),
		"a declared root start must drop privileges via setpriv and exec into tini (tini stays PID 1)",
	);
	// Root without the pair keeps today's shape (tini as root, caller-owned
	// drop); every other identity execs tini directly.
	assert.ok(
		entrypointSh.includes('exec tini -- "$@"'),
		"the no-pair and non-root paths must exec tini with the container command unchanged",
	);
	// A half-present pair exits nonzero naming the missing variable before any
	// launcher work (the passwd append and setpriv both live after the guard).
	for (const missing of ["TORUS_RUN_UID is missing", "TORUS_RUN_GID is missing"]) {
		assert.ok(
			entrypointSh.includes(missing),
			`a half-present pair must exit nonzero naming the missing variable (${missing})`,
		);
	}
	const guardAt = entrypointSh.indexOf("is missing");
	const appendAt = entrypointSh.indexOf(">> /etc/passwd");
	assert.ok(
		guardAt !== -1 && appendAt !== -1 && guardAt < appendAt,
		"the half-pair guard must sit before the passwd append — the failure path does no launcher work",
	);
});

test("container: the image runs the launcher under node with the compiled binary as fallback", () => {
	const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf("FROM "));
	assert.ok(
		runtimeStage.includes(
			"COPY --from=build --chown=torus:torus /build/dist/torus/bin/torus /usr/local/bin/torus-bun",
		),
		"the compiled binary must ship as /usr/local/bin/torus-bun — a bun bundle's virtual-filesystem anchor cannot resolve payload dependencies for dynamically imported extension modules",
	);
	assert.ok(
		runtimeStage.includes(
			"COPY --from=build --chown=torus:torus /build/runtime/bin/ /opt/torus/runtime/bin/",
		),
		"the runtime stage must ship the launcher source at /opt/torus/runtime/bin so node resolves subcommand modules as real files",
	);
	assert.ok(
		runtimeStage.includes("ln -s /opt/torus/runtime/bin/torus.mjs /usr/local/bin/torus"),
		"torus on PATH must be the node launcher — the symlink ships it under the entrypoint's documented name",
	);
	assert.ok(
		!dockerfile.includes("ln -s /opt/torus/node_modules /node_modules"),
		"the root /node_modules shim must stay retired — node resolution walks upward from real files and never needed it",
	);
});

test("container: gh tarball is checksum-verified before extraction", () => {
	for (const [name, arch] of [
		["GH_SHA256_X86_64", "amd64"],
		["GH_SHA256_AARCH64", "arm64"],
	]) {
		const recorded = dockerfileArg(name);
		assert.ok(recorded, `Dockerfile must record ARG ${name} — the ${arch} tarball has no checksum`);
		assert.match(recorded, /^[0-9a-f]{64}$/, `${name} must be a sha256 hex constant`);
	}
	// Slice from the gh case arm on: the ast-grep step's own verify and
	// extract lines sit before it and cannot satisfy this guard.
	const arm = /GH_SHA256="\$\{GH_SHA256_X86_64\}"/.exec(dockerfile);
	assert.ok(
		arm !== null,
		"Dockerfile must keep the gh x86_64 case arm, GH_SHA256 taken from the GH_SHA256_X86_64 ARG, on one line",
	);
	const step = dockerfile.slice(arm.index);
	const verifyAt = step.indexOf("sha256sum -c -");
	const extractAt = step.indexOf("tar -xzf /tmp/gh.tar.gz");
	assert.ok(
		verifyAt !== -1 && extractAt !== -1 && verifyAt < extractAt,
		"the gh tarball must pass sha256sum -c before tar -xzf",
	);
	assert.ok(
		/\$\{GH_SHA256_X86_64\}/.test(dockerfile) && /\$\{GH_SHA256_AARCH64\}/.test(dockerfile),
		"the gh verify step must compare against the recorded per-arch constants",
	);
	// The tarball comes from the release's deterministic URL, so no API
	// lookup decides which asset gets verified and extracted.
	const releaseUrl =
		/releases\/download\/v\$\{GH_VERSION\}\/gh_\$\{GH_VERSION\}_linux_\$\{GH_ARCH\}\.tar\.gz/;
	assert.ok(
		releaseUrl.test(step),
		"the gh tarball must come from the deterministic release URL for its version and arch",
	);
	assert.ok(
		!step.includes("api.github.com"),
		"the gh step must not resolve its asset through the GitHub API",
	);
});

test("container: asdf tarball is checksum-verified before install", () => {
	assert.ok(
		asdfPin,
		"Dockerfile must record ARG ASDF_VERSION — the asdf release tarball has no checksum",
	);
	for (const [name, arch] of [
		["ASDF_SHA256_X86_64", "amd64"],
		["ASDF_SHA256_AARCH64", "arm64"],
	]) {
		const recorded = dockerfileArg(name);
		assert.ok(recorded, `Dockerfile must record ARG ${name} — the ${arch} tarball has no checksum`);
		assert.match(recorded, /^[0-9a-f]{64}$/, `${name} must be a sha256 hex constant`);
	}
	// Slice from the asdf case arm on: the ast-grep and gh steps' own verify
	// lines sit before it and cannot satisfy this guard.
	const arm = /ASDF_SHA256="\$\{ASDF_SHA256_X86_64\}"/.exec(dockerfile);
	assert.ok(
		arm !== null,
		"Dockerfile must keep the asdf x86_64 case arm, ASDF_SHA256 taken from the ASDF_SHA256_X86_64 ARG, on one line",
	);
	const step = dockerfile.slice(arm.index);
	const verifyAt = step.indexOf("sha256sum -c -");
	const installAt = step.indexOf("install -m 755 /tmp/asdf");
	assert.ok(
		verifyAt !== -1 && installAt !== -1 && verifyAt < installAt,
		"the asdf tarball must pass sha256sum -c before install -m 755 /tmp/asdf",
	);
});

test("container: every .tool-versions plugin has a URL-pinned asdf plugin row", () => {
	const plugins = [...toolVersions.matchAll(/^([a-z][a-z0-9]*) (\S+)$/gm)].map((m) => m[1]);
	assert.ok(plugins.length > 0, ".tool-versions must name at least one plugin");
	for (const plugin of plugins) {
		assert.ok(
			new RegExp(`asdf plugin add ${plugin} https://github\\.com/\\S+\\.git`).test(dockerfile),
			`Dockerfile must add the asdf plugin ${plugin} from an https://github.com/ URL`,
		);
		assert.ok(
			new RegExp(`asdf plugin update ${plugin} [0-9a-f]{40}`).test(dockerfile),
			`Dockerfile must pin the asdf plugin ${plugin} to a 40-hex commit with plugin update`,
		);
	}
});

test("container: the seed step seeds the .tool-versions toolchains but nodejs, with no shims on PATH", () => {
	const seedAt = dockerfile.indexOf("COPY .tool-versions");
	assert.ok(
		seedAt !== -1,
		"the seed step must copy .tool-versions into the image, never restate its pins",
	);
	const seedStep = dockerfile.slice(seedAt);
	assert.ok(
		seedStep.includes(`awk '$1 != "nodejs"`),
		"the seed filter must exclude nodejs — the base image provides it at the same pin",
	);
	assert.ok(
		seedStep.includes('asdf install "$plugin" "$version"'),
		"the seed step must install every filtered toolchain with asdf install",
	);
	// The likeliest way a shim directory ever joins the image's PATH is an ENV
	// (or ARG) PATH line; continuations are folded first so one cannot hide
	// across lines.
	const folded = dockerfile.replace(/\\\r?\n\s*/g, " ");
	const pathLines = folded.split("\n").filter((line) => /(?:^|\s)PATH\s*=/.test(line));
	assert.ok(
		pathLines.length > 0,
		"the Dockerfile must set PATH somewhere (the guard is not vacuous)",
	);
	for (const line of pathLines) {
		assert.ok(!line.includes("shims"), `no PATH assignment may name asdf shims: ${line.trim()}`);
	}
	assert.ok(
		/^ENV TORUS_TOOLCHAIN=1$/m.test(dockerfile),
		"Dockerfile must bake ENV TORUS_TOOLCHAIN=1 so sessions started in the image seed on",
	);
});

test("container: the image bakes gh's credential wiring and no commit identity", () => {
	const froms = [...dockerfile.matchAll(/^FROM\s+\S+/gm)];
	const runtimeStage = dockerfile.slice(froms.at(-1).index);
	for (const wiring of [
		"credential.https://github.com.helper",
		"!gh auth git-credential",
		"ENV LANG=C.UTF-8",
	]) {
		assert.ok(runtimeStage.includes(wiring), `runtime stage must bake: ${wiring}`);
	}
	for (const key of ["user.name", "user.email"]) {
		assert.ok(!dockerfile.includes(key), `Dockerfile must not bake a commit identity (${key})`);
	}
	// The likeliest way an identity ever gets baked is an ENV (or ARG) block:
	// git reads GIT_AUTHOR_NAME, GIT_COMMITTER_EMAIL, EMAIL, and their kin
	// straight from the environment, so neither image may define one. The
	// match folds backslash continuations first (an identity may hide on a
	// continued line) and reads the instruction names case-insensitively.
	// Two shapes carry a variable: the modern `VAR=value` pairs, which may
	// sit anywhere on the instruction's lines, and the legacy space form,
	// where the variable is the first token after the instruction. What text
	// matching cannot reach — a COPYed gitconfig among it — the behavioral
	// probes below catch: a baked identity makes the bare `git var` run
	// exit 0.
	for (const [name, text] of [
		["Dockerfile", dockerfile],
		["adapters/kagent/Dockerfile", kagentDockerfile],
	]) {
		const folded = text.replace(/\\\r?\n\s*/g, " ");
		const equalsForm = /^(?:ENV|ARG)\s.*\b(?:GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)|EMAIL)=/im;
		const spaceForm = /^(?:ENV|ARG)\s+(?:GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)|EMAIL)\s/im;
		assert.ok(
			!equalsForm.test(folded) && !spaceForm.test(folded),
			`${name} must not set a commit identity through ENV or ARG`,
		);
		assert.ok(
			["ENV TERM=xterm-256color", "ARG BUN_VERSION"].every((line) => !equalsForm.test(line)),
			"the identity regex is too broad",
		);
	}
});

test("container: .dockerignore excludes .git, node_modules, dist", () => {
	const entries = new Set(dockerignore.split("\n").map((line) => line.trim()));
	for (const entry of [".git", "node_modules", "dist"]) {
		assert.ok(entries.has(entry), `.dockerignore must list ${entry}`);
	}
});

test("container: image bakes payload deps — no first-run npm bootstrap", () => {
	const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf("FROM "));
	assert.ok(
		runtimeStage.includes("COPY --from=build --chown=torus:torus /out/torus /opt/torus"),
		"runtime stage must ship the baked payload tree (node_modules incl. engine) at /opt/torus",
	);
	assert.ok(
		/^ENV TORUS_ROOT=\/opt\/torus$/m.test(dockerfile),
		"Dockerfile must set ENV TORUS_ROOT=/opt/torus so the launcher skips extraction + bootstrap",
	);
	const bakeAt = dockerfile.indexOf("scripts/bake-payload.mjs");
	const installAt = dockerfile.indexOf("npm ci --no-fund --no-audit --omit=dev --legacy-peer-deps");
	assert.ok(
		bakeAt !== -1 && installAt !== -1 && bakeAt < installAt,
		"build stage must bake the payload tree before npm ci into it",
	);
	// the bake installs with npm ci against the payload-native lock that
	// bake-payload.mjs writes next to the manifest, so the baked tree holds
	// exactly the lock's resolutions — nothing floats at build time
	const installCmd = dockerfile.slice(installAt, installAt + 120);
	assert.ok(
		installCmd.startsWith("npm ci "),
		"the bake must install with npm ci, not a floating npm install",
	);
	for (const flag of ["--no-fund", "--no-audit", "--omit=dev", "--legacy-peer-deps"]) {
		assert.ok(installCmd.includes(flag), `bake npm ci must keep ${flag}`);
	}
});

test("container: harness Dockerfile pins its builder, runs as torus, and keeps the kagent-torus entrypoint", () => {
	const builder = /^FROM --platform=\$BUILDPLATFORM (\S+) AS builder$/m.exec(kagentDockerfile);
	assert.ok(
		builder,
		"adapters/kagent/Dockerfile must open with FROM --platform=$BUILDPLATFORM <image> AS builder",
	);
	assert.match(
		builder[1],
		/^[^:@\s]+:[^:@\s]+@sha256:[0-9a-f]{64}$/,
		"the harness builder FROM must be <image>:<tag>@sha256:<digest> — the golang toolchain is digest-pinned, not floating",
	);
	const userInstructions = kagentDockerfile.match(/^USER \S+$/gm) ?? [];
	assert.equal(
		userInstructions.at(-1),
		"USER torus",
		"the harness image must end on USER torus (the last USER instruction) — it runs as non-root",
	);
	assert.ok(
		kagentDockerfile.includes('ENTRYPOINT ["tini", "--", "/usr/local/bin/kagent-torus"]'),
		'adapters/kagent/Dockerfile must keep ENTRYPOINT ["tini", "--", "/usr/local/bin/kagent-torus"]',
	);
	assert.ok(
		/^EXPOSE 80 8081$/m.test(kagentDockerfile),
		"adapters/kagent/Dockerfile must EXPOSE 80 8081",
	);
});

test("container: the chart documents the harness command through tini", () => {
	// A container command replaces the image's entrypoint, and tini is that
	// entrypoint's first word: a command that names only the adapter runs it
	// as PID 1, with nobody to reap zombies. The docs are what people copy.
	const command = '["tini", "--", "/usr/local/bin/kagent-torus"]';
	for (const [name, text] of [
		["deploy/helm/torus/README.md", chartReadme],
		["deploy/helm/torus/values.yaml", chartValues],
		["docs/deploy/kubernetes.md", kubernetesDoc],
	]) {
		assert.ok(text.includes(command), `${name} must document the harness command as ${command}`);
	}
});

test("container: PR validation and publishing are separate jobs with separate grants", () => {
	assert.ok(/^ {2}container-pr:$/m.test(ciWorkflow), "ci.yml must define a container-pr job");
	const prJob = ciWorkflow.slice(
		ciWorkflow.indexOf("  container-pr:"),
		ciWorkflow.indexOf("\n  container:\n"),
	);
	assert.ok(
		prJob.includes("github.ref != 'refs/heads/main'") &&
			prJob.includes("!startsWith(github.ref, 'refs/tags/v')"),
		"container-pr must run exactly on non-publish refs",
	);
	assert.ok(!prJob.includes("packages: write"), "container-pr must hold no registry write grant");
	assert.ok(!prJob.includes("docker/login-action"), "container-pr must never log in to a registry");
	assert.ok(prJob.includes("load: true"), "container-pr builds a locally loaded test image");
	assert.ok(
		prJob.includes("./make.sh image-test torus:ci"),
		"container-pr runs the full container suite",
	);
	assert.ok(
		/container:\n {4}if: github\.ref == 'refs\/heads\/main' \|\| startsWith\(github\.ref, 'refs\/tags\/v'\)/.test(
			ciWorkflow,
		),
		"the publish job must be gated to main/tags",
	);
	const buildxPins = ciWorkflow.match(/version: v\d+\.\d+\.\d+/g) ?? [];
	assert.ok(
		buildxPins.length >= 3,
		"every buildx setup must pin the version so multi-arch merges keep attestations",
	);
	assert.ok(
		new Set(buildxPins).size === 1,
		"all buildx setups must pin the same version so multi-arch merges keep attestations",
	);
	assert.ok(
		!ciWorkflow.includes("NODE_VERSION="),
		"no job may pass the retired NODE_VERSION build arg",
	);
});

test("container: the harness adapter has its own PR job on the same non-publish gate", () => {
	assert.ok(/^ {2}harness-pr:$/m.test(ciWorkflow), "ci.yml must define a harness-pr job");
	const harnessJob = ciWorkflow.slice(
		ciWorkflow.indexOf("  harness-pr:"),
		ciWorkflow.indexOf("\n  container:\n"),
	);
	assert.ok(
		harnessJob.includes("github.ref != 'refs/heads/main'") &&
			harnessJob.includes("!startsWith(github.ref, 'refs/tags/v')"),
		"harness-pr must run exactly on non-publish refs (not main, not a tag)",
	);
	assert.ok(
		!harnessJob.includes("packages: write"),
		"harness-pr must hold no registry write grant",
	);
	assert.ok(
		!harnessJob.includes("docker/login-action"),
		"harness-pr must never log in to a registry",
	);
	assert.ok(
		harnessJob.includes("go-version-file: adapters/kagent/go.mod"),
		"harness-pr must take its Go version from adapters/kagent/go.mod",
	);
	assert.ok(
		harnessJob.includes("./make.sh harness-test"),
		"harness-pr must run the Go vet and tests",
	);
	assert.ok(
		harnessJob.includes(
			"docker build -f adapters/kagent/Dockerfile adapters/kagent --target builder",
		),
		"harness-pr must compile the builder stage (the runtime stage needs the publish job's image reference)",
	);
});

test("container: ci.yml builds each platform once, tests the pushed digest, merges multi-arch after tests", () => {
	assert.ok(
		/^ {2}container:$/m.test(ciWorkflow),
		"ci.yml must define a container: job (2-space indent)",
	);
	// PR path: one loaded amd64 image feeds the suite — no registry push, no arm64.
	assert.ok(
		/platforms: linux\/amd64\n\s+load: true/.test(ciWorkflow),
		"PR test image must be built via buildx with load:true on linux/amd64",
	);
	assert.ok(
		ciWorkflow.includes("tags: torus:ci"),
		"loaded test image must be tagged torus:ci for image-test",
	);
	assert.ok(
		ciWorkflow.includes("./make.sh image-test torus:ci"),
		"container job must run the container suite via ./make.sh image-test torus:ci",
	);
	// Publish path: the build pushes unnamed by digest, and the suite runs
	// against that exact digest pulled back from the registry — the tested
	// image IS the published object. (Multi-output type=docker+push-by-digest
	// silently skips the push: docker/build-push-action#1318.)
	assert.ok(
		ciWorkflow.includes(
			"outputs: type=image,name=ghcr.io/tankdonut/torus,push-by-digest=true,push=true",
		),
		"amd64 publish build must push by digest (tagged only by container-publish, after tests)",
	);
	assert.ok(
		/docker pull "ghcr\.io\/tankdonut\/torus@\$\{\{ steps\.build\.outputs\.digest \}\}"/.test(
			ciWorkflow,
		),
		"test suite must run against the pulled-back pushed digest, not a rebuilt image",
	);
	assert.ok(
		(ciWorkflow.match(/provenance: mode=max/g) ?? []).length >= 2,
		"both platform builds must attach provenance attestations",
	);
	// arm64: separate native-runner job, gated to main/tags, pushes by digest.
	assert.ok(/^ {2}container-arm64:$/m.test(ciWorkflow), "ci.yml must define a container-arm64 job");
	const arm64Gate = /container-arm64:\n[\s\S]*?\n {4}if: ([^\n]+)/.exec(ciWorkflow)?.[1] ?? "";
	assert.ok(
		arm64Gate.includes("refs/heads/main") && arm64Gate.includes("refs/tags/v"),
		"arm64 build must be gated to main/tags only",
	);
	assert.ok(
		/container-arm64:[\s\S]*?runs-on: ubuntu-\d{2}\.\d{2}-arm/.test(ciWorkflow),
		"arm64 build must run on a native arm64 runner (no QEMU)",
	);
	assert.ok(ciWorkflow.includes("platforms: linux/arm64"), "arm64 job must build linux/arm64");
	// Merge: multi-arch tags assembled from the two digests, only after both
	// platform jobs (including the tested amd64 build) succeeded.
	assert.ok(
		/^ {2}container-publish:$/m.test(ciWorkflow),
		"ci.yml must define a container-publish job",
	);
	assert.ok(
		/container-publish:\n[\s\S]*?\n {4}needs: \[container, container-arm64\]/.test(ciWorkflow),
		"publish job must gate on both platform jobs",
	);
	assert.ok(
		ciWorkflow.includes("docker buildx imagetools create"),
		"multi-arch tags must be assembled via imagetools create",
	);
	assert.ok(
		ciWorkflow.includes("needs.container.outputs.amd64_digest") &&
			ciWorkflow.includes("needs.container-arm64.outputs.arm64_digest"),
		"merge must reference the digests pushed by the platform jobs",
	);
	assert.ok(
		ciWorkflow.includes("type=raw,value=latest,enable={{is_default_branch}}"),
		"latest must stay on the default branch (docs/deploy/container.md tag policy)",
	);
	assert.ok(
		/release:\n[\s\S]*?\n {4}needs: \[audit, lint-typecheck, smoke, build, container-publish, harness\]/.test(
			ciWorkflow,
		),
		"release must gate on container-publish, the harness image, and the dependency audit (transitively: tests + both platforms)",
	);
	// Cache: scopes split per arch so parallel platform builds never race the
	// same GHA cache record, while shared layers still cross-hit.
	assert.ok(
		ciWorkflow.includes("cache-to: type=gha,mode=max,scope=torus-amd64") &&
			ciWorkflow.includes("cache-to: type=gha,mode=max,scope=torus-arm64"),
		"each platform build must export its own GHA cache scope",
	);
	assert.ok(
		/cache-from:[^\n]*\n\s+type=gha,scope=torus-amd64\n\s+type=gha,scope=torus-arm64/.test(
			ciWorkflow,
		),
		"platform builds must read both GHA cache scopes",
	);
	for (const arg of ["BUN_VERSION"]) {
		assert.ok(
			ciWorkflow.includes(`${arg}=$(awk`),
			`container jobs must resolve ${arg} from .tool-versions for the build args`,
		);
		assert.ok(
			new RegExp(`build-args:[\\s\\S]*?${arg}=\\$\\{\\{ env\\.${arg} \\}}`).test(ciWorkflow),
			`platform builds must pass ${arg} build-arg (Dockerfile declares no default)`,
		);
	}
});

test("container: both amd64 jobs run the dev gate inside the image", () => {
	// The gate target carries the definition's six commands, in order.
	const start = makeSh.indexOf("\tdev-gate)");
	assert.ok(start !== -1, "make.sh must define a dev-gate target");
	const gate = makeSh.slice(start, makeSh.indexOf("\n\t;;", start));
	const commands = [
		"npm ci",
		"./make.sh check",
		"./make.sh build",
		"./make.sh harness-test",
		"helm lint --strict --quiet deploy/helm/torus",
		"node --experimental-strip-types --import ./tests/resolve-ts-hook.mjs --test tests/helm-chart.test.mjs",
		"npm run site:build",
	];
	let at = 0;
	for (const command of commands) {
		const found = gate.indexOf(command, at);
		assert.ok(found !== -1, `dev-gate must run ${command} (in definition order)`);
		at = found + command.length;
	}
	assert.ok(
		gate.includes('echo "dev-gate: all green"'),
		"dev-gate must end with its all-green echo",
	);
	// Each amd64 job (PR + main publish path) runs the gate inside the image
	// under test with the checkout bind-mounted at /workspace.
	const prJob = ciWorkflow.slice(
		ciWorkflow.indexOf("  container-pr:"),
		ciWorkflow.indexOf("\n  container:\n"),
	);
	const mainJob = ciWorkflow.slice(
		ciWorkflow.indexOf("\n  container:\n"),
		ciWorkflow.indexOf("\n  container-arm64:"),
	);
	for (const [name, job] of [
		["container-pr", prJob],
		["container", mainJob],
	]) {
		assert.ok(job.includes("Dev gate inside the image"), `${name} must run the dev gate step`);
		const suite = job.indexOf("Container test suite");
		const step = job.indexOf("Dev gate inside the image");
		assert.ok(
			suite !== -1 && step > suite,
			`${name} must run the dev gate after the container test suite`,
		);
		for (const fragment of [
			"./make.sh dev-gate",
			"--entrypoint /usr/local/bin/torus-entrypoint.sh",
			"--user 0",
			'-e TORUS_RUN_UID="$(id -u)"',
			'-e TORUS_RUN_GID="$(id -g)"',
			"-e HOME=/tmp/torus-home",
			"-e CI=1",
			"-e HUSKY=0",
			'-v "$GITHUB_WORKSPACE":/workspace',
			"-w /workspace",
			'bash -lc "./make.sh dev-gate"',
		]) {
			assert.ok(job.includes(fragment), `${name}'s dev gate step must carry ${fragment}`);
		}
		// The wrapper owns the pre-stage: the step no longer appends passwd
		// entries, setprivs, or bypasses the entrypoint with bash.
		for (const banned of [">> /etc/passwd", "setpriv", "--entrypoint bash"]) {
			assert.ok(
				!job.includes(banned),
				`${name}'s dev gate step must not carry ${banned} — the entrypoint wrapper owns the pre-stage`,
			);
		}
		assert.ok(
			/actions\/checkout@[^\n]*\n {8}with:\n {10}fetch-depth: 0/.test(job),
			`${name}'s checkout must fetch full history (the gate's site build needs it)`,
		);
	}
});

test("container: container-arm64 does not run the dev gate", () => {
	const arm64Job = ciWorkflow.slice(
		ciWorkflow.indexOf("\n  container-arm64:"),
		ciWorkflow.indexOf("\n  container-publish:\n"),
	);
	assert.ok(
		!arm64Job.includes("Dev gate inside the image"),
		"container-arm64 must not gain the dev gate step (amd64 jobs only)",
	);
});

const GATED = process.env.TORUS_CONTAINER_TESTS === "1";
const IMAGE = process.env.TORUS_IMAGE ?? "torus:dev";
test("container: the harness image publishes after the torus tags, tested amd64 first, multi-arch after", () => {
	const torusTagRef =
		/TORUS_IMAGE=ghcr\.io\/tankdonut\/torus:\$\{\{ steps\.torus\.outputs\.tag \}\}/;
	assert.ok(/^ {2}harness:$/m.test(ciWorkflow), "ci.yml must define a harness job");
	assert.ok(
		/harness:\n {4}if: github\.ref == 'refs\/heads\/main' \|\| startsWith\(github\.ref, 'refs\/tags\/v'\)\n {4}needs: \[container-publish\]/.test(
			ciWorkflow,
		),
		"harness must run on main/tags only and gate on container-publish (the torus tags must exist)",
	);
	const harnessJob = ciWorkflow.slice(
		ciWorkflow.indexOf("  harness:\n"),
		ciWorkflow.indexOf("\n  release:\n"),
	);
	assert.ok(
		harnessJob.includes("images: ghcr.io/tankdonut/torus-kagent"),
		"harness must publish ghcr.io/tankdonut/torus-kagent",
	);
	assert.ok(
		harnessJob.includes("type=raw,value=latest,enable={{is_default_branch}}") &&
			harnessJob.includes("type=semver,pattern={{version}}") &&
			harnessJob.includes("type=semver,pattern={{major}}.{{minor}}"),
		"harness must follow the torus image's tag rules (latest on main, X.Y.Z and X.Y on tags)",
	);
	assert.ok(
		torusTagRef.test(harnessJob),
		"harness must build from the torus tag container-publish assembled for this ref",
	);
	assert.ok(
		/platforms: linux\/amd64\n\s+load: true\n\s+push: false\n\s+tags: torus-kagent:ci/.test(
			harnessJob,
		),
		"harness must build the amd64 image once, loaded as torus-kagent:ci, before the suite",
	);
	const suite = harnessJob.indexOf("TORUS_KAGENT_IMAGE=torus-kagent:ci");
	const push = harnessJob.indexOf("platforms: linux/amd64,linux/arm64");
	assert.ok(
		suite !== -1 && harnessJob.includes("TORUS_CONTAINER_TESTS=1") && torusTagRef.test(harnessJob),
		"harness must run the gated container cases (torus and harness) before pushing",
	);
	assert.ok(
		push !== -1 &&
			suite < push &&
			/platforms: linux\/amd64,linux\/arm64\n\s+push: true/.test(harnessJob),
		"harness must push linux/amd64,linux/arm64 only after the suite",
	);
	assert.ok(
		/tags: \$\{\{ steps\.meta\.outputs\.tags \}\}/.test(harnessJob) &&
			/labels: \$\{\{ steps\.meta\.outputs\.labels \}\}/.test(harnessJob) &&
			harnessJob.includes("provenance: mode=max"),
		"the pushed harness image must carry the metadata tags, the labels, and provenance",
	);
	assert.ok(
		/release:\n[\s\S]*?\n {4}needs: \[audit, lint-typecheck, smoke, build, container-publish, harness\]/.test(
			ciWorkflow,
		),
		"release must gate on the harness image",
	);
	assert.ok(
		/^\tharness-image\)$/m.test(makeSh) &&
			makeSh.includes('ref="ghcr.io/tankdonut/torus-kagent:$tag"') &&
			makeSh.includes('docker pull "$ref"') &&
			/^ {2}harness-image /m.test(makeSh),
		"./make.sh must offer harness-image: pull the tag, print its digest reference, and document it in the help",
	);
});

const KAGENT_IMAGE = process.env.TORUS_KAGENT_IMAGE;
const KAGENT_GATED = GATED && KAGENT_IMAGE !== undefined;

function dockerRun(args, timeoutMs) {
	return spawnSync("docker", args, {
		encoding: "utf8",
		timeout: timeoutMs,
		maxBuffer: 16 * 1024 * 1024,
	});
}

// The podman docker shim prepends an "Emulate Docker CLI" banner to stdout and
// emits CRLF line endings — normalize both before asserting on command output.
function stdoutOf(result) {
	return (result.stdout ?? "")
		.replace(/\r\n/g, "\n")
		.split("\n")
		.filter((line) => !line.startsWith("Emulate Docker CLI"))
		.join("\n")
		.trim();
}

function describeResult(result) {
	return `status=${result.status} signal=${result.signal ?? ""} stdout=${stdoutOf(result)} stderr=${(result.stderr ?? "").trim()}`;
}

function gated(t) {
	if (!GATED) {
		t.skip("docker-gated: run via ./make.sh image-test (TORUS_CONTAINER_TESTS=1)");
		return false;
	}
	return dockerUp(t);
}

// Same gate for the harness image, additionally keyed on the image reference
// so a torus-only run (./make.sh image-test) skips the harness cases cleanly.
function gatedHarness(t) {
	if (!GATED) {
		t.skip("docker-gated: run with TORUS_CONTAINER_TESTS=1 and TORUS_KAGENT_IMAGE set");
		return false;
	}
	if (!KAGENT_GATED) {
		t.skip("docker-gated: TORUS_KAGENT_IMAGE is not set (built by ./make.sh harness)");
		return false;
	}
	return dockerUp(t);
}

function dockerUp(t) {
	const info = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 30_000 });
	if (info.status !== 0) {
		t.skip("docker-gated: docker daemon unavailable");
		return false;
	}
	return true;
}

// Sandbox runners (a bwrap user namespace around the session) deny every
// host-to-container bind mount with EACCES even for root, while the same
// mounts work for a normal rootless podman shell and on CI. The compose
// legs need them, so probe once and skip with a named reason rather than
// fail the suite on a runner that cannot mount.
let mountProbeResult = null;
function bindMountsWork(t) {
	if (mountProbeResult === null) {
		const dir = mkdtempSync(join(tmpdir(), "torus-mount-probe-"));
		writeFileSync(join(dir, "probe"), "ok");
		const run = dockerRun(
			[
				"run",
				"--rm",
				"-v",
				`${dir}:/probe:ro`,
				"--entrypoint",
				"sh",
				IMAGE,
				"-c",
				"cat /probe/probe",
			],
			60_000,
		);
		rmSync(dir, { recursive: true, force: true });
		mountProbeResult = run.status === 0 && stdoutOf(run).includes("ok");
	}
	if (!mountProbeResult) t.skip("docker-gated: bind mounts unavailable on this runner");
	return mountProbeResult;
}

let imageVerified = false;
function requireImage() {
	if (imageVerified) return;
	const inspect = dockerRun(["image", "inspect", IMAGE], 30_000);
	if (inspect.status !== 0) {
		assert.fail(
			`image ${IMAGE} not found — run ./make.sh image first (${describeResult(inspect)})`,
		);
	}
	imageVerified = true;
}

let kagentImageVerified = false;
function requireKagentImage() {
	if (kagentImageVerified) return;
	const inspect = dockerRun(["image", "inspect", KAGENT_IMAGE], 30_000);
	if (inspect.status !== 0) {
		assert.fail(
			`image ${KAGENT_IMAGE} not found — run ./make.sh harness first (${describeResult(inspect)})`,
		);
	}
	kagentImageVerified = true;
}

// `var GIT_AUTHOR_IDENT` asks the configuration and the environment for an
// author, and user.useConfigOnly=true turns git's guess from the account and
// host names into exit 128. So with neither image baking an identity the
// probe must fail. The second run hands an identity over and must succeed:
// it proves the probe can, so the first failure means no identity rather
// than a broken git (or a broken docker).
function assertBakesNoCommitIdentity(image) {
	const probe = ["-c", "user.useConfigOnly=true", "var", "GIT_AUTHOR_IDENT"];
	const bare = dockerRun(["run", "--rm", "--entrypoint", "git", image, ...probe], 60_000);
	assert.notEqual(bare.status, 0, `${image} bakes a commit identity: ${describeResult(bare)}`);
	const control = dockerRun(
		[
			"run",
			"--rm",
			"-e",
			"GIT_AUTHOR_NAME=probe",
			"-e",
			"GIT_AUTHOR_EMAIL=probe@example.com",
			"--entrypoint",
			"git",
			image,
			...probe,
		],
		60_000,
	);
	assert.equal(
		control.status,
		0,
		`the identity probe must succeed once an identity is given: ${describeResult(control)}`,
	);
}

test("container: default entrypoint boots the engine (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	// No --entrypoint override here: this is the one probe exercising the
	// image default. The payload + engine are baked into the image
	// (TORUS_ROOT=/opt/torus), so boot does no extraction and no npm install.
	// Keyless "No models available" on stdout is success (exit 0).
	const run = dockerRun(["run", "--rm", IMAGE, "--list-models"], 240_000);
	assert.equal(run.status, 0, `torus --list-models failed: ${describeResult(run)}`);
});

test("container: engine boots fully offline — deps baked, no first-run npm install (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	// The image ships the payload + engine node_modules at /opt/torus and
	// points the launcher there via TORUS_ROOT; with networking disabled
	// nothing can be downloaded, so a clean boot proves the bake.
	const run = dockerRun(["run", "--rm", "--network", "none", IMAGE, "--list-models"], 120_000);
	assert.equal(run.status, 0, `offline torus --list-models failed: ${describeResult(run)}`);
});

test("container: torus-bun boots from its embedded tree with the baked root disabled (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	// torus on PATH is the node launcher, and with TORUS_ROOT emptied it
	// would resolve the baked /opt/torus through its own source layout.
	// The compiled binary is the embedded-tree fallback: running it
	// directly with TORUS_ROOT emptied forces extraction of the payload +
	// tree embedded in the binary to ~/.torus/runtime — proving
	// self-sufficiency of the artifact, independent of the bake.
	const run = dockerRun(
		[
			"run",
			"--rm",
			"-e",
			"TORUS_ROOT=",
			"--entrypoint",
			"/usr/local/bin/torus-bun",
			IMAGE,
			"--version",
		],
		240_000,
	);
	assert.equal(run.status, 0, `torus --version with TORUS_ROOT= failed: ${describeResult(run)}`);
	// first run also prints extraction progress lines before the version
	assert.match(
		stdoutOf(run),
		/^torus \d\S*( \(pi@\S+\))?$/m,
		`torus --version should print the torus version: ${describeResult(run)}`,
	);
});

test("container: node runtime matches .tool-versions pin (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	const run = dockerRun(["run", "--rm", "--entrypoint", "node", IMAGE, "--version"], 60_000);
	assert.equal(run.status, 0, `node --version failed: ${describeResult(run)}`);
	assert.ok(
		stdoutOf(run).startsWith("v"),
		`node --version should print v<pin>: ${describeResult(run)}`,
	);
	assert.equal(
		stdoutOf(run),
		`v${nodePin}`,
		`container node version drifted from .tool-versions nodejs ${nodePin}`,
	);
});

test("container: tool inventory pinned/complete (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	const script = `set -u
tmux -V
bwrap --version
socat -V 2>&1 | head -n 2
git --version
rg --version | head -n 1
ast-grep --version
gh --version
tini --version
for c in typescript-language-server notify-send script which bash sg ssh scp ps pgrep jq; do
	if command -v "$c" >/dev/null 2>&1; then echo "found $c"; else echo "MISSING $c"; fi
done`;
	const run = dockerRun(["run", "--rm", "--entrypoint", "sh", IMAGE, "-c", script], 120_000);
	assert.equal(run.status, 0, `tool inventory probe failed: ${describeResult(run)}`);
	const out = stdoutOf(run);
	assert.ok(out.includes("tmux 3"), `tmux: expected a tmux 3.x version, got: ${out}`);
	assert.ok(out.includes("bubblewrap 0"), `bwrap: expected a bubblewrap 0.x version, got: ${out}`);
	assert.ok(out.includes("socat version"), `socat: expected a "socat version" banner, got: ${out}`);
	assert.ok(out.includes("git version"), `git: expected a "git version" line, got: ${out}`);
	assert.ok(out.includes("ripgrep"), `rg: expected a ripgrep banner, got: ${out}`);
	assert.ok(
		out.includes(`ast-grep ${astGrepPin}`),
		`ast-grep: version must match Dockerfile pin ${astGrepPin}, got: ${out}`,
	);
	// gh prints `gh version <pin> (<date>)`. Anchored at the line start with the
	// pin's dots escaped, the pattern rejects 2.106.10 and 2.106.1-rc1 alike.
	const ghVersionLine = new RegExp(`^gh version ${ghPin.replaceAll(".", "\\.")} \\(`, "m");
	assert.ok(ghVersionLine.test(out), `gh: version must match Dockerfile pin ${ghPin}, got: ${out}`);
	assert.ok(out.includes("tini version"), `tini: expected a "tini version" line, got: ${out}`);
	for (const bin of [
		"typescript-language-server",
		"notify-send",
		"script",
		"which",
		"bash",
		"sg",
		"ssh",
		"scp",
		"ps",
		"pgrep",
		"jq",
	]) {
		assert.ok(new RegExp(`found ${bin}(\\n|$)`).test(out), `${bin}: not found in container PATH`);
	}
});

test("container: asdf and the seeded toolchains match their pins (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	// The five plugin rows come from the Dockerfile's plugin step itself: a
	// plugin row that drifts from .tool-versions, or a ref bumped in one place
	// only, fails here rather than silently in a session.
	const pluginRows = [
		...dockerfile.matchAll(/asdf plugin add (\S+) (https:\/\/github\.com\/\S+\.git)/g),
	];
	assert.ok(pluginRows.length > 0, "Dockerfile must add asdf plugins by URL");
	const refs = new Map();
	for (const [, plugin] of pluginRows) {
		const ref = new RegExp(`asdf plugin update ${plugin} ([0-9a-f]{40})`).exec(dockerfile)?.[1];
		assert.ok(ref, `Dockerfile must pin the asdf plugin ${plugin} to a 40-hex commit`);
		refs.set(plugin, ref);
	}
	// One version command per seeded asdf plugin, each asserted against the pin
	// .tool-versions carries: a pin bumped without a rebuild fails here.
	const toolchains = [
		["golang", "go version", (pin) => `go${pin}`],
		["bun", "bun --version", (pin) => pin],
		["biome", "biome --version", (pin) => pin],
		["helm", "helm version --short", (pin) => `v${pin}`],
	];
	const script = `set -u
asdf version
asdf plugin list --urls --refs
${toolchains.map(([, cmd]) => cmd).join("\n")}`;
	const run = dockerRun(["run", "--rm", "--entrypoint", "bash", IMAGE, "-c", script], 240_000);
	assert.equal(run.status, 0, `asdf inventory probe failed: ${describeResult(run)}`);
	const out = stdoutOf(run);
	assert.ok(
		out.includes(`v${asdfPin}`),
		`asdf: version must match ARG ASDF_VERSION (v${asdfPin}), got: ${out}`,
	);
	for (const [plugin, ref] of refs) {
		assert.ok(
			out.includes(plugin) && out.includes(ref),
			`asdf plugin list --urls --refs must show ${plugin} at ref ${ref}, got: ${out}`,
		);
	}
	for (const [plugin, cmd, expected] of toolchains) {
		const pin = toolPin(plugin);
		assert.ok(pin, `.tool-versions must contain a ${plugin} pin`);
		assert.ok(
			out.includes(expected(pin)),
			`${cmd}: version must include ${expected(pin)} (the .tool-versions ${plugin} pin), got: ${out}`,
		);
	}
});

test("container: tmux can run headless sessions (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	const run = dockerRun(
		[
			"run",
			"--rm",
			"--entrypoint",
			"sh",
			IMAGE,
			"-c",
			"tmux new-session -d -s citest && tmux ls && tmux kill-server",
		],
		60_000,
	);
	assert.equal(run.status, 0, `tmux headless smoke failed: ${describeResult(run)}`);
});

test("container: seeded toolchains answer from a foreign uid (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	// The /usr/local/bin symlinks for the seeded toolchains must resolve for
	// any uid, not just the image's own: a bind-mounted workspace checkout is
	// worked as the runner's uid (1001 on this repo's CI), and /home/torus
	// mode bits would otherwise leave every seeded binary dangling there.
	const run = dockerRun(
		[
			"run",
			"--rm",
			"--entrypoint",
			"sh",
			"--user",
			"1001:1001",
			IMAGE,
			"-c",
			"bun --version && go version && biome --version && helm version --short",
		],
		60_000,
	);
	assert.equal(run.status, 0, `seeded toolchains must answer as uid 1001: ${describeResult(run)}`);
});

test("container: non-root user with writable torus home (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	const uid = dockerRun(["run", "--rm", "--entrypoint", "id", IMAGE, "-u"], 60_000);
	assert.equal(uid.status, 0, `id -u failed: ${describeResult(uid)}`);
	assert.equal(stdoutOf(uid), "1000", "container must run as non-root uid 1000 (USER torus)");
	const write = dockerRun(
		[
			"run",
			"--rm",
			"--entrypoint",
			"sh",
			IMAGE,
			"-c",
			"mkdir -p ~/.torus && touch ~/.torus/.probe && rm ~/.torus/.probe",
		],
		60_000,
	);
	assert.equal(write.status, 0, `~/.torus must be writable: ${describeResult(write)}`);
});

test("container: git reaches github.com credentials through gh (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	// The baked ~/.gitconfig routes github.com HTTPS auth through
	// `gh auth git-credential`, which reads GH_TOKEN. With the variable set,
	// `git credential fill` resolves it. Without it nothing can answer and
	// GIT_TERMINAL_PROMPT=0 forbids the prompt, so the lookup must fail.
	const script =
		"printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill";
	const withToken = dockerRun(
		["run", "--rm", "-e", "GH_TOKEN=dummy-token", "--entrypoint", "sh", IMAGE, "-c", script],
		60_000,
	);
	assert.equal(
		withToken.status,
		0,
		`git credential fill must succeed with GH_TOKEN set: ${describeResult(withToken)}`,
	);
	assert.ok(
		stdoutOf(withToken).includes("password=dummy-token"),
		`git credential fill must hand git the GH_TOKEN value: ${describeResult(withToken)}`,
	);
	const noToken = dockerRun(["run", "--rm", "--entrypoint", "sh", IMAGE, "-c", script], 60_000);
	assert.notEqual(
		noToken.status,
		0,
		`git credential fill must fail without a token: ${describeResult(noToken)}`,
	);
	const out = `${stdoutOf(noToken)}\n${(noToken.stderr ?? "").trim()}`;
	assert.ok(
		out.includes("terminal prompts disabled"),
		`the tokenless lookup must stop at the disabled prompt: ${describeResult(noToken)}`,
	);
});

test("container: the torus image bakes no commit identity (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	assertBakesNoCommitIdentity(IMAGE);
});

test("container: tracker CLI passes the gh floor check (docker-gated)", (t) => {
	if (!gated(t)) return;
	requireImage();
	// A GitHub origin selects the tracker's GitHub backend, whose
	// once-per-run check runs `gh --version` against its floor before
	// `gh auth status`. No token is passed, so the run must stop at the auth
	// step (exit 3): the image's gh cleared the floor, it is neither missing
	// nor too old.
	const script =
		"git init -q /workspace/t && git -C /workspace/t remote add origin https://github.com/octocat/Hello-World.git && node /opt/torus/skills/torus-publish/bin/publish.mjs --cwd /workspace/t frontier";
	const run = dockerRun(["run", "--rm", "--entrypoint", "sh", IMAGE, "-c", script], 60_000);
	const out = `${stdoutOf(run)}\n${(run.stderr ?? "").trim()}`;
	assert.equal(
		run.status,
		3,
		`tracker frontier must stop at the gh auth check: ${describeResult(run)}`,
	);
	assert.ok(
		out.includes("run gh auth login"),
		`tracker must ask for gh auth: ${describeResult(run)}`,
	);
	assert.ok(
		!out.includes("gh not found"),
		`gh must be on the container PATH: ${describeResult(run)}`,
	);
});

test("container: harness refuses to start without KAGENT_BOOTSTRAP_JSON (docker-gated)", (t) => {
	if (!gatedHarness(t)) return;
	requireKagentImage();
	// --check validates the environment and exits; with no bootstrap JSON it
	// must fail closed (non-zero) with a structured error naming the variable,
	// not crash. Podman's docker shim prints a banner before the JSON line,
	// so the output is matched by inclusion, never by line count.
	const run = dockerRun(["run", "--rm", KAGENT_IMAGE, "--check"], 60_000);
	assert.notEqual(
		run.status,
		0,
		`--check must fail without KAGENT_BOOTSTRAP_JSON: ${describeResult(run)}`,
	);
	const out = `${stdoutOf(run)}\n${(run.stderr ?? "").trim()}`;
	assert.ok(
		out.includes("KAGENT_BOOTSTRAP_JSON"),
		`--check failure must name KAGENT_BOOTSTRAP_JSON: ${describeResult(run)}`,
	);
	assert.ok(
		!out.includes("panic"),
		`--check must report an error, not panic: ${describeResult(run)}`,
	);
});

test("container: harness runs as non-root uid 1000 (docker-gated)", (t) => {
	if (!gatedHarness(t)) return;
	requireKagentImage();
	const uid = dockerRun(["run", "--rm", "--entrypoint", "id", KAGENT_IMAGE, "-u"], 60_000);
	assert.equal(uid.status, 0, `id -u failed: ${describeResult(uid)}`);
	assert.equal(stdoutOf(uid), "1000", "harness image must run as non-root uid 1000 (USER torus)");
});

test("container: the harness image bakes no commit identity (docker-gated)", (t) => {
	if (!gatedHarness(t)) return;
	requireKagentImage();
	assertBakesNoCommitIdentity(KAGENT_IMAGE);
});

test("container: the compose example boots the gateway fixture (docker-gated)", (t) => {
	if (!gated(t) || !dockerUp(t)) return;
	requireImage();
	if (!bindMountsWork(t)) return;

	// The compose project copies to a temp dir so the invalid-spec leg can
	// mutate the fixture without touching the repo's.
	const project = mkdtempSync(join(tmpdir(), "compose-agent-"));
	for (const entry of ["compose.agent.yml", "agent"]) {
		cpSync(join(root, "deploy", "compose", entry), join(project, entry), { recursive: true });
	}
	// The image tag reaches the compose file two ways: the shell env (compose
	// v2 on CI interpolates it) and a .env beside the compose file
	// (podman-compose, which does not interpolate shell env).
	writeFileSync(join(project, ".env"), `TORUS_COMPOSE_IMAGE=${IMAGE}\n`);
	const composeFile = join(project, "compose.agent.yml");
	const specPath = join(project, "agent", "spec.json");
	const compose = (args, timeout = 180_000) =>
		spawnSync("docker", ["compose", "-f", composeFile, "-p", "compose-agent-test", ...args], {
			timeout,
			encoding: "utf8",
			env: { ...process.env, TORUS_COMPOSE_IMAGE: IMAGE },
		});
	const execIn = (snippet) =>
		spawnSync(
			"docker",
			[
				"compose",
				"-f",
				composeFile,
				"-p",
				"compose-agent-test",
				"exec",
				"gateway",
				"node",
				"-e",
				snippet,
			],
			{ timeout: 60_000, encoding: "utf8" },
		);
	const waitUntil = (label, probe) => {
		for (let attempt = 0; attempt < 10; attempt += 1) {
			if (probe().status === 0) return;
			spawnSync("sleep", ["2"]);
		}
		assert.fail(`${label} never became healthy`);
	};

	// Healthy boot: the fixture's channel is inert (no tokens) and the boot
	// seeds workspace, skills, and docs into the data volume.
	const up = compose(["up", "-d", "gateway"]);
	assert.equal(up.status, 0, `compose up failed: ${describeResult(up)}`);
	waitUntil("the gateway", () =>
		execIn(
			"fetch('http://127.0.0.1:4748/health').then(r=>r.json()).then(j=>{if(!j.ok)throw new Error('not ok');console.log('ok')})",
		),
	);
	const seeded = execIn(
		"['/data/workspace','/data/skills','/data/docs','/data/agent'].forEach(d=>{if(!require('node:fs').existsSync(d))throw new Error(d+' missing')});console.log('seeded')",
	);
	assert.equal(seeded.status, 0, `seeded dirs missing: ${describeResult(seeded)}`);

	// Invalid-spec leg: an unknown key aborts the boot naming the JSON path.
	const spec = JSON.parse(readFileSync(specPath, "utf8"));
	spec.channels = {};
	writeFileSync(specPath, JSON.stringify(spec, null, "\t"));
	const broken = compose(["run", "--rm", "gateway"]);
	assert.equal(broken.status, 1, `a broken spec must fail the boot: ${describeResult(broken)}`);
	assert.match(
		broken.stdout + broken.stderr,
		/channels/,
		"the boot log names the offending JSON path",
	);

	const down = compose(["down"]);
	assert.equal(down.status, 0, `compose down failed: ${describeResult(down)}`);
	rmSync(project, { recursive: true, force: true });
});
