#!/usr/bin/env node
/**
 * torus launcher.
 *
 * Spawns the pinned stock pi engine with the torus package loaded via
 * --extension. Override the binary with TORUS_PI_BIN; the payload root is
 * exported as TORUS_ROOT and the binary as TORUS_ENGINE_BIN so extension
 * children spawn the same engine.
 *
 * Payload resolution (source tree OR compiled single-file binary):
 *   1. TORUS_ROOT env
 *   2. source checkout (repo layout two levels above this file)
 *   3. embedded payload (compiled binaries): extracted to ~/.torus/runtime,
 *      hash-keyed — re-extracted when the binary's payload hash changes or the
 *      extracted content no longer matches it (tampering self-heals)
 *   4. compiled layout: <execPath>/../lib/torus, <execPath>/torus-payload
 *   5. ~/.torus/runtime
 *
 * The engine comes from the embedded dependency tree when the binary packs
 * one: extracted offline into the payload root, no npm involved.
 * TORUS_BOOTSTRAP=network opts into the npm path instead (`npm ci` against
 * the payload lock when it matches the manifest, else `npm install`).
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractFlash } from "./flash.mjs";
import { extractIncognito } from "./incognito.mjs";
import { extractPayload, readMarker, readMarkerDeps, verifyExtracted } from "./payload-extract.mjs";
import { extractPermissionMode } from "./permission-mode.mjs";
import { extractTree } from "./untar.mjs";

function isTorusRoot(candidate) {
	try {
		return (
			existsSync(path.join(candidate, "extensions")) &&
			existsSync(path.join(candidate, "package.json"))
		);
	} catch {
		return false;
	}
}

/**
 * bun's os.homedir() reads the passwd entry and ignores $HOME; honor the
 * env first so sandboxed/overridden HOME behaves like node.
 */
function userHome() {
	return process.env["HOME"] || homedir();
}

/**
 * Compiled binaries embed the payload as bun file assets; null in every other
 * mode (node source run, uncompiled bun, TORUS_PI_BIN-only setups). Runs
 * before the source-checkout branch: a distributed binary is self-contained —
 * a source checkout at the build-time path is coincidence, not intent.
 */
/** Set when a compiled binary re-extracted its payload this run (hash changed). */
let payloadRefreshed = false;
/** sha256 of the embedded dependency tree; null unless the binary packs one. */
let embeddedTreeSha = null;
/** Embedded tree bytes, loaded at most once per run; null unless packed. */
let embeddedTreeBytes = null;
/** TORUS_BOOTSTRAP=network opts into npm bootstrap over the embedded tree. */
const networkBootstrap = process.env["TORUS_BOOTSTRAP"] === "network";

/**
 * Load the embedded dependency tree (bytes + sha, checksum-verified) at most
 * once per run. Called whenever the tree may be needed: extraction after a
 * payload refresh, or the missing-engine heal in resolveBinary.
 */
async function loadEmbeddedTree(assets, bun) {
	if (embeddedTreeBytes !== null || assets.PAYLOAD_TREE === null || networkBootstrap) return;
	embeddedTreeSha = assets.PAYLOAD_TREE.sha256;
	embeddedTreeBytes = Buffer.from(await bun.file(assets.PAYLOAD_TREE.virtual).arrayBuffer());
	const actual = createHash("sha256").update(embeddedTreeBytes).digest("hex");
	if (actual !== embeddedTreeSha) {
		process.stderr.write(
			"torus: embedded dependency tree failed its checksum — refusing to extract\n",
		);
		process.exit(1);
	}
}

