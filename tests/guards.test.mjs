import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

// Sandbox the torus home before extensions load: the foreign-state-key tests
// exercise projectStateDir()/torusHome() against planted keys, never real state.
process.env.TORUS_HOME = mkdtempSync(path.join(tmpdir(), "torus-guards-"));

const {
	dumpBlockReason,
	foreignStateDirBlockReason,
	foreignStateWriteReason,
	hasSymlinkInPath,
	isBareFileDump,
	isMemoryStoreMutation,
	isTeamMailboxMutation,
	mailboxMutationBlockReason,
	recoveryGuidance,
	rewriteSimilarity,
	writeBlockReason,
} = await import("../extensions/guards/index.ts");
const { truncateText } = await import("../extensions/text.ts");
const { _readCacheStats, projectStateDir } = await import("../extensions/fsutil.ts");

test("foreign state key guard: twin-creating bash writes blocked; env-var paths, reads, and cleanup stay open", () => {
	const root = path.join(process.env["TORUS_HOME"], "state");
	const canonical = "--var-home-x-github.com-tankdonut-demo--";
	const twin = "--var-home-x-github-com-tankdonut-demo--";
	const block = (cmd) => foreignStateDirBlockReason(cmd, root, canonical);
	assert.match(block(`mkdir -p ~/.torus/state/${twin}/plans/gates`), /foreign state key/);
	assert.match(
		block(`mkdir -p ${root}/${twin}/plans`),
		/foreign state key/,
		"absolute spelling caught too",
	);
	assert.match(
		block(`echo verdict > ~/.torus/state/${twin}/plans/gates/x.gate.md`),
		/\$TORUS_STATE_DIR/,
		"reason teaches the env-var form",
	);
	assert.ok(
		block(`tee ~/.torus/state/${twin}/plans/x.md <<< body`) !== null,
		"tee truncating into a twin",
	);
	assert.ok(
		block(`cp $TORUS_STATE_DIR/plans/a.md ~/.torus/state/${twin}/plans/`) !== null,
		"copy in",
	);
	assert.ok(block(`sed -i s/a/b/ ~/.torus/state/${twin}/plans/a.md`) !== null, "in-place edit");
	assert.equal(
		block(`mkdir -p $TORUS_STATE_DIR/plans/gates`),
		null,
		"env-var literal always correct",
	);
	assert.equal(
		block(`mkdir -p ${root}/${canonical}/plans`),
		null,
		"canonical key is this project's",
	);
	assert.equal(
		block(`mv ~/.torus/state/${twin}/plans/a.md $TORUS_STATE_DIR/plans/`),
		null,
		"move out reconciles",
	);
	assert.equal(block(`cat ~/.torus/state/${twin}/plans/a.md > $TORUS_STATE_DIR/plans/a.md`), null);
	assert.equal(block(`rm -rf ~/.torus/state/${twin}`), null, "cleanup stays open");
	assert.equal(block(`ls ${root}`), null);
});

test("foreign state key guard: reuniting another project's twin with its dotted original stays open", () => {
	const root = path.join(process.env["TORUS_HOME"], "state");
	const block = (cmd) =>
		foreignStateDirBlockReason(cmd, root, "--var-home-x-github.com-tankdonut-torus--");
	const otherTwin = "--var-home-y-github-com-tankdonut-haf--";
	const otherReal = "--var-home-y-github.com-tankdonut-haf--";
	assert.equal(
		block(`mv ${root}/${otherTwin}/plans/a.md ${root}/${otherReal}/plans/`),
		null,
		"dotted original is a legitimate destination",
	);
	assert.ok(
		block(`cp ${root}/${otherReal}/plans/a.md ${root}/${otherTwin}/plans/`) !== null,
		"the misfile direction into the dashed twin still blocks",
	);
});

