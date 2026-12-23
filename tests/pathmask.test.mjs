import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const HOME_SANDBOX = mkdtempSync(path.join(tmpdir(), "torus-mask-home-"));
const WT_ROOT = path.join(HOME_SANDBOX, "worktrees");
const repo = mkdtempSync(path.join(tmpdir(), "torus-mask-repo-"));

process.env["TORUS_HOME"] = HOME_SANDBOX;
process.env["TORUS_WORKTREES_ROOT"] = WT_ROOT;

const sh = (cwd, args) =>
	spawnSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
		encoding: "utf8",
	});

before(() => {
	writeFileSync(path.join(repo, "a.txt"), "x\n");
	assert.equal(sh(repo, ["init", "-q"]).status, 0);
	assert.equal(sh(repo, ["add", "."]).status, 0);
	assert.equal(sh(repo, ["commit", "-qm", "init"]).status, 0);
});

after(() => {
	rmSync(repo, { recursive: true, force: true });
	rmSync(HOME_SANDBOX, { recursive: true, force: true });
	delete process.env["TORUS_HOME"];
	delete process.env["TORUS_WORKTREES_ROOT"];
	delete process.env["TORUS_STATE_DIR"];
});

const { displayPath, maskPath, maskText, projectKey, projectKeyFor, projectStateDir } =
	await import("../extensions/fsutil.ts");

// projectKeyFor() keys a linked worktree on its MAIN checkout, so the
// fixture is a real git worktree under the root built from repo's key.
const worktreeRoot = path.join(WT_ROOT, projectKey(repo));
const worktree = path.join(worktreeRoot, "feat", "mask");

before(() => {
	assert.equal(sh(repo, ["worktree", "add", "-q", "-b", "feat/mask", worktree]).status, 0);
	assert.ok(existsSync(path.join(worktree, "a.txt")));
});

const stateDir = projectStateDir();

test("maskPath collapses the state dir to $TORUS_STATE_DIR", () => {
	assert.equal(
		maskPath(path.join(stateDir, "work", "plan.md"), repo),
		`$TORUS_STATE_DIR${path.sep}work${path.sep}plan.md`,
	);
});

test("maskPath collapses the project worktree root to $TORUS_WORKTREE/<branch>", () => {
	assert.equal(
		maskPath(path.join(worktree, "src", "index.ts"), worktree),
		`$TORUS_WORKTREE${path.sep}feat${path.sep}mask${path.sep}src${path.sep}index.ts`,
	);
});

test("maskPath renders another project's worktree paths in the $TORUS_HOME form", () => {
	const other = path.join(WT_ROOT, "--some-other-repo--", "feat", "x", "src", "a.ts");
	assert.equal(
		maskPath(other, worktree),
		`$TORUS_HOME${path.sep}worktrees${path.sep}--some-other-repo--${path.sep}feat${path.sep}x${path.sep}src${path.sep}a.ts`,
	);
});

test("maskPath falls back to displayPath rules ($TORUS_HOME) for non-state torus paths", () => {
	assert.equal(
		maskPath(path.join(HOME_SANDBOX, "memory", "x.md"), repo),
		displayPath(path.join(HOME_SANDBOX, "memory", "x.md")),
	);
});

test("maskPath shortens other OS-home paths to ~/…", () => {
	const file = path.join(homedir(), "Development", "some-repo", "src", "a.ts");
	assert.equal(maskPath(file, repo), `~${path.sep}${path.relative(homedir(), file)}`);
});

test("maskPath passes unrelated and relative paths through unchanged", () => {
	assert.equal(maskPath("/etc/hosts", repo), "/etc/hosts");
	assert.equal(maskPath("src/a.ts", repo), "src/a.ts");
	assert.equal(maskPath("", repo), "");
});

test("maskText masks roots inside command strings", () => {
	const script = path.join(worktree, "scripts", "build.ts");
	const cmd = `cd "${stateDir}" && node ${script} --cache ${path.join(stateDir, "cache")}`;
	const masked = maskText(cmd, worktree);
	assert.ok(masked.includes(`cd "$TORUS_STATE_DIR"`), masked);
	assert.ok(
		masked.includes(
			`node $TORUS_WORKTREE${path.sep}feat${path.sep}mask${path.sep}scripts${path.sep}build.ts`,
		),
		masked,
	);
	assert.ok(masked.includes(`--cache $TORUS_STATE_DIR${path.sep}cache`), masked);
	assert.ok(!masked.includes(stateDir) && !masked.includes(worktree), masked);
});

test("maskText replaces bare roots and OS home, but keeps path-name boundaries", () => {
	assert.equal(maskText(`ls ${stateDir}`, worktree), "ls $TORUS_STATE_DIR");
	assert.equal(maskText(`cd ${homedir()}/Development/x`, worktree), "cd ~/Development/x");
	// A name that only shares the state root as a string prefix must not gain
	// the state alias (the boundary lookahead blocks the mid-name match).
	const twin = maskText(`ls ${stateDir}-twin${path.sep}x`, worktree);
	assert.ok(!twin.includes("$TORUS_STATE_DIR-"), twin);
	assert.equal(maskText("npm test", worktree), "npm test");
	assert.equal(maskText("", worktree), "");
});