async function embeddedRoot() {
	const bun = globalThis.Bun;
	if (!bun || !Array.isArray(bun.embeddedFiles) || bun.embeddedFiles.length === 0) return null;
	const assets = await import("./payload-assets.mjs");
	const root = path.join(userHome(), ".torus", "runtime");
	if (isTorusRoot(root) && readMarker(root) === assets.PAYLOAD_HASH) {
		// A matching marker alone proves nothing about content; recompute and heal on drift.
		if (
			verifyExtracted(
				root,
				assets.PAYLOAD_DISK_HASH ?? assets.PAYLOAD_HASH,
				assets.OWNED_TOP_LEVELS,
			)
		) {
			// The bundled tree may still be missing or stale below the intact payload:
			// load it so resolveBinary can heal without touching the network.
			if (
				assets.PAYLOAD_TREE !== null &&
				(readMarkerDeps(root) !== assets.PAYLOAD_TREE.sha256 || engineEntryPath(root) === null)
			) {
				await loadEmbeddedTree(assets, bun);
			}
			return root;
		}
		process.stderr.write(
			`torus: extracted payload in ${root} no longer matches this binary — restoring\n`,
		);
	}
	const files = [];
	for (const file of assets.payloadFiles) {
		files.push({ path: file.path, bytes: Buffer.from(await bun.file(file.virtual).arrayBuffer()) });
	}
	files.push({ path: "package.json", bytes: Buffer.from(assets.PAYLOAD_PACKAGE_JSON, "utf8") });
	if (assets.PAYLOAD_PACKAGE_LOCK != null) {
		files.push({
			path: "package-lock.json",
			bytes: Buffer.from(assets.PAYLOAD_PACKAGE_LOCK, "utf8"),
		});
	}
	// Deps-hash over the embedded manifest (package.json + lockfile when
	// present): a payload refresh that leaves it unchanged skips the reinstall.
	const depsHasher = createHash("sha256");
	depsHasher.update(assets.PAYLOAD_PACKAGE_JSON, "utf8");
	if (assets.PAYLOAD_PACKAGE_LOCK != null) depsHasher.update(assets.PAYLOAD_PACKAGE_LOCK, "utf8");
	const depsHash = depsHasher.digest("hex");
	process.stderr.write(`torus: extracting embedded payload to ${root}...\n`);
	const priorDeps = readMarkerDeps(root);
	const treeSha =
		assets.PAYLOAD_TREE !== null && !networkBootstrap ? assets.PAYLOAD_TREE.sha256 : null;
	try {
		extractPayload(root, assets.PAYLOAD_HASH, assets.OWNED_TOP_LEVELS, files, treeSha ?? depsHash);
		payloadRefreshed = true;
	} catch (err) {
		process.stderr.write(`torus: payload extraction failed: ${err?.message ?? err}\n`);
		process.exit(1);
	}
	if (treeSha !== null) {
		await loadEmbeddedTree(assets, bun);
		if (priorDeps !== treeSha || engineEntryPath(root) === null) {
			process.stderr.write("torus: extracting the bundled engine tree...\n");
			try {
				extractTree(root, embeddedTreeBytes);
			} catch (err) {
				process.stderr.write(`torus: tree extraction failed: ${err?.message ?? err}\n`);
				process.exit(1);
			}
		}
	}
	return root;
}

async function resolveRoot() {
	if (process.env["TORUS_ROOT"] && isTorusRoot(process.env["TORUS_ROOT"])) {
		return process.env["TORUS_ROOT"];
	}
	const embedded = await embeddedRoot();
	if (embedded) return embedded;
	const fromSource = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
	if (isTorusRoot(fromSource)) return fromSource;
	const execDir = path.dirname(process.execPath);
	const compiled = [
		path.join(execDir, "..", "lib", "torus"),
		path.join(execDir, "torus-payload"),
		path.join(execDir),
		path.join(userHome(), ".torus", "runtime"),
	];
	for (const candidate of compiled) {
		if (isTorusRoot(candidate)) return candidate;
	}
	process.stderr.write(
		`torus: no payload found (TORUS_ROOT unset, no source layout, none of ${compiled.join(", ")})\n`,
	);
	process.exit(1);
}

const root = await resolveRoot();

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const pin =
	pkg.dependencies?.["@earendil-works/pi-coding-agent"] ??
	pkg.devDependencies?.["@earendil-works/pi-coding-agent"];
const argv = process.argv.slice(2);

/**
 * Loads a process-per-surface subcommand module. In the source tree the
 * relative specifier resolves beside this launcher; in a compiled bundle
 * `import.meta.url` is the virtual filesystem, so the same module tree is
 * taken from the payload root instead.
 */
async function importLauncherModule(relative) {
	try {
		return await import(new URL(relative, import.meta.url).href);
	} catch {
		return import(
			new URL(relative.replace(/^(\.\.\/)+/, ""), pathToFileURL(path.join(root, "/")).href).href
		);
	}
}

