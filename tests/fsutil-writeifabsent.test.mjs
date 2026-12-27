import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// writeFileIfAbsent is the creation-only write for predictable paths: a
// dangling symlink at the target is an occupied name, so an
// existsSync-guarded writeFileSync would follow the link and write wherever
// it points. Fixtures isolate TORUS_HOME so the real-site probe (team
// mailbox init) resolves teams under the sandbox, same as tests/team-mail.test.mjs.
const home = mkdtempSync(path.join(tmpdir(), "torus-fsutil-writeifabsent-"));
process.env["TORUS_HOME"] = home;
delete process.env["TORUS_ENGINE_CHILD"];
delete process.env["TORUS_STATE_DIR"];
delete process.env["TORUS_SCRATCH_DIR"];

const fsutil = await import("../extensions/fsutil.ts");
const runtime = await import("../extensions/team/team-runtime.ts");

after(() => {
	rmSync(home, { recursive: true, force: true });
});

function sandbox() {
	return mkdtempSync(path.join(tmpdir(), "torus-writeifabsent-"));
}

test("writeFileIfAbsent refuses to write through a dangling symlink", () => {
	const dir = sandbox();
	const victim = path.join(dir, "outside", "victim.txt");
	const link = path.join(dir, "target.md");
	symlinkSync(victim, link);
	const result = fsutil.writeFileIfAbsent(link, "planted");
	assert.deepEqual(result, { wrote: false });
	assert.equal(existsSync(victim), false, "must not create the link's destination");
	assert.equal(
		lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(),
		true,
		"link must remain in place, still dangling",
	);
});

test("writeFileIfAbsent creates an absent path", () => {
	const dir = sandbox();
	const target = path.join(dir, "nested", "created.md");
	const result = fsutil.writeFileIfAbsent(target, "content");
	assert.deepEqual(result, { wrote: true });
	assert.equal(readFileSync(target, "utf8"), "content");
});

test("writeFileIfAbsent leaves an existing regular file untouched", () => {
	const dir = sandbox();
	const target = path.join(dir, "file.md");
	writeFileSync(target, "original", "utf8");
	const result = fsutil.writeFileIfAbsent(target, "replacement");
	assert.deepEqual(result, { wrote: false });
	assert.equal(readFileSync(target, "utf8"), "original");
});

test("team mailbox init must not write through a dangling inbox.md symlink", () => {
	const dir = path.join(runtime.teamDir("probe"), "mailboxes", "mallory");
	const victim = path.join(home, "teams-probe-victim.md");
	mkdirSync(dir, { recursive: true });
	symlinkSync(victim, path.join(dir, "inbox.md"));
	runtime.memberMailbox("probe", "mallory");
	assert.equal(existsSync(victim), false, "mailbox init must not follow the planted link");
	assert.equal(
		lstatSync(path.join(dir, "inbox.md"), { throwIfNoEntry: false })?.isSymbolicLink(),
		true,
		"inbox.md must remain the dangling link",
	);
	assert.equal(
		readFileSync(path.join(dir, "outbox.md"), "utf8"),
		"",
		"outbox.md still initialized",
	);
});
