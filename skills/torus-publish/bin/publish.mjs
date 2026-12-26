#!/usr/bin/env node
/**
 * publish — the CLI for extensions/tracker/cli.ts: publish a torus spec to
 * the issue tracker (GitHub through `gh`, or local markdown under
 * `docs/issues/`), read the frontier back, and claim task issues.
 *
 * Subcommands (one line per result on stdout):
 *   init                                 ensure the labels; write the pointer
 *                                         docs/agents/tracker.md when the
 *                                         repository lacks it; print kind,
 *                                         repo, and the label count
 *   publish-spec --spec <file>            lint the spec, publish it as the spec
 *   publish-tasks --spec <file>         publish every wave task the tracker lacks
 *   publish-decisions --roadmap <file>    project an initiative: the spec under
 *                                         the decision label, one task issue per
 *                                         planned or in-flight item
 *   frontier [--spec <file> | --stem <name>]
 *                                         open, unclaimed, unblocked task issues, per spec
 *   labels                                print the resolved label vocabulary,
 *                                         one `group role label` line per role
 *   edge --task <id> --blocked-by <id>    make one task issue wait on another
 *   close --task <id> [--evidence-file <path>]
 *                                         close with a dated Done comment and the evidence
 *   block --task <id> [--reason <text>]   mark the task issue a gap
 *   claim --task <id> [--as <login>]      assign the task issue
 *   state --state <role> [--category <role>]
 *                                         set a raw issue's or a task issue's triage
 *                                         state and category labels
 *   brief --evidence-file <path>          post the file as one comment under
 *                                         the AI disclaimer
 *   sync --spec <file>                    push the spec's checkbox state onto its task issues
 *
 * A command names its spec by --spec <file> or --stem <name>, an initiative
 * by --roadmap <file>, and a triage target by --issue <n> or by a spec plus
 * --task <id>; --cwd <dir> names the repository (default: the working
 * directory). Exit 0 ok or tracker off; 1 failure, unknown task, refused
 * limit; 2 usage, lint, unknown triage role, a raw issue on the local store,
 * invalid stem; 3 gh missing, too old, or not authenticated.
 *
 * Tested invocation, from any directory under plain node (no npm scripts,
 * no flags):
 *   node <skill dir>/bin/publish.mjs <command> [options]
 *
 * The CLI module is TypeScript. Node with default stripping (>=23.6,
 * 22.18+) runs it as-is; an older Node is re-exec'd once with
 * --experimental-strip-types --no-warnings. Every relative import under
 * extensions/ names the .ts file directly, so plain node resolves the graph
 * once stripping is on and no resolve hook is needed.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Pre-strip-types Node cannot load the .ts CLI module; re-exec this script
// with the flag once (the env marker prevents any loop on nodes that lack
// the flag entirely — they exit with a bad-option error instead).
if (!process.features.typescript && !process.env["TORUS_PUBLISH_BOOTSTRAPPED"]) {
	const reexec = spawnSync(
		process.execPath,
		["--experimental-strip-types", "--no-warnings", process.argv[1], ...process.argv.slice(2)],
		{ stdio: "inherit", env: { ...process.env, TORUS_PUBLISH_BOOTSTRAPPED: "1" } },
	);
	process.exit(reexec.status ?? 1);
}

const { main } = await import(
	pathToFileURL(path.join(import.meta.dirname, "..", "..", "..", "extensions", "tracker", "cli.ts"))
		.href
);
process.exitCode = await main(process.argv.slice(2), {
	cwd: process.cwd(),
	stdout: (s) => process.stdout.write(s),
	stderr: (s) => process.stderr.write(s),
});