// torus serve / torus acp-agent / torus config — process-per-surface subcommands, never pi
// manifest extensions. Intercepted before the pi passthrough: the process IS
// the surface, not an extension inside an engine session. Their modules are
// TypeScript with .js import specifiers, so this plain .mjs launcher uses a
// .js→.ts resolve hook after an optional one-shot strip-types re-exec on
// older Node (guarded per subcommand so the re-exec cannot loop).

/**
 * Re-exec this launcher under --experimental-strip-types and exit with its
 * status. `flag` marks the re-executed child so the second pass skips this.
 */
function reexecStripTypes(flag) {
	// Bun runs TypeScript natively and does not take Node's strip-types flag:
	// the re-exec is a no-op there, and imports resolve without hooks.
	if (typeof Bun !== "undefined") return;
	const reexec = spawnSync(
		process.execPath,
		["--experimental-strip-types", "--no-warnings", process.argv[1], ...argv],
		{ stdio: "inherit", env: { ...process.env, [flag]: "1" } },
	);
	process.exit(reexec.status ?? 1);
}

/** Rewrite non-node_modules .js specifiers to their .ts sources on import. */
async function enableTsResolveHook() {
	const { registerHooks } = await import("node:module");
	// Bun runs TypeScript natively and has no module-customization API: its
	// imports already resolve .ts sources, so no hook is registered.
	if (typeof registerHooks !== "function") return;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier.endsWith(".js") && !specifier.includes("node_modules") && context.parentURL) {
				try {
					const tsPath = fileURLToPath(new URL(specifier, context.parentURL)).replace(
						/\.js$/,
						".ts",
					);
					if (existsSync(tsPath)) {
						return nextResolve(pathToFileURL(tsPath).href, context);
					}
				} catch {
					// fall through to default resolution
				}
			}
			return nextResolve(specifier, context);
		},
	});
}

function serveHelp() {
	return [
		"torus serve - authenticated HTTP server over the delegation core",
		"",
		"Usage:",
		"  torus serve",
		"",
		"No CLI flags. Bind, port, auth token path, and webhook triggers come from",
		"serve config and the environment; auth is a bearer token minted into",
		"~/.torus/serve/auth.json on first start (printed exactly once);",
		"TORUS_SERVE=0 refuses startup. POST /run spawns session-free,",
		"fleet-visible delegations; GET /health is unauthenticated; every other",
		"route requires the bearer token. The process is the server, never an",
		"engine session, and it never starts implicitly.",
		"",
		"See docs/reference/serve.md for routes, webhooks, and the trust boundary.",
		"",
	].join("\n");
}

function gatewayHelp() {
	return [
		"torus gateway - deployment-scoped agent gateway",
		"",
		"Usage:",
		"  torus gateway --spec <path> --data <dir> [--port <n>] [--bind <addr>]",
		"",
		"--spec (required) names the agent spec JSON; --data (required) names the",
		"agent data root the spec's {data} tokens resolve to: boot seeds content",
		"into it and prepares {data}/agent/. Missing either flag exits 1 naming",
		"the flag; an invalid spec or a missing seed source exits 1 naming the",
		"JSON path. --port (default 4748) and --bind (default 127.0.0.1) override",
		"the gateway config section. GET /health is unauthenticated and answers",
		"{ok: true, version}. SIGINT/SIGTERM close the listener and exit 0.",
		"",
	].join("\n");
}

/**
 * Parse the gateway's CLI flags: --spec, --data, --port, --bind. Anything
 * but those four (each with its value) is an error, so a typo cannot eat
 * the next flag silently; --port must be a non-negative integer.
 */
function parseGatewayFlags(args) {
	const flags = { spec: undefined, data: undefined, port: undefined, bind: undefined };
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		if (flag !== "--spec" && flag !== "--data" && flag !== "--port" && flag !== "--bind") {
			return { error: `unknown argument "${flag}" (expected --spec, --data, --port, --bind)` };
		}
		const value = args[i + 1];
		if (value === undefined) {
			return { error: `${flag} requires a value` };
		}
		if (flag === "--port" && !/^\d+$/.test(value)) {
			return { error: `--port requires a non-negative integer, got "${value}"` };
		}
		flags[flag.slice(2)] = value;
		i += 1;
	}
	return { flags };
}

