import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const toolVersions = readFileSync(path.join(root, ".tool-versions"), "utf8");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const ci = readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");
const kagentGoMod = readFileSync(path.join(root, "adapters", "kagent", "go.mod"), "utf8");
const kagentDockerfile = readFileSync(path.join(root, "adapters", "kagent", "Dockerfile"), "utf8");

function pinned(tool) {
	const m = toolVersions.match(new RegExp(`^${tool} (\\d+)\\.(\\d+)\\.(\\d+)$`, "m"));
	return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
}

test(".tool-versions pins exact nodejs, bun, biome, golang, and helm versions (no ranges or partials)", () => {
	for (const tool of ["nodejs", "bun", "biome", "golang", "helm"]) {
		assert.ok(
			pinned(tool),
			`.tool-versions must contain a line matching "^${tool} \\d+\\.\\d+\\.\\d+$"`,
		);
	}
});

test("pinned nodejs version satisfies package.json engines.node floor", () => {
	const pin = pinned("nodejs");
	assert.ok(pin, "nodejs pin missing from .tool-versions");
	const floor = String(pkg.engines?.node ?? "").match(/^>=(\d+)\.(\d+)$/);
	assert.ok(floor, `unsupported engines.node format: ${pkg.engines?.node}`);
	const floorMajor = Number(floor[1]);
	const floorMinor = Number(floor[2]);
	assert.ok(
		pin.major > floorMajor || (pin.major === floorMajor && pin.minor >= floorMinor),
		`nodejs pin ${pin.major}.${pin.minor}.x is below engines.node floor >=${floorMajor}.${floorMinor}`,
	);
});

test("ci.yml wires node and bun setup to .tool-versions", () => {
	assert.ok(
		ci.includes("node-version-file: .tool-versions"),
		"ci.yml must set node-version-file: .tool-versions on setup-node steps",
	);
	assert.ok(
		ci.includes("bun-version-file: .tool-versions"),
		"ci.yml must set bun-version-file: .tool-versions on setup-bun",
	);
});

test(".tool-versions biome pin equals the exact @biomejs/biome devDependency", () => {
	const pin = pinned("biome");
	assert.ok(pin, "biome pin missing from .tool-versions");
	const declared = pkg.devDependencies?.["@biomejs/biome"];
	assert.ok(declared, "package.json must declare @biomejs/biome");
	assert.match(
		declared,
		/^\d+\.\d+\.\d+$/,
		`@biomejs/biome must be pinned exact, got "${declared}" — a caret range rides lockfile maintenance, which is a separate branch that cannot group with the .tool-versions pin`,
	);
	assert.equal(
		`${pin.major}.${pin.minor}.${pin.patch}`,
		declared,
		`.tool-versions biome pin ${pin.major}.${pin.minor}.${pin.patch} differs from the package.json @biomejs/biome pin ${declared} — move both together`,
	);
});

test(".tool-versions golang pin equals the kagent Dockerfile builder FROM tag and the kagent go.mod go directive", () => {
	const pin = pinned("golang");
	assert.ok(pin, "golang pin missing from .tool-versions");
	const golangPin = `${pin.major}.${pin.minor}.${pin.patch}`;
	const builderFrom = kagentDockerfile.match(
		/^FROM --platform=\$BUILDPLATFORM mirror\.gcr\.io\/library\/golang:([^@\s]+)@sha256:[0-9a-f]{64} AS builder$/m,
	);
	assert.ok(builderFrom, "kagent Dockerfile must keep a digest-pinned golang builder FROM line");
	const goDirective = kagentGoMod.match(/^go (\d+\.\d+\.\d+)$/m);
	assert.ok(goDirective, "kagent go.mod must keep an exact go directive");
	assert.equal(
		golangPin,
		builderFrom[1],
		`.tool-versions golang pin ${golangPin} differs from the kagent Dockerfile builder FROM tag ${builderFrom[1]} — move both together`,
	);
	assert.equal(
		golangPin,
		goDirective[1],
		`.tool-versions golang pin ${golangPin} differs from the kagent go.mod go directive ${goDirective[1]} — move both together`,
	);
});

test(".tool-versions helm pin is an exact version the matcher refuses to relax", () => {
	const pin = pinned("helm");
	assert.ok(pin, "helm pin missing from .tool-versions");
	const matcher = /^helm (\d+)\.(\d+)\.(\d+)$/;
	for (const bad of ["helm 3", "helm 3.22", "helm latest"]) {
		assert.equal(
			matcher.test(bad),
			false,
			`the exact-version matcher must refuse "${bad}" — only an exact x.y.z helm line counts`,
		);
	}
});

test("ci.yml wires the helm jobs to the .tool-versions helm pin", () => {
	assert.ok(
		ci.includes("HELM_VERSION=v$(awk '$1==\"helm\"{print $2}' .tool-versions)"),
		"ci.yml must resolve HELM_VERSION from .tool-versions before setup-helm",
	);
	assert.match(
		ci,
		/azure\/setup-helm@[0-9a-f]{40}/,
		"ci.yml must install helm through the digest-pinned azure/setup-helm action, not the runner's shipped binary",
	);
});

test("ci.yml has no hardcoded node major pin", () => {
	assert.ok(
		!/node-version:\s*["']?\d/.test(ci),
		'ci.yml must not hardcode "node-version: <digit>..." — use node-version-file: .tool-versions',
	);
});