test("foreign state key guard catches the real incident shape: keys containing s, via every root spelling", () => {
	const root = path.join(process.env["TORUS_HOME"], "state");
	const canonical = "--var-home-white-Development-github.com-tankdonut-torus--";
	const twin = "--var-home-white-Development-github-com-tankdonut-torus--";
	const block = (cmd) => foreignStateDirBlockReason(cmd, root, canonical);
	assert.ok(block(`mkdir -p ~/.torus/state/${twin}/plans/gates`) !== null, "tilde spelling");
	assert.ok(block(`echo v > ${root}/${twin}/plans/gates/x.gate.md`) !== null, "absolute spelling");
	assert.ok(block(`cp x.md $TORUS_HOME/state/${twin}/plans/`) !== null, "env-home spelling");
	assert.equal(block(`mkdir -p ${root}/${canonical}/plans`), null);
});

test("foreignStateWriteReason: write-tool twin targets blocked; canonical and outside pass", () => {
	const root = path.join(process.env["TORUS_HOME"], "state");
	const foreign = path.join(root, "--var-phantom-project--", "plans", "p.md");
	assert.match(foreignStateWriteReason(foreign), /foreign state key/);
	assert.equal(foreignStateWriteReason(path.join(projectStateDir(), "plans", "p.md")), null);
	assert.equal(foreignStateWriteReason("/tmp/elsewhere/p.md"), null);
});

test("truncateText: under cap untouched; over cap keeps head+tail and reports omission", () => {
	const short = "a".repeat(100);
	assert.equal(truncateText(short, 1000), short);
	const long = `${"H".repeat(6000)}MIDDLE${"T".repeat(6000)}`;
	const out = truncateText(long, 1000);
	assert.match(out, /truncation\] \d+ bytes omitted/);
	assert.ok(out.startsWith("H".repeat(600)));
	assert.ok(out.endsWith("T".repeat(250)));
	assert.ok(!out.includes("MIDDLE"));
});

test("isMemoryStoreMutation: mutating git on the store blocked, read-only and foreign repos allowed", () => {
	const store = "/home/u/.torus/memory";
	assert.equal(isMemoryStoreMutation(`git -C ${store} commit -m tidy`, store), true);
	assert.equal(
		isMemoryStoreMutation(`git -C ${store} add -A && git -C ${store} commit`, store),
		true,
	);
	assert.equal(isMemoryStoreMutation("cd ~/.torus/memory && git rebase -i main", store), true);
	assert.equal(
		isMemoryStoreMutation(`git -C ${store} log --oneline -5`, store),
		false,
		"read-only inspection stays open",
	);
	assert.equal(isMemoryStoreMutation(`git -C ${store} status`, store), false);
	assert.equal(
		isMemoryStoreMutation("git commit -m 'repo work'", store),
		false,
		"foreign repo without store reference",
	);
	assert.equal(isMemoryStoreMutation(`git -C ${store} commit --no-verify -m x`, store), true);
	assert.equal(
		isMemoryStoreMutation("echo x >> ~/.torus/memory/entries/new.md", store),
		true,
		"redirect needle form",
	);
	assert.equal(isMemoryStoreMutation(`rm ${store}/entries/stale.md`, store), true);
	assert.equal(isMemoryStoreMutation("sed -i s/a/b/ ~/.torus/memory/profile.md", store), true);
	assert.equal(
		isMemoryStoreMutation("cat ~/.torus/memory/entries/e.md", store),
		false,
		"reads are not mutations",
	);
});