function acpHelp() {
	return [
		"torus acp-agent - Agent Client Protocol v1 agent over stdio",
		"",
		"Usage:",
		"  torus acp-agent",
		"",
		"Speaks ACP v1 (newline-delimited JSON-RPC on stdin/stdout) so ACP",
		"editors such as Zed or JetBrains can drive torus. No CLI flags:",
		"configuration is the environment. Stdout is protocol-only; logs go to",
		"stderr. EOF on stdin stops all engine children and exits 0. The process",
		"is the agent, never an engine session.",
		"",
		"See docs/reference/serve.md (ACP agent section).",
		"",
	].join("\n");
}

function configHelp() {
	return [
		"torus config - report the unified config's effective state",
		"",
		"Usage:",
		"  torus config status",
		"",
		"status prints each config section's source: config.json or default,",
		"plus any config.json keys outside the section registry and the",
		"project-level .torus/config.json's readable and refused sections",
		"(TORUS_HOME overrides ~/.torus).",
		"",
	].join("\n");
}

function autoHelp() {
	return [
		"torus auto - unattended plan → gate → execute → lens stage chain",
		"",
		"Usage:",
		"  torus auto <objective> --cwd <dir> [--roadmap <path>] [--plan <path>]",
		"             [--stage-timeout-ms <n>] [--skills <a,b>]",
		"",
		"--cwd is REQUIRED: the driven checkout (a clone on main) —",
		"the driver never lands in the current directory by default. ",
		"PLAN runs as a delegation; GATE, EXECUTE and LENS run as root one-shots",
		"(node torus.mjs -a --mode json -p …). Every stage gates on a machine signal",
		"(docs/contrib/machine-contracts.md) and races --stage-timeout-ms (default",
		"600000); on timeout the delegation is stopped or the child killed and",
		"the stage fails named. The report prints per-stage lines plus JSON;",
		"exit 0 all-pass, 1 named failure, 2 refusal.",
		"",
		"See docs/guides/auto.md.",
		"",
	].join("\n");
}

function torusHelp(versionLine) {
	return [
		versionLine,
		"",
		"Usage:",
		"  torus [options] [--] [@files...] [messages]    engine session (default)",
		"  torus --permission-mode <auto|default|bypass>         start in a permission mode (sets TORUS_PERMISSION_MODE for the session; bypass disables all permission guards and is startup-only)",
		"  torus --incognito                                     memoryless session: no reflection or dreaming, logs swept on exit (sets TORUS_INCOGNITO for the session)",
		"  torus --flash                                         fast-tier-only session: every chain resolves as the fast tier and the session starts on its head (sets TORUS_FLASH for the session)",
		"  torus serve                                    authenticated HTTP server",
		"  torus acp-agent                                ACP v1 agent over stdio",
		"  torus auto <objective> --cwd <dir>            unattended plan → gate → execute → lens chain",
		"  torus config status                           report the unified config's effective state",
		"  torus message <session> <text>                deliver a message to a live session of this project",
		"  torus --version, -v                            print torus + engine versions",
		"  torus --help, -h, help                         show this help",
		"",
		"torus-native subcommands: this process is the surface, never an engine",
		"session; neither takes CLI flags (config comes from env and state files).",
		"",
		"  serve        HTTP server over the delegation core: POST /run spawns",
		"               session-free, fleet-visible delegations; bearer-token auth,",
		"               loopback bind by default, TORUS_SERVE=0 is a kill switch.",
		"               See docs/reference/serve.md. `torus serve --help` for details.",
		"  acp-agent    Agent Client Protocol v1 over stdio so ACP editors (Zed,",
		"               JetBrains) can drive torus; stdout is protocol-only.",
		"               See docs/reference/serve.md. `torus acp-agent --help` for details.",
		"  auto         Unattended stage chain — plan → gate → execute → lens —",
		"               gated on machine signals with per-stage timeouts and a",
		"               structured report; --cwd REQUIRED (never the live",
		"               checkout by accident). `torus auto --help` for details.",
		"",
		"Everything else passes through to the pinned pi engine with the torus",
		"extension package loaded, so all engine options and subcommands work",
		"unchanged under torus (e.g. `torus auth --help`, `torus mcp --help`).",
		"Engine help follows.",
		"",
		"----------------- pi engine (passthrough) -----------------",
		"",
	].join("\n");
}

