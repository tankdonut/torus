import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const { SeedError, seedContent } = await import("../extensions/gateway/seed.ts");

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-seed-"));
let dirCounter = 0;
after(() => {
	rmSync(tmpRoot, { force: true, recursive: true });
});

function newDir(label) {
	dirCounter += 1;
	const dir = join(tmpRoot, `${label}-${dirCounter}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** Write `content` to `rel` under `root`, creating parent directories. */
function put(root, rel, content) {
	const file = join(root, rel);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
	return file;
}

/** Build source directories holding workspace, skills, and docs seed content. */
function makeSources(root) {
	const workspace = join(root, "workspace");
	const skills = join(root, "skills");
	const docs = join(root, "docs");
	put(workspace, "AGENTS.md", "# agent instructions\n");
	put(workspace, "notes.md", "seed notes\n");
	put(workspace, "ref/deep.md", "nested seed file\n");
	put(skills, "gateway-example/SKILL.md", "---\nname: gateway-example\n---\n");
	put(docs, "guide.md", "# guide\n");
	return { workspace, skills, docs };
}

function seedFor(sources) {
	return {
		workspace: sources.workspace,
		skills: [sources.skills],
		docs: [sources.docs],
	};
}

function makeSpec(seed) {
	const spec = {
		specVersion: 1,
		agent: { name: "test-agent" },
		model: { primary: "glm-5.3-flash", fallbacks: [], compatible: [] },
		mcp: [],
	};
	if (seed !== undefined) spec.seed = seed;
	return spec;
}

test("first boot creates workspace files and copies skills/docs", () => {
	const root = newDir("first-boot");
	const sources = makeSources(join(root, "src"));
	const data = join(root, "data");

	const report = seedContent({ data, spec: makeSpec(seedFor(sources)) });

	assert.deepEqual(report.seeded, [join(data, "workspace")]);
	assert.deepEqual(report.replaced, [join(data, "skills"), join(data, "docs")]);
	assert.deepEqual(report.conflicts, []);
	assert.equal(
		readFileSync(join(data, "workspace", "AGENTS.md"), "utf8"),
		"# agent instructions\n",
	);
	assert.equal(readFileSync(join(data, "workspace", "notes.md"), "utf8"), "seed notes\n");
	assert.equal(
		readFileSync(join(data, "workspace", "ref", "deep.md"), "utf8"),
		"nested seed file\n",
	);
	assert.equal(
		readFileSync(join(data, "skills", "gateway-example", "SKILL.md"), "utf8"),
		"---\nname: gateway-example\n---\n",
	);
	assert.equal(readFileSync(join(data, "docs", "guide.md"), "utf8"), "# guide\n");
});

test("an empty workspace destination counts as first boot", () => {
	const root = newDir("empty-workspace");
	const sources = makeSources(join(root, "src"));
	const data = join(root, "data");
	mkdirSync(join(data, "workspace"), { recursive: true });

	const report = seedContent({ data, spec: makeSpec(seedFor(sources)) });

	assert.deepEqual(report.seeded, [join(data, "workspace")]);
	assert.equal(
		readFileSync(join(data, "workspace", "AGENTS.md"), "utf8"),
		"# agent instructions\n",
	);
});

test("second boot replaces skills/docs and leaves workspace persona files untouched", () => {
	const root = newDir("second-boot");
	const sources = makeSources(join(root, "src"));
	const data = join(root, "data");
	const options = { data, spec: makeSpec(seedFor(sources)) };
	seedContent(options);

	// Agent state after boot 1: a tampered skill file and an edited non-owned
	// workspace file; the seed sources themselves are unchanged.
	put(join(data, "skills"), "gateway-example/SKILL.md", "agent-tampered\n");
	put(join(data, "workspace"), "notes.md", "agent notes\n");

	const report = seedContent(options);

	assert.deepEqual(report.seeded, []);
	assert.deepEqual(report.replaced, [join(data, "skills"), join(data, "docs")]);
	assert.deepEqual(report.conflicts, []);
	assert.equal(
		readFileSync(join(data, "workspace", "AGENTS.md"), "utf8"),
		"# agent instructions\n",
	);
	assert.equal(readFileSync(join(data, "workspace", "notes.md"), "utf8"), "agent notes\n");
	assert.equal(
		readFileSync(join(data, "skills", "gateway-example", "SKILL.md"), "utf8"),
		"---\nname: gateway-example\n---\n",
	);
});

test("agent-edited AGENTS.md survives with a conflict report entry", () => {
	const root = newDir("agent-edit");
	const sources = makeSources(join(root, "src"));
	const data = join(root, "data");
	seedContent({ data, spec: makeSpec(seedFor(sources)) });

	writeFileSync(join(data, "workspace", "AGENTS.md"), "# agent persona\n");
	put(join(root, "src", "workspace"), "AGENTS.md", "# updated instructions\n");

	const report = seedContent({ data, spec: makeSpec(seedFor(sources)) });

	assert.deepEqual(report.seeded, []);
	assert.equal(readFileSync(join(data, "workspace", "AGENTS.md"), "utf8"), "# agent persona\n");
	assert.equal(report.conflicts.length, 1);
	assert.equal(report.conflicts[0].path, join(data, "workspace", "AGENTS.md"));
	assert.match(report.conflicts[0].detail, /AGENTS\.md/);
});

test("replace semantics: a skills file absent from the new source is removed on the second boot", () => {
	const root = newDir("replace");
	const sources = makeSources(join(root, "src"));
	const data = join(root, "data");
	const options = { data, spec: makeSpec(seedFor(sources)) };
	seedContent(options);
	assert.equal(existsSync(join(data, "skills", "gateway-example", "SKILL.md")), true);

	// The next image drops a skill and ships a new one.
	rmSync(join(sources.skills, "gateway-example"), { force: true, recursive: true });
	put(sources.skills, "new-skill/SKILL.md", "---\nname: new-skill\n---\n");

	seedContent(options);

	assert.equal(existsSync(join(data, "skills", "gateway-example")), false);
	assert.equal(existsSync(join(data, "skills", "new-skill", "SKILL.md")), true);
});

test("missing seed source dir throws SeedError naming the path, seeding nothing", () => {
	const root = newDir("missing-source");
	const sources = makeSources(join(root, "src"));
	const data = join(root, "data");
	const missing = join(root, "no-such-seed");

	assert.throws(
		() =>
			seedContent({
				data,
				spec: makeSpec({ workspace: sources.workspace, skills: [missing], docs: [sources.docs] }),
			}),
		(err) => {
			assert.ok(err instanceof SeedError, `expected SeedError, got ${String(err)}`);
			assert.equal(err.path, missing);
			assert.ok(err.message.includes(missing));
			return true;
		},
	);

	assert.equal(existsSync(join(data, "workspace")), false);
	assert.equal(existsSync(join(data, "skills")), false);
});

test("read-only data dir throws naming the path", () => {
	const root = newDir("read-only");
	const sources = makeSources(join(root, "src"));
	const data = join(root, "data");
	mkdirSync(data, { recursive: true });
	chmodSync(data, 0o555);
	try {
		assert.throws(
			() => seedContent({ data, spec: makeSpec(seedFor(sources)) }),
			(err) => {
				assert.ok(err instanceof SeedError, `expected SeedError, got ${String(err)}`);
				assert.ok(err.message.includes(data), `expected ${data} in: ${err.message}`);
				return true;
			},
		);
	} finally {
		chmodSync(data, 0o700);
	}
});

test("an absent seed section defaults to the spec directory siblings", () => {
	const root = newDir("spec-dir-default");
	const specHome = join(root, "spec-home");
	put(join(specHome, "workspace"), "AGENTS.md", "# sibling persona\n");
	put(join(specHome, "skills"), "sibling-skill/SKILL.md", "---\nname: sibling-skill\n---\n");
	put(join(specHome, "docs"), "sibling-doc.md", "# sibling doc\n");
	const data = join(root, "data");

	const report = seedContent({ data, spec: makeSpec(undefined), specDir: specHome });

	assert.deepEqual(report.seeded, [join(data, "workspace")]);
	assert.deepEqual(report.replaced, [join(data, "skills"), join(data, "docs")]);
	assert.equal(readFileSync(join(data, "workspace", "AGENTS.md"), "utf8"), "# sibling persona\n");
	assert.equal(
		readFileSync(join(data, "skills", "sibling-skill", "SKILL.md"), "utf8"),
		"---\nname: sibling-skill\n---\n",
	);
	assert.equal(readFileSync(join(data, "docs", "sibling-doc.md"), "utf8"), "# sibling doc\n");
});

test("relative seed paths resolve against the spec directory and fail closed without it", () => {
	const root = newDir("relative");
	const specHome = join(root, "spec-home");
	put(join(specHome, "workspace"), "AGENTS.md", "# relative persona\n");
	const sources = makeSources(join(root, "src"));
	const data = join(root, "data");

	const report = seedContent({
		data,
		spec: makeSpec({ workspace: "workspace", skills: [sources.skills], docs: [sources.docs] }),
		specDir: specHome,
	});
	assert.deepEqual(report.seeded, [join(data, "workspace")]);
	assert.equal(readFileSync(join(data, "workspace", "AGENTS.md"), "utf8"), "# relative persona\n");

	assert.throws(
		() =>
			seedContent({
				data: join(root, "data-2"),
				spec: makeSpec({ workspace: "workspace", skills: [], docs: [] }),
			}),
		(err) => {
			assert.ok(err instanceof SeedError, `expected SeedError, got ${String(err)}`);
			assert.equal(err.path, "workspace");
			assert.match(err.message, /spec directory/);
			return true;
		},
	);
});
