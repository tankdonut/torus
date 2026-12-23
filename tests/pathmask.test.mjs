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

test("maskText also masks the ~-shortened form the engine's headers print", () => {
	// The sandbox TORUS_HOME sits outside the OS home, so only a root moved
	// under it has a ~ form at all.
	process.env["TORUS_WORKTREES_ROOT"] = path.join(homedir(), ".torus-mask-wt");
	try {
		const root = path.join(homedir(), ".torus-mask-wt", projectKey(repo));
		assert.equal(
			maskText(`read ~${root.slice(homedir().length)}${path.sep}x.ts`, repo),
			`read $TORUS_WORKTREE${path.sep}x.ts`,
		);
		assert.equal(
			maskText(`read ${root}${path.sep}x.ts`, repo),
			`read $TORUS_WORKTREE${path.sep}x.ts`,
		);
	} finally {
		process.env["TORUS_WORKTREES_ROOT"] = WT_ROOT;
	}
	assert.equal(maskText("ls ~/Development/x", worktree), "ls ~/Development/x");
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

// Every built-in row is driven through the engine's real ToolExecutionComponent,
// so the masked header is compared with the engine's own header line, byte for
// byte, terminal sequences included: pathmask rewrites only the path text and
// keeps the engine's colors, read's line range, hyperlinks, and previews.
const {
	ToolExecutionComponent,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	initTheme,
} = await import("@earendil-works/pi-coding-agent");
const { setCapabilityOverrides, stripTerminalSequences } = await import("@earendil-works/pi-tui");
const { rewritePlainRuns } = await import("../extensions/text.ts");
initTheme("dark");
// Terminals with OSC 8 get the path as a hyperlink; the engine's href must survive masking.
setCapabilityOverrides({ hyperlinks: true });

const registered = new Map();
const { registerPathmask } = await import("../extensions/pathmask/index.ts");
registerPathmask({ registerTool: (tool) => registered.set(tool.name, tool) });

// pathmask masks against process.cwd(), so the sample sits under that
// project's worktree root, which renders as $TORUS_WORKTREE/….
const rowDir = path.join(WT_ROOT, projectKeyFor(process.cwd()), "row");
const maskedRowDir = `$TORUS_WORKTREE${path.sep}row`;
const rowSample = path.join(rowDir, "sample.txt");
const maskedRowSample = `${maskedRowDir}${path.sep}sample.txt`;

/** The engine's row for one tool call, rendered with the call complete and nothing executed. */
const renderCallRow = (definition, toolName, args) => {
	const component = new ToolExecutionComponent(
		toolName,
		"row",
		args,
		{},
		definition,
		{ requestRender() {} },
		rowDir,
	);
	component.setArgsComplete();
	// Wide enough for the engine's unwrapped raw-path headers: a wrapped one spans lines.
	return component.render(600);
};

/** A rendered line's text, unstyled and unpadded. */
const plain = (line) => stripTerminalSequences(line ?? "").trim();

/** The first line whose text names `fragment`. */
const lineWith = (lines, fragment) => lines.find((line) => plain(line).includes(fragment));

/**
 * `line` with each `[from, to]` pair swapped in its printable runs only, the
 * way the engine's own header reads once its path text is masked: the OSC 8
 * href keeps the real path in both.
 */
const withSwaps = (line, swaps) =>
	rewritePlainRuns(line, (run) =>
		swaps.reduce((text, [from, to]) => text.split(from).join(to), run),
	);

const isEditHeader = (line) => /^edit\s/.test(plain(line));

/** A rendered line other than the header with visible text: a preview or result body. */
const hasBody = (lines, isHeader) =>
	lines.some((line) => plain(line).length > 0 && !isHeader(line));

/** A rendered line without the row's width padding: the Box pads a shorter masked header further. */
const unpadded = (line) => line.replace(/ +(?=(\x1b\[[0-9;]*m)*$)/, "");

/** The first SGR background on a line; the edit Box paints one on every line. */
const backgroundOf = (line) => line?.match(/^\x1b\[(48;(?:\d+;)*\d+)m/)?.[1];

const headerCases = [
	{
		name: "read",
		create: createReadToolDefinition,
		args: { path: rowSample, offset: 5, limit: 10 },
		swaps: [[rowSample, maskedRowSample]],
	},
	{
		name: "write",
		create: createWriteToolDefinition,
		args: { path: rowSample, content: "const a = 1;\n" },
		swaps: [[rowSample, maskedRowSample]],
	},
	{
		name: "bash",
		create: createBashToolDefinition,
		args: { command: `cd ${rowDir} && node ${rowSample}`, timeout: 30 },
		swaps: [[rowDir, maskedRowDir]],
	},
	{
		name: "grep",
		create: createGrepToolDefinition,
		args: { pattern: "const", path: rowDir, glob: "*.ts" },
		swaps: [[rowDir, maskedRowDir]],
	},
	{
		name: "find",
		create: createFindToolDefinition,
		args: { pattern: "*.ts", path: rowDir, limit: 5 },
		swaps: [[rowDir, maskedRowDir]],
	},
	{
		name: "ls",
		create: createLsToolDefinition,
		args: { path: rowDir, limit: 5 },
		swaps: [[rowDir, maskedRowDir]],
	},
];

for (const { name, create, args, swaps } of headerCases) {
	test(`the pathmask ${name} header is the engine's header with only the path rewritten`, () => {
		const engine = lineWith(renderCallRow(create(rowDir), name, args), swaps[0][0]);
		const lines = renderCallRow(registered.get(name), name, args);
		const masked = lineWith(lines, swaps[0][1]);
		assert.ok(engine, "the engine's row names the raw path");
		assert.ok(masked, "the masked row names the masked path");
		assert.equal(unpadded(masked), unpadded(withSwaps(engine, swaps)));
		assert.ok(!plain(lines.join("\n")).includes(WT_ROOT), lines.join("\n"));
	});
}

test("the pathmask read header keeps the engine's line range", () => {
	const lines = renderCallRow(registered.get("read"), "read", {
		path: rowSample,
		offset: 5,
		limit: 10,
	});
	assert.ok(plain(lineWith(lines, maskedRowSample)).endsWith("sample.txt:5-14"), lines.join("\n"));
});

test("the pathmask bash header keeps the command in the engine's title color", () => {
	const args = { command: `cd ${rowDir}` };
	const engine = lineWith(renderCallRow(createBashToolDefinition(rowDir), "bash", args), rowDir);
	const masked = lineWith(renderCallRow(registered.get("bash"), "bash", args), maskedRowDir);
	assert.equal(plain(masked), `$ cd ${maskedRowDir}`);
	assert.equal(unpadded(masked), unpadded(withSwaps(engine, [[rowDir, maskedRowDir]])));
});

test("the pathmask write row keeps the engine's content preview with the file's real paths", () => {
	const content = `// owns ${rowSample}\nconst a = 1;\n`;
	const lines = renderCallRow(registered.get("write"), "write", { path: rowSample, content });
	const header = lineWith(lines, "write");
	assert.ok(plain(header).includes(maskedRowSample), lines.join("\n"));
	assert.ok(
		hasBody(lines, (line) => line === header),
		lines.join("\n"),
	);
	assert.ok(plain(lineWith(lines, "// owns")).includes(rowSample), lines.join("\n"));
});

test("the pathmask header keeps the engine's OSC 8 hyperlink to the real file", () => {
	const header = lineWith(
		renderCallRow(registered.get("read"), "read", { path: rowSample }),
		maskedRowSample,
	);
	const href = header?.match(/\x1b\]8;;(file:\/\/[^\x1b]*)/)?.[1];
	assert.ok(href, header);
	assert.ok(href.endsWith(encodeURI(rowSample)), href);
});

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
	for (let i = 0; i < 400 && !hasBody(component.render(200), isEditHeader); i++) {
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

const editHeaderLine = (lines) => lines.find(isEditHeader);

test("the pathmask edit row keeps the engine's success color and header", async () => {
	const edits = [{ oldText: "const a = 1;", newText: "const a = 100;" }];
	const engine = await settleEditRow(createEditToolDefinition(rowDir), edits);
	const masked = await settleEditRow(registered.get("edit"), edits);
	const success = backgroundOf(editHeaderLine(engine.settled));
	assert.ok(success, "the engine's own edit row paints a success background");
	assert.ok(hasBody(masked.call, isEditHeader), "the streamed diff preview renders under pathmask");
	assert.equal(backgroundOf(editHeaderLine(masked.call)), success);
	assert.equal(backgroundOf(editHeaderLine(masked.settled)), success);
	const expected = unpadded(
		withSwaps(editHeaderLine(engine.settled), [[rowSample, maskedRowSample]]),
	);
	assert.equal(unpadded(editHeaderLine(masked.settled)), expected);
	assert.ok(!plain(editHeaderLine(masked.settled)).includes(WT_ROOT));
});

test("the pathmask edit row keeps the engine's error color and header", async () => {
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
	assert.equal(
		unpadded(editHeaderLine(masked.settled)),
		unpadded(withSwaps(editHeaderLine(engine.settled), [[rowSample, maskedRowSample]])),
	);
});