if (argv[0] === "serve" && (argv[1] === "--help" || argv[1] === "-h")) {
	process.stdout.write(serveHelp());
	process.exit(0);
}

if (argv[0] === "serve") {
	if (!process.features.typescript && !process.env["TORUS_SERVE_BOOTSTRAPPED"]) {
		reexecStripTypes("TORUS_SERVE_BOOTSTRAPPED");
	}
	await enableTsResolveHook();
	process.env["TORUS_ROOT"] = root;
	if (!process.env["TORUS_ENGINE_BIN"]) process.env["TORUS_ENGINE_BIN"] = resolveBinary();
	const serve = await importLauncherModule("../../extensions/serve/index.ts");
	try {
		const handle = await serve.startServe();
		const shutdown = () => {
			void handle.close().then(() => process.exit(0));
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);
	} catch (err) {
		process.stderr.write(`torus: serve failed to start: ${err?.message ?? err}\n`);
		process.exit(1);
	}
	// The listening socket keeps the process alive; nothing below (engine
	// passthrough) applies to serve.
	await new Promise(() => {});
}

// torus gateway — deployment-scoped gateway for one deployed agent: loads
// the agent spec, seeds content into the data root, prepares {data}/agent/,
// and serves GET /health. Like serve, the process IS the gateway; unlike
// serve it takes CLI flags (--spec and --data required), validated before
// the strip-types re-exec so a missing flag fails without re-spawning.
if (argv[0] === "gateway" && (argv[1] === "--help" || argv[1] === "-h")) {
	process.stdout.write(gatewayHelp());
	process.exit(0);
}

if (argv[0] === "gateway") {
	const parsed = parseGatewayFlags(argv.slice(1));
	if (parsed.error !== undefined) {
		process.stderr.write(`torus: gateway: ${parsed.error}\n`);
		process.exit(1);
	}
	if (parsed.flags.spec === undefined) {
		process.stderr.write("torus: gateway: missing required flag --spec <path>\n");
		process.exit(1);
	}
	if (parsed.flags.data === undefined) {
		process.stderr.write("torus: gateway: missing required flag --data <dir>\n");
		process.exit(1);
	}
	if (!process.features.typescript && !process.env["TORUS_GATEWAY_BOOTSTRAPPED"]) {
		reexecStripTypes("TORUS_GATEWAY_BOOTSTRAPPED");
	}
	await enableTsResolveHook();
	process.env["TORUS_ROOT"] = root;
	if (!process.env["TORUS_ENGINE_BIN"]) process.env["TORUS_ENGINE_BIN"] = resolveBinary();
	const gateway = await importLauncherModule("../../extensions/gateway/index.ts");
	try {
		const handle = await gateway.startGateway({
			specPath: path.resolve(parsed.flags.spec),
			data: path.resolve(parsed.flags.data),
			port: parsed.flags.port === undefined ? undefined : Number(parsed.flags.port),
			bind: parsed.flags.bind,
		});
		const shutdown = () => {
			void handle.close().then(() => process.exit(0));
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);
	} catch (err) {
		process.stderr.write(`torus: gateway failed to start: ${err?.message ?? err}\n`);
		process.exit(1);
	}
	// The listening socket keeps the process alive; nothing below (engine
	// passthrough) applies to gateway.
	await new Promise(() => {});
}

// torus auto — unattended stage-chain driver. Like config (not serve), it
// runs to completion and exits with the chain's status: the process IS the
// driver, never an engine session. The module's root one-shot stages spawn
// this same launcher, so TORUS_ROOT and TORUS_ENGINE_BIN are exported first
// and the driver pins nothing about the payload itself.
if (argv[0] === "auto" && (argv[1] === "--help" || argv[1] === "-h")) {
	process.stdout.write(autoHelp());
	process.exit(0);
}