test("displayPath keeps the copy-pasteable $TORUS_* env forms", () => {
	assert.equal(
		displayPath(path.join(stateDir, "logs", "x.log")),
		`$TORUS_STATE_DIR${path.sep}logs${path.sep}x.log`,
	);
	assert.equal(
		displayPath(path.join(worktree, "src", "index.ts")),
		`$TORUS_HOME${path.sep}worktrees${path.sep}${projectKey(repo)}${path.sep}feat${path.sep}mask${path.sep}src${path.sep}index.ts`,
	);
});

// edit renders its own shell: its success/error color is the background of
// the Box the engine's edit renderers build in renderCall and refill in
// renderResult through context.state. The row is therefore driven through the
// engine's real ToolExecutionComponent, not the renderer slots alone.
const { ToolExecutionComponent, createEditToolDefinition, initTheme } = await import(
	"@earendil-works/pi-coding-agent"
);
const { stripTerminalSequences } = await import("@earendil-works/pi-tui");
initTheme("dark");

const registered = new Map();
const { registerPathmask } = await import("../extensions/pathmask/index.ts");
registerPathmask({ registerTool: (tool) => registered.set(tool.name, tool) });

// pathmask masks against process.cwd(), so the sample sits under that
// project's worktree root, which renders as $TORUS_WORKTREE/….
const rowDir = path.join(WT_ROOT, projectKeyFor(process.cwd()), "row");
const rowSample = path.join(rowDir, "sample.txt");
const maskedRowSample = `$TORUS_WORKTREE${path.sep}row${path.sep}sample.txt`;

/** The first SGR background on a line; the edit Box paints one on every line. */
const backgroundOf = (line) => line?.match(/^\x1b\[(48;(?:\d+;)*\d+)m/)?.[1];
const isEditHeader = (line) => /^\s*edit\s/.test(stripTerminalSequences(line));
const editHeaderLine = (lines) => lines.find(isEditHeader);
/** A rendered line other than the header with visible text: the preview or result body. */
const hasBody = (lines) =>
	lines.some((line) => stripTerminalSequences(line).trim().length > 0 && !isEditHeader(line));

/** Drive one edit call through the engine's row: streamed diff preview, then the result. */
async function settleEditRow(definition, edits) {
	mkdirSync(rowDir, { recursive: true });
	writeFileSync(rowSample, "const a = 1;\nconst b = 2;\n");
	const args = { path: rowSample, edits };
	const component = new ToolExecutionComponent(
		"edit",
		"row",
		args,
		{},
		definition,
		{ requestRender() {} },
		rowDir,
	);
	component.markExecutionStarted();
	component.setArgsComplete();
	for (let i = 0; i < 400 && !hasBody(component.render(200)); i++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	const call = component.render(200);
	let result;
	try {
		result = {
			...(await definition.execute("row", args, undefined, undefined, { cwd: rowDir })),
			isError: false,
		};
	} catch (error) {
		result = { content: [{ type: "text", text: error.message }], isError: true };
	}
	component.updateResult(result);
	return { call, settled: component.render(200) };
}

test("the pathmask edit row keeps the engine's success color", async () => {
	const edits = [{ oldText: "const a = 1;", newText: "const a = 100;" }];
	const engine = await settleEditRow(createEditToolDefinition(rowDir), edits);
	const masked = await settleEditRow(registered.get("edit"), edits);
	const success = backgroundOf(editHeaderLine(engine.settled));
	assert.ok(success, "the engine's own edit row paints a success background");
	assert.ok(hasBody(masked.call), "the streamed diff preview renders under pathmask");
	assert.equal(backgroundOf(editHeaderLine(masked.call)), success);
	assert.equal(backgroundOf(editHeaderLine(masked.settled)), success);
	const header = stripTerminalSequences(editHeaderLine(masked.settled));
	assert.ok(header.includes(`${maskedRowSample} (1 edit)`), header);
	assert.ok(!header.includes(WT_ROOT), header);
});

test("the pathmask edit row keeps the engine's error color", async () => {
	const edits = [{ oldText: "const missing = 0;", newText: "const c = 3;" }];
	const engine = await settleEditRow(createEditToolDefinition(rowDir), edits);
	const masked = await settleEditRow(registered.get("edit"), edits);
	const error = backgroundOf(editHeaderLine(engine.settled));
	assert.ok(error, "the engine's own edit row paints an error background");
	const engineSuccess = await settleEditRow(createEditToolDefinition(rowDir), [
		{ oldText: "const a = 1;", newText: "const a = 100;" },
	]);
	const success = backgroundOf(editHeaderLine(engineSuccess.settled));
	assert.notEqual(error, success, "the error color is its own, not a stale success");
	assert.equal(backgroundOf(editHeaderLine(masked.call)), error);
	assert.equal(backgroundOf(editHeaderLine(masked.settled)), error);
	// The result renderer rebuilds the header from the raw path on error.
	const header = stripTerminalSequences(editHeaderLine(masked.settled));
	assert.ok(header.includes(maskedRowSample), header);
	assert.ok(!header.includes(WT_ROOT), header);
});