test("isTeamMailboxMutation: truncating or destructive writes to team mailboxes blocked; appends and reads stay open", () => {
	const root = "/home/u/.torus/state";
	const inbox = `${root}/--k--/teams/t1/mailboxes/alice/inbox.md`;
	const outbox = `${root}/--k--/teams/t1/mailboxes/alice/outbox.md`;
	assert.equal(
		isTeamMailboxMutation(`echo x > ${inbox}`, root),
		true,
		"single > truncates the inbox",
	);
	assert.equal(isTeamMailboxMutation(`rm ${inbox}`, root), true);
	assert.equal(isTeamMailboxMutation(`sed -i s/a/b/ ${outbox}`, root), true);
	assert.equal(isTeamMailboxMutation(`truncate -s 0 ${inbox}`, root), true);
	assert.equal(isTeamMailboxMutation(`mv ${inbox} /tmp/old.md`, root), true);
	assert.equal(
		isTeamMailboxMutation(`echo x >> ${inbox}`, root),
		false,
		">> is how mail is delivered",
	);
	assert.equal(isTeamMailboxMutation(`cat ${inbox}`, root), false, "reads are open");
	assert.equal(
		isTeamMailboxMutation("echo x > src/index.ts", root),
		false,
		"redirect target outside the teams root",
	);
	assert.equal(isTeamMailboxMutation("node script.sh > out.log", root), false);
	assert.equal(
		isTeamMailboxMutation(`cmd 2> ${inbox}`, root),
		false,
		"fd redirects are not the truncating form",
	);
	assert.equal(isTeamMailboxMutation(`cmd &> ${inbox}`, root), false);
	assert.equal(isTeamMailboxMutation("cmd 2> err.txt", root), false);
	assert.equal(
		isTeamMailboxMutation(`mkdir -p ${root}/--k--/teams/t1/mailboxes/bob`, root),
		false,
		"creating a mailbox directory touches no mail",
	);
	assert.equal(
		isTeamMailboxMutation(
			"echo x > /elsewhere/state/--k--/teams/t1/mailboxes/alice/inbox.md",
			root,
		),
		false,
		"foreign state root",
	);
	const reason = mailboxMutationBlockReason(`echo x > ${inbox}`, root);
	assert.ok(reason?.includes(inbox), "block reason names the mailbox path");
});

test("isTeamMailboxMutation: literal $TORUS_STATE_DIR and $TORUS_HOME/state prefixes match before the shell expands them", () => {
	const root = "/home/u/.torus/state";
	const stateDirForm = "$TORUS_STATE_DIR/--k--/teams/t1/mailboxes/alice/inbox.md";
	const homeForm = "$TORUS_HOME/state/--k--/teams/t1/mailboxes/alice/inbox.md";
	assert.equal(
		isTeamMailboxMutation(`echo x > ${stateDirForm}`, root),
		true,
		"single > through the unexpanded $TORUS_STATE_DIR form truncates",
	);
	assert.equal(
		isTeamMailboxMutation(`echo x >> ${stateDirForm}`, root),
		false,
		">> delivery through the same form stays open",
	);
	assert.equal(
		isTeamMailboxMutation(`echo x > ${homeForm}`, root),
		true,
		"single > through the unexpanded $TORUS_HOME/state form truncates",
	);
	assert.equal(
		isTeamMailboxMutation(`echo x >> ${homeForm}`, root),
		false,
		">> delivery through the $TORUS_HOME/state form stays open",
	);
	assert.equal(
		isTeamMailboxMutation(`rm ${stateDirForm}`, root),
		true,
		"verb detection fires through the env-var form too",
	);
});

test("isTeamMailboxMutation: dd of= and sed --in-place truncate; appending tee delivers like >>", () => {
	const root = "/home/u/.torus/state";
	const inbox = `${root}/--k--/teams/t1/mailboxes/alice/inbox.md`;
	assert.equal(
		isTeamMailboxMutation(`dd if=/dev/null of=${inbox}`, root),
		true,
		"dd with of= aimed at the mailbox truncates it",
	);
	assert.equal(
		isTeamMailboxMutation(`dd if=${inbox} of=/tmp/copy.md`, root),
		false,
		"dd reading the mailbox (of= elsewhere) stays open",
	);
	assert.equal(
		isTeamMailboxMutation(`sed --in-place s/a/b/ ${inbox}`, root),
		true,
		"sed --in-place rewrites the mailbox in place",
	);
	assert.equal(
		isTeamMailboxMutation(`sed s/a/b/ ${inbox}`, root),
		false,
		"plain sed streams the mailbox to stdout",
	);
	assert.equal(
		isTeamMailboxMutation(`echo hi | tee -a ${inbox}`, root),
		false,
		"tee -a has the same append semantics as >>",
	);
	assert.equal(
		isTeamMailboxMutation(`echo hi | tee --append ${inbox}`, root),
		false,
		"tee --append has the same append semantics as >>",
	);
	assert.equal(
		isTeamMailboxMutation(`echo hi | tee ${inbox}`, root),
		true,
		"plain tee truncates the mailbox",
	);
	assert.equal(
		isTeamMailboxMutation(`echo hi | tee -a ${inbox} && rm ${inbox}`, root),
		true,
		"an appending tee does not mask other mutating verbs",
	);
});