if (argv[0] === "auto") {
	if (!process.features.typescript && !process.env["TORUS_AUTO_BOOTSTRAPPED"]) {
		reexecStripTypes("TORUS_AUTO_BOOTSTRAPPED");
	}
	await enableTsResolveHook();
	process.env["TORUS_ROOT"] = root;
	if (!process.env["TORUS_ENGINE_BIN"]) process.env["TORUS_ENGINE_BIN"] = resolveBinary();
	const auto = await importLauncherModule("../../extensions/auto/index.ts");
	let status = 1;
	try {
		status = await auto.runAutoCli(argv.slice(1));
	} catch (err) {
		process.stderr.write(`torus: auto failed: ${err?.message ?? err}\n`);
	}
	process.exit(status);
}

// torus acp-agent — serve torus as an ACP v1 agent over stdio for editors
// (Zed, JetBrains). runAcpAgentRole() owns stdin/stdout; stdout is
// protocol-only. EOF on stdin kills all engine children and exits 0.
if (argv[0] === "acp-agent" && (argv[1] === "--help" || argv[1] === "-h")) {
	process.stdout.write(acpHelp());
	process.exit(0);
}

if (argv[0] === "acp-agent") {
	if (!process.features.typescript && !process.env["TORUS_ACP_BOOTSTRAPPED"]) {
		reexecStripTypes("TORUS_ACP_BOOTSTRAPPED");
	}
	await enableTsResolveHook();
	process.env["TORUS_ROOT"] = root;
	if (!process.env["TORUS_ENGINE_BIN"]) process.env["TORUS_ENGINE_BIN"] = resolveBinary();
	const acp = await importLauncherModule("../../extensions/acp/index.ts");
	try {
		await acp.runAcpAgentRole();
	} catch (err) {
		process.stderr.write(`torus: acp-agent failed: ${err?.message ?? err}\n`);
		process.exit(1);
	}
	process.exit(0);
}

if (argv[0] === "config" && (argv[1] === "--help" || argv[1] === "-h")) {
	process.stdout.write(configHelp());
	process.exit(0);
}

// torus config — report the unified config.json's effective state (status).
// Like serve/acp-agent this is the process itself, never an engine session;
// unlike them it runs to completion and exits with the CLI's status.
if (argv[0] === "config") {
	if (!process.features.typescript && !process.env["TORUS_CONFIG_BOOTSTRAPPED"]) {
		reexecStripTypes("TORUS_CONFIG_BOOTSTRAPPED");
	}
	await enableTsResolveHook();
	process.env["TORUS_ROOT"] = root;
	if (!process.env["TORUS_ENGINE_BIN"]) process.env["TORUS_ENGINE_BIN"] = resolveBinary();
	const configCli = await importLauncherModule("../../extensions/config/cli.ts");
	let status = 1;
	try {
		status = await configCli.runConfigCli(argv.slice(1));
	} catch (err) {
		process.stderr.write(`torus: config failed: ${err?.message ?? err}\n`);
	}
	process.exit(status);
}

// torus message — inject a message into a live session of the current
// project from any terminal, no model in the loop: resolves the peer from
// the project mesh registry (cwd + TORUS_HOME derived, same as the session
// side), sends over the shared mesh client, and prints one outcome line.
// Like config it runs to completion and exits with the CLI's status; the
// process is never an engine session.
if (argv[0] === "message") {
	if (!process.features.typescript && !process.env["TORUS_MESSAGE_BOOTSTRAPPED"]) {
		reexecStripTypes("TORUS_MESSAGE_BOOTSTRAPPED");
	}
	await enableTsResolveHook();
	process.env["TORUS_ROOT"] = root;
	if (!process.env["TORUS_ENGINE_BIN"]) process.env["TORUS_ENGINE_BIN"] = resolveBinary();
	const meshCli = await importLauncherModule("../../extensions/mesh/cli.ts");
	let status = 1;
	try {
		status = await meshCli.runMeshCli(argv.slice(1));
	} catch (err) {
		process.stderr.write(`torus: message failed: ${err?.message ?? err}\n`);
	}
	process.exit(status);
}

if (argv[0] === "--version" || argv[0] === "-v") {
	resolveBinary();
	process.stdout.write(`torus ${pkg.version}${pin ? ` (pi@${pin})` : ""}\n`);
	process.exit(0);
}

// Only argv[0] is intercepted so engine per-command help (`torus auth --help`)
// still reaches the engine; the option list below stays machine-generated.
if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
	const versionLine = `torus ${pkg.version}${pin ? ` (pi@${pin})` : ""}`;
	process.stdout.write(torusHelp(versionLine));
	const bin = resolveBinary();
	const help = spawnSync(bin, ["--extension", root, "--help"], {
		stdio: ["ignore", "inherit", "inherit"],
	});
	process.exit(help.status ?? 1);
}

// Engine passthrough from here. The launcher owns --permission-mode (both
// spellings): reject invalid values before spawning, strip every occurrence,
// and export the mode as TORUS_PERMISSION_MODE for the session (flag overrides
// a pre-set env value). Subcommand dispatch above matched on argv[0] only, so
// a flag before `serve`/`acp-agent` already fell through to this path.
let { argv: engineArgv, mode, error } = extractPermissionMode(argv);
if (error) {
	process.stderr.write(`torus: --permission-mode: ${error}\n`);
	process.exit(2);
}
if (mode !== undefined) process.env["TORUS_PERMISSION_MODE"] = mode;
// Incognito rides the same passthrough: extract the flag wherever it sits and
// export TORUS_INCOGNITO for the session (the flag overrides a pre-set value).
const incognito = extractIncognito(engineArgv);
engineArgv = incognito.argv;
if (incognito.sawFlag) process.env["TORUS_INCOGNITO"] = "1";
// Flash mode rides the same passthrough: extract the flag wherever it sits and
// export TORUS_FLASH for the session (the flag overrides a pre-set value).
const flash = extractFlash(engineArgv);
engineArgv = flash.argv;
if (flash.sawFlag) process.env["TORUS_FLASH"] = "1";

/**
 * `npm ci` installs the engine only from a lock generated for this payload
 * manifest (same root name). A repo-shaped lock does not satisfy the payload
 * manifest, so those roots float via `npm install` instead.
 */
function payloadLockMatches(root) {
	try {
		const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
		const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
		return typeof lock.name === "string" && lock.name === manifest.name;
	} catch {
		return false;
	}
}

/**
 * The engine's executable entry resolved through its own package manifest —
 * the bin field of the installed @earendil-works/pi-coding-agent — so the
 * launcher never depends on npm's platform-specific .bin shims.
 */
function engineEntryPath(rootDir) {
	try {
		const pkgDir = path.join(rootDir, "node_modules", "@earendil-works", "pi-coding-agent");
		const pkgJson = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
		const rel = pkgJson?.bin?.pi;
		if (typeof rel !== "string") return null;
		const entry = path.join(pkgDir, rel);
		return existsSync(entry) ? entry : null;
	} catch {
		return null;
	}
}

function resolveBinary() {
	const envBin = process.env["TORUS_PI_BIN"];
	if (envBin) return envBin;
	const entry = engineEntryPath(root);
	if (entry !== null) return entry;
	if (embeddedTreeBytes !== null && !networkBootstrap) {
		process.stderr.write(
			"torus: bundled engine tree missing from the runtime root — re-extracting\n",
		);
		try {
			extractTree(root, embeddedTreeBytes);
		} catch (err) {
			process.stderr.write(`torus: tree re-extraction failed: ${err?.message ?? err}\n`);
			process.exit(1);
		}
		const healed = engineEntryPath(root);
		if (healed !== null) return healed;
		process.stderr.write(
			`torus: the bundled tree does not contain the pinned engine — delete ${root} and re-run, or set TORUS_BOOTSTRAP=network\n`,
		);
		process.exit(1);
	}
	const local = path.join(root, "node_modules", ".bin", "pi");
	if (existsSync(local)) return local;
	if (embeddedTreeBytes !== null && !networkBootstrap) {
		process.stderr.write(
			`torus: no engine available offline — delete ${root} and re-run, or set TORUS_BOOTSTRAP=network to install over the network\n`,
		);
		process.exit(1);
	}
	const pkg = path.join(root, "package.json");
	if (!existsSync(pkg)) return "pi";
	const args = payloadLockMatches(root)
		? ["ci", "--no-fund", "--no-audit", "--omit=dev", "--legacy-peer-deps"]
		: ["install", "--no-fund", "--no-audit", "--omit=dev", "--legacy-peer-deps"];
	process.stderr.write(
		`torus: ${payloadRefreshed ? "payload changed — installing" : "engine missing — bootstrapping"} (npm ${args[0]} in ${root})...\n`,
	);
	const install = spawnSync("npm", args, {
		cwd: root,
		stdio: "inherit",
	});
	if (install.status !== 0 || !existsSync(local)) {
		process.stderr.write(
			`torus: bootstrap failed — run npm ci or npm install in ${root} or set TORUS_PI_BIN\n`,
		);
		process.exit(1);
	}
	return local;
}