test("isBareFileDump: only plain absolute-file cat/head/tail/less/more of real files", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "torus-guards-"));
	const file = path.join(dir, "x.txt");
	writeFileSync(file, "content\n");
	assert.equal(isBareFileDump(`cat ${file}`), true);
	assert.equal(isBareFileDump(`head -40 ${file}`), true);
	assert.equal(isBareFileDump(`tail -n 5 ${file}`), true);
	assert.equal(isBareFileDump(`cat ${file} | grep x`), false);
	assert.equal(isBareFileDump("cat relative/x.txt"), false);
	assert.equal(isBareFileDump(`cat ${path.join(dir, "missing.txt")}`), false);
	assert.equal(isBareFileDump(`python3 ${file}`), false);
});

test("rewriteSimilarity: identical rewrites score 1, disjoint score 0", () => {
	const disk = "a\nb\nc\nd\ne\n";
	assert.equal(rewriteSimilarity(disk, disk), 1);
	assert.equal(rewriteSimilarity(disk, "x\ny\nz\nw\nv\n"), 0);
	const mixed = rewriteSimilarity(disk, "a\nb\nc\nx\ny\n");
	assert.ok(mixed > 0.5 && mixed < 0.7, `mixed similarity out of range: ${mixed}`);
});

test("recoveryGuidance: edit and json variants are distinct, actionable", () => {
	const edit = recoveryGuidance("edit");
	const json = recoveryGuidance("json");
	assert.match(edit, /hashline_edit/);
	assert.match(json, /jq/);
	assert.notEqual(edit, json);
});

test("hasSymlinkInPath: symlinked component anywhere in the path is flagged; real nested paths are not", () => {
	const base = realpathSync(tmpdir());
	const dir = mkdtempSync(path.join(base, "torus-guards-"));
	const outsideDir = mkdtempSync(path.join(base, "torus-outside-"));
	const outside = path.join(outsideDir, "secret.txt");
	writeFileSync(outside, "secret\n");
	symlinkSync(outside, path.join(dir, "escape"));
	mkdirSync(path.join(dir, "real", "nested"), { recursive: true });
	symlinkSync(path.join(dir, "real"), path.join(dir, "linkdir"));
	assert.equal(hasSymlinkInPath(path.join(dir, "escape")), true, "final component is a symlink");
	assert.equal(
		hasSymlinkInPath(path.join(dir, "linkdir", "nested", "newfile")),
		true,
		"intermediate directory is a symlink, trailing component does not exist yet",
	);
	assert.equal(
		hasSymlinkInPath(path.join(dir, "real", "nested", "file")),
		false,
		"real nested path with no symlinks",
	);
});