/**
 * Pin-drift probe with a cached verdict. Probing boots the full engine, so the
 * result is memoized in ~/.torus/runtime/.pin-drift: line 1 keys the verdict to
 * the binary's identity (absolute path, size, mtime) plus the pin, line 2
 * records the last probed version. A key hit with a matching version skips the
 * probe silently; a key hit with drift keeps warning without re-spawning. Any
 * key change (new binary or pin) re-probes and rewrites the cache. Marker
 * read/write failures fall back to probing, exactly the uncached behavior.
 */
function probePinDrift(bin, currentPin) {
	const marker = path.join(userHome(), ".torus", "runtime", ".pin-drift");
	let key = null;
	try {
		const stat = statSync(bin);
		const hash = createHash("sha256");
		hash.update(path.resolve(bin));
		hash.update(`\0${stat.size}\0${stat.mtimeMs}\0${currentPin}`);
		key = hash.digest("hex");
		const lines = readFileSync(marker, "utf8").split("\n");
		const cachedActual = (lines[1] ?? "").trim();
		if ((lines[0] ?? "").trim() === key && cachedActual !== "") {
			if (cachedActual !== currentPin) warnPinDrift(currentPin, cachedActual);
			return;
		}
	} catch {
		// missing/unreadable marker or unstat-able binary: probe uncached
	}
	const probe = spawnSync(bin, ["--version"], {
		stdio: ["ignore", "pipe", "ignore"],
		encoding: "utf8",
		timeout: 10000,
	});
	const actual = (probe.stdout ?? "").trim();
	if (probe.status !== 0 || actual.length === 0) return;
	if (actual !== currentPin) warnPinDrift(currentPin, actual);
	if (key === null) return;
	try {
		mkdirSync(path.dirname(marker), { recursive: true });
		writeFileSync(marker, `${key}\n${actual}\n`);
	} catch {
		// a failed cache write only costs the next probe
	}
}

function warnPinDrift(pin, actual) {
	if (embeddedTreeSha !== null && !networkBootstrap) {
		process.stderr.write(
			`torus: engine pin drift — the bundled tree reports pi@${actual}, the payload pins ${pin}; refusing to start. Delete ${path.join(userHome(), ".torus", "runtime")} and re-run\n`,
		);
		process.exit(1);
	}
	process.stderr.write(
		`torus: engine pin drift — package.json pins pi@${pin}, binary reports ${actual}\n`,
	);
}

const bin = resolveBinary();

if (pin) probePinDrift(bin, pin);

// V8 compile cache for the engine child: warm spawns skip recompiling the
// engine's JavaScript. Best-effort — an unwritable cache dir just runs uncached.
const compileCacheDir = path.join(userHome(), ".torus", ".cache", "compile");
try {
	mkdirSync(compileCacheDir, { recursive: true });
} catch {
	// the engine runs fine without a compile cache
}

const child = spawn(bin, ["--extension", root, ...engineArgv], {
	stdio: "inherit",
	env: {
		...process.env,
		NODE_COMPILE_CACHE: compileCacheDir,
		TORUS_ENGINE: "pi",
		TORUS_ENGINE_BIN: bin,
		TORUS_ROOT: root,
	},
});

child.on("error", (err) => {
	process.stderr.write(`torus: failed to start pi${pin ? `@${pin}` : ""}: ${err.message}\n`);
	process.stderr.write(
		`torus: install it (npm i -D @earendil-works/pi-coding-agent${pin ? `@${pin}` : ""}) or set TORUS_PI_BIN\n`,
	);
	process.exit(1);
});
child.on("exit", (code, signal) => {
	if (code !== null) process.exit(code);
	if (signal) process.exit(signal === "SIGTERM" ? 143 : 130);
	process.exit(1);
});