test("writeBlockReason: symlinked write targets blocked, real nested targets allowed", () => {
	const base = realpathSync(tmpdir());
	const dir = mkdtempSync(path.join(base, "torus-guards-"));
	const outsideDir = mkdtempSync(path.join(base, "torus-outside-"));
	const outside = path.join(outsideDir, "secret.txt");
	writeFileSync(outside, "secret\n");
	symlinkSync(outside, path.join(dir, "escape"));
	mkdirSync(path.join(dir, "real", "nested"), { recursive: true });
	symlinkSync(path.join(dir, "real"), path.join(dir, "linkdir"));
	assert.match(
		String(writeBlockReason(path.join(dir, "escape"), "payload\n")),
		/symbolic link in path/,
		"write target is itself a symlink",
	);
	assert.match(
		String(writeBlockReason(path.join(dir, "linkdir", "nested", "newfile"), "payload\n")),
		/symbolic link in path/,
		"symlink as an intermediate directory component",
	);
	assert.equal(
		writeBlockReason(path.join(dir, "real", "nested", "file"), "payload\n"),
		null,
		"real nested target with no symlinks is allowed (no false positive)",
	);
});

test("writeBlockReason: one disk read per unchanged target; a rewrite invalidates and the new content is seen", () => {
	const base = realpathSync(tmpdir());
	const dir = mkdtempSync(path.join(base, "torus-guards-cache-"));
	const file = path.join(dir, "target.md");
	const linesA = [];
	for (let i = 0; i < 12; i++) linesA.push(`alpha line ${i}`);
	const diskA = `${linesA.join("\n")}\n`;
	const linesB = [];
	for (let i = 0; i < 12; i++) linesB.push(`beta line ${i}`);
	const nextB = `${linesB.join("\n")}\n`;
	writeFileSync(file, diskA, "utf8");

	const before = _readCacheStats();
	assert.equal(
		writeBlockReason(file, nextB),
		null,
		"disjoint rewrite of an existing multi-line target proceeds",
	);
	const afterFirst = _readCacheStats();
	assert.equal(afterFirst.misses, before.misses + 1, "first call reads the target exactly once");

	assert.equal(writeBlockReason(file, nextB), null, "second look at the unchanged target");
	const afterSecond = _readCacheStats();
	assert.equal(afterSecond.misses, afterFirst.misses, "unchanged target: no re-read");
	assert.ok(afterSecond.hits >= afterFirst.hits + 1, "second call is served from the cache");

	writeFileSync(file, nextB, "utf8");
	const reason = writeBlockReason(file, nextB);
	assert.match(
		String(reason),
		/% identical/,
		"rewrite now near-identical — proof the NEW disk content was read, not the stale cache",
	);
	const afterThird = _readCacheStats();
	assert.equal(
		afterThird.misses,
		afterSecond.misses + 1,
		"rewritten target: cache invalidated, re-read",
	);
});

test("dumpBlockReason: cat through a symlink is blocked with the symlink reason, real files keep the read-tool reason", () => {
	const base = realpathSync(tmpdir());
	const dir = mkdtempSync(path.join(base, "torus-guards-"));
	const outsideDir = mkdtempSync(path.join(base, "torus-outside-"));
	const outside = path.join(outsideDir, "secret.txt");
	writeFileSync(outside, "secret\n");
	symlinkSync(outside, path.join(dir, "escape"));
	const realFile = path.join(dir, "x.txt");
	writeFileSync(realFile, "content\n");
	assert.match(
		dumpBlockReason(`cat ${path.join(dir, "escape")}`),
		/symbolic link in path/,
		"read-dump of an absolute path through a symlink",
	);
	assert.ok(!/symbolic link/.test(String(dumpBlockReason(`cat ${realFile}`))));
	assert.equal(dumpBlockReason("cat relative/x.txt"), null);
});

test("bypass mode: the guards extension registers no handlers", async () => {
	const prev = process.env.TORUS_PERMISSION_MODE;
	process.env.TORUS_PERMISSION_MODE = "bypass";
	const registered = [];
	const pi = { on: (name) => registered.push(name) };
	try {
		(await import("../extensions/guards/index.ts")).default(pi);
		assert.equal(registered.length, 0, "bypass sessions load no guard handlers");
	} finally {
		if (prev === undefined) delete process.env.TORUS_PERMISSION_MODE;
		else process.env.TORUS_PERMISSION_MODE = prev;
	}
});
