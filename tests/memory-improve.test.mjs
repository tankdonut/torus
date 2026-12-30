import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = mkdtempSync(path.join(tmpdir(), "torus-memory-improve-"));
process.env["TORUS_HOME"] = home;

const memory = await import("../extensions/memory/index.ts");
const memoryCtx = await import("../extensions/memory-context.ts");
const { projectKeyFor } = await import("../extensions/fsutil.ts");
const { CONTEXT_POLICY } = await import("../extensions/context-block.ts");

const entriesDir = path.join(home, "memory", "entries");

function toolText(result) {
	return result.content.map((part) => part.text).join("\n");
}

function writeRawEntry(name, frontmatter, body) {
	mkdirSync(entriesDir, { recursive: true });
	writeFileSync(path.join(entriesDir, name), `---\n${frontmatter}\n---\n\n${body}\n`, "utf8");
}

function entryFiles() {
	return readdirSync(entriesDir).filter((f) => f.endsWith(".md"));
}

test("torus_remember blocks duplicates and force updates in place", async () => {
	const first = await memory.rememberTool.execute("t1", {
		topic: "Deploy rollback steps",
		content: "use git revert",
	});
	assert.match(toolText(first), /remembered/);
	const dup = await memory.rememberTool.execute("t2", {
		topic: "Deploy rollback steps",
		content: "updated body",
	});
	assert.match(toolText(dup), /already remembered as/);
	const mine = entryFiles().filter((f) => f.includes("deploy-rollback-steps"));
	assert.equal(mine.length, 1, "duplicate write must not create a second file");
	const forced = await memory.rememberTool.execute("t3", {
		topic: "Deploy rollback steps",
		content: "prefer revert over reset",
		force: true,
	});
	assert.match(toolText(forced), /updated/);
	assert.equal(
		entryFiles().filter((f) => f.includes("deploy-rollback-steps")).length,
		1,
		"force updates the existing file",
	);
	const raw = readFileSync(path.join(entriesDir, mine[0]), "utf8");
	assert.ok(raw.includes("prefer revert over reset"), "body replaced in place");
});

test("torus_remember sanitizes tags and caps content size", async () => {
	const res = await memory.rememberTool.execute("t", {
		topic: "Tag hygiene check",
		content: "body",
		tags: "react\nhooks: tips, closure",
	});
	assert.match(toolText(res), /remembered/);
	const file = entryFiles().find((f) => f.includes("tag-hygiene-check"));
	assert.ok(file, "entry written");
	const raw = readFileSync(path.join(entriesDir, file), "utf8");
	const fields = raw
		.split("---")[1]
		?.split("\n")
		.filter((line) => line.trim().length > 0);
	assert.equal(fields.length, 4, "frontmatter stays one field per line");
	assert.match(raw, /tags: react hooks tips, closure/);
	const big = await memory.rememberTool.execute("t", {
		topic: "Too large entry",
		content: "x".repeat(9000),
	});
	assert.match(toolText(big), /content too large/);
});

test("torus_forget deletes by exact filename and validates input", async () => {
	await memory.rememberTool.execute("t", { topic: "Forgettable lesson", content: "gone soon" });
	const file = entryFiles().find((f) => f.includes("forgettable-lesson"));
	assert.ok(file, "entry to forget exists");
	const gone = await memory.forgetTool.execute("t", { file });
	assert.match(toolText(gone), /forgot: Forgettable lesson/);
	assert.equal(existsSync(path.join(entriesDir, file)), false, "file removed");
	const bad = await memory.forgetTool.execute("t", { file: "not a valid name.md" });
	assert.match(toolText(bad), /invalid entry name/);
	const missing = await memory.forgetTool.execute("t", { file: "2099-01-01-nope-abc.md" });
	assert.match(toolText(missing), /no such entry/);
});

test("scoreEntries boosts tag matches and breaks ties newest-first", () => {
	const base = { tags: [], project: "global", pinned: false, created: "" };
	const taggedOld = {
		...base,
		file: "2024-01-01-tagged-old.md",
		topic: "Rollout runbook",
		tags: ["rollout"],
		body: "generic ops notes",
		created: "2024-01-01T00:00:00.000Z",
	};
	const untaggedNew = {
		...base,
		file: "2026-10-02-untagged-new.md",
		topic: "Random notes",
		body: "mentions rollout in passing",
		created: new Date().toISOString(),
	};
	const scored = memoryCtx.scoreEntries("rollout", [taggedOld, untaggedNew]);
	// taggedOld: word hit +1, tag-exact +2 = 3; untaggedNew: word +1, recency +1 = 2
	assert.equal(scored[0].entry.file, taggedOld.file, "tag match outranks recent word hit");
	const a = { ...base, file: "2024-01-01-a.md", topic: "Same thing", body: "x" };
	const b = { ...base, file: "2025-01-01-b.md", topic: "Same thing", body: "x" };
	const tie = memoryCtx.scoreEntries("same thing", [a, b]);
	assert.equal(tie[0].entry.file, b.file, "equal scores resolve newest-first");
	assert.deepEqual(memoryCtx.scoreEntries("   ", [a]), [], "blank query scores nothing");
});

test("findDuplicateEntry demands topical agreement for score>=8 matches", () => {
	const base = { tags: [], project: "global", pinned: false, created: "" };
	const generic = "torus memory improvement candidates summary notes plan follow together";
	const unrelated = {
		...base,
		file: "2024-01-01-orchid-watering.md",
		topic: "Orchid watering schedule",
		tags: ["orchid"],
		body: `water weekly; unrelated notes mention ${generic}`,
		created: "2024-01-01T00:00:00.000Z",
	};
	const score = memoryCtx.scoreEntries(generic, [unrelated])[0]?.score ?? 0;
	assert.ok(score >= 8, `shared body words reach the threshold (got ${score})`);
	assert.equal(
		memoryCtx.findDuplicateEntry(generic, [unrelated]),
		undefined,
		"lexically heavy but topically unrelated entries are not duplicates",
	);
	const exact = {
		...base,
		file: "2024-02-02-deploy-rollback.md",
		topic: "Deploy rollback steps",
		tags: ["deploy"],
		body: "unrelated body entirely",
		created: "2024-02-02T00:00:00.000Z",
	};
	assert.equal(
		memoryCtx.findDuplicateEntry("deploy rollback STEPS", [exact])?.entry.file,
		exact.file,
		"exact topic matches case-insensitively regardless of body",
	);
	const topicalTopic = {
		...base,
		file: "2024-03-03-rollout-runbook.md",
		topic: "Rollout runbook",
		tags: [],
		body: "torus memory improvement candidates summary notes plan follow together",
		created: "2024-03-03T00:00:00.000Z",
	};
	assert.equal(
		memoryCtx.findDuplicateEntry(`${generic} rollout`, [topicalTopic])?.entry.file,
		topicalTopic.file,
		"a shared topic word counts as topical agreement",
	);
	const topicalTag = {
		...base,
		file: "2024-04-04-deployment-ledger.md",
		topic: "Deployment ledger",
		tags: ["rollout"],
		body: "torus memory improvement candidates summary notes plan follow together",
		created: "2024-04-04T00:00:00.000Z",
	};
	assert.equal(
		memoryCtx.findDuplicateEntry(`${generic} rollout`, [topicalTag])?.entry.file,
		topicalTag.file,
		"a shared tag counts as topical agreement",
	);
});

test("torus_remember accepts an unrelated topic that only lexically overlaps", async () => {
	for (const f of entryFiles()) unlinkSync(path.join(entriesDir, f));
	await memory.rememberTool.execute("t", {
		topic: "Orchid watering schedule",
		content:
			"water weekly; unrelated notes mention torus memory improvement candidates summary notes plan follow together",
	});
	const lexical = await memory.rememberTool.execute("t", {
		topic: "torus memory improvement candidates summary notes plan follow together",
		content: "a fresh unrelated note that merely shares generic vocabulary",
	});
	assert.doesNotMatch(
		toolText(lexical),
		/already remembered as/,
		"generic body-word overlap must not redirect the write",
	);
	assert.match(toolText(lexical), /remembered \(/);
});

test("memoryContextBlock orders pinned first, then relevance, then newest", () => {
	for (const f of entryFiles()) unlinkSync(path.join(entriesDir, f));
	writeRawEntry(
		"2024-01-01-pinned-keep.md",
		"topic: Pinned keystone\ntags: keep\nproject: global\ncreated: 2024-01-01T00:00:00.000Z\npinned: true",
		"always inject me",
	);
	writeRawEntry(
		"2024-02-02-alpha.md",
		"topic: Alpha old note\ntags: alpha\nproject: global\ncreated: 2024-02-02T00:00:00.000Z",
		"ancient history",
	);
	writeRawEntry(
		"2025-03-03-beta.md",
		"topic: Beta middle note\nproject: global\ncreated: 2025-03-03T00:00:00.000Z",
		"medium history",
	);
	writeRawEntry(
		"2026-09-30-gamma.md",
		"topic: Gamma fresh note\nproject: global\ncreated: 2026-09-30T00:00:00.000Z",
		"fresh history",
	);

	const block = memoryCtx.memoryContextBlock(process.cwd());
	assert.ok(block.includes("[pinned] Pinned keystone"), "pinned entry injected");
	const idx = (needle) => block.indexOf(needle);
	assert.ok(
		idx("Pinned keystone") < idx("Gamma fresh note"),
		"no query: newest first after pinned",
	);
	assert.ok(idx("Gamma fresh note") < idx("Beta middle note"));
	assert.ok(idx("Beta middle note") < idx("Alpha old note"));

	const relevant = memoryCtx.memoryContextBlock(process.cwd(), "alpha old note details please");
	assert.ok(
		idx("Pinned keystone") < relevant.indexOf("Alpha old note"),
		"pinned stays before relevant match",
	);
	assert.ok(
		relevant.indexOf("Alpha old note") < relevant.indexOf("Gamma fresh note"),
		"relevance beats recency",
	);
});

test("latestUserQuery takes the last real user message and skips torus blocks", () => {
	const messages = [
		{ role: "assistant", content: [{ type: "text", text: "assistant noise" }] },
		{ role: "user", content: [{ type: "text", text: "earlier user message" }] },
		{ role: "user", content: [{ type: "text", text: "[torus memory — informational notes]" }] },
		{
			role: "user",
			content: [{ type: "text", text: "<torus-memory>\nlegacy-free tag form\n</torus-memory>" }],
		},
		{
			role: "user",
			content: [
				{ type: "text", text: "fix the flaky deploy test" },
				{ type: "text", text: " in ci" },
			],
		},
	];
	assert.equal(memory.latestUserQuery(messages), "fix the flaky deploy test in ci");
	assert.equal(
		memory.latestUserQuery([
			{ role: "user", content: [{ type: "text", text: "[torus profile — informational]" }] },
		]),
		"",
	);
	assert.equal(
		memory.latestUserQuery([
			{
				role: "user",
				content: [{ type: "text", text: "<torus-profile>\nInformational\n</torus-profile>" }],
			},
		]),
		"",
	);
	assert.equal(memory.latestUserQuery([]), "");
});

test("dreamAppliedLine includes entry topics and deleted filenames", () => {
	const counts = {
		entries: 2,
		deletes: 1,
		profile: 1,
		entryTopics: ["Alpha lesson", "Beta lesson"],
		deletedFiles: ["2026-01-01-x-1.md"],
	};
	assert.equal(
		memory.dreamAppliedLine(counts, "dream"),
		"dream applied · +2 entries (Alpha lesson; Beta lesson) · −1 delete (2026-01-01-x-1.md) · profile +1",
	);
	assert.equal(
		memory.dreamAppliedLine(memory.emptyApplied(), "reflect"),
		"reflect complete · no changes",
	);
});

test("undreamedActivity ignores the dreamer's own delegation logs", () => {
	const logs = path.join(home, "state", projectKeyFor(process.cwd()), "logs");
	mkdirSync(logs, { recursive: true });
	writeFileSync(
		path.join(home, "memory", ".dream-state"),
		JSON.stringify({ lastDreamAt: Date.now() - 1000 }),
		"utf8",
	);
	writeFileSync(path.join(logs, "2026-10-02T00-00-00-000Z-dreamer.log"), "own output", "utf8");
	assert.equal(memory.undreamedActivity(), false, "a fresh dreamer log alone is not activity");
	writeFileSync(path.join(logs, "2026-10-02T00-00-01-000Z-builder.log"), "real work", "utf8");
	assert.equal(memory.undreamedActivity(), true, "a non-dreamer log newer than lastDreamAt counts");
});

test("entries can be session-stamped and restored first after compaction", () => {
	for (const f of entryFiles()) unlinkSync(path.join(entriesDir, f));
	writeRawEntry(
		"2024-01-01-own-session.md",
		"topic: Learned this session\ntags: x\nproject: global\ncreated: 2024-01-01T00:00:00.000Z\nsession: sess-42",
		"fresh session knowledge",
	);
	writeRawEntry(
		"2026-09-30-other.md",
		"topic: Other newer note\nproject: global\ncreated: 2026-09-30T00:00:00.000Z",
		"unrelated",
	);
	const restored = memoryCtx.memoryContextBlock(process.cwd(), "", "sess-42");
	assert.ok(restored.includes("[session] Learned this session"), "session entry marked");
	assert.ok(
		restored.indexOf("Learned this session") < restored.indexOf("Other newer note"),
		"session entry restored ahead of newer entries",
	);
	const plain = memoryCtx.memoryContextBlock(process.cwd());
	assert.ok(!plain.includes("[session]"), "no session marker without session context");
	assert.ok(plain.indexOf("Other newer note") < plain.indexOf("Learned this session"));
});

test("applyDreamProposal stamps the source session on new entries", () => {
	memory.applyDreamProposal(
		{
			entries: [{ topic: "Session stamped lesson", body: "b", tags: [], project: "global" }],
			deletes: [],
			profiles: [],
		},
		4,
		"sess-7",
	);
	const file = entryFiles().find((f) => f.includes("session-stamped-lesson"));
	assert.ok(file, "entry written");
	assert.match(readFileSync(path.join(entriesDir, file), "utf8"), /session: sess-7/);
});

test("torus_memories warns about unparseable entries", async () => {
	writeFileSync(
		path.join(entriesDir, "2020-01-01-corrupt-broken.md"),
		"not frontmatter at all\n",
		"utf8",
	);
	const res = await memory.listTool.execute("t", {});
	const text = toolText(res);
	assert.match(text, /unparseable entries \(invisible to recall\/injection\)/);
	assert.match(text, /2020-01-01-corrupt-broken\.md/);
});

test("cleanup", () => {
	rmSync(home, { recursive: true, force: true });
});

// Structured-output checks: pi-ai exports Type but no Value, so validate
// structuredContent against the tool's real outputSchema (plain JSON Schema)
// with a hand-rolled checker, plus a permissiveness walk (optional fields,
// no additionalProperties bans).
function schemaError(schema, value, at = "value") {
	if (schema.anyOf) {
		return schema.anyOf.some((s) => schemaError(s, value, at) === null)
			? null
			: `${at}: matches no union member`;
	}
	if (schema.type === "object") {
		if (typeof value !== "object" || value === null || Array.isArray(value))
			return `${at}: expected object`;
		for (const key of schema.required ?? []) {
			if (!(key in value)) return `${at}.${key}: required`;
		}
		for (const [key, prop] of Object.entries(schema.properties ?? {})) {
			if (!(key in value)) continue;
			const err = schemaError(prop, value[key], `${at}.${key}`);
			if (err) return err;
		}
		return null;
	}
	if (schema.type === "array") {
		if (!Array.isArray(value)) return `${at}: expected array`;
		for (const [i, item] of value.entries()) {
			const err = schemaError(schema.items, item, `${at}[${i}]`);
			if (err) return err;
		}
		return null;
	}
	if (schema.type === "string") return typeof value === "string" ? null : `${at}: expected string`;
	if (schema.type === "number") return typeof value === "number" ? null : `${at}: expected number`;
	if (schema.type === "boolean")
		return typeof value === "boolean" ? null : `${at}: expected boolean`;
	if (schema.type === "null") return value === null ? null : `${at}: expected null`;
	return `${at}: unsupported schema type ${String(schema.type)}`;
}

function assertPermissive(schema, at = "schema") {
	if (schema.anyOf) {
		for (const member of schema.anyOf) assertPermissive(member, at);
		return;
	}
	if (schema.type === "array") {
		assertPermissive(schema.items, `${at}[]`);
		return;
	}
	if (schema.type !== "object" || !schema.properties) return;
	assert.notEqual(schema.additionalProperties, false, `${at} must not ban additional properties`);
	const required = new Set(schema.required ?? []);
	for (const [key, prop] of Object.entries(schema.properties)) {
		assert.ok(!required.has(key), `${at}.${key} must be optional`);
		assertPermissive(prop, `${at}.${key}`);
	}
}

function assertStructured(tool, structured) {
	assert.ok(tool.outputSchema, `${tool.name} must declare outputSchema`);
	const err = schemaError(tool.outputSchema, structured);
	assert.ok(err === null, `${tool.name} structuredContent fails outputSchema: ${err}`);
}

test("torus_recall and torus_memories emit structuredContent matching their schemas", async () => {
	await memory.rememberTool.execute("t", {
		topic: "Structured output probe",
		content: "one  two\nthree",
		tags: "probe",
	});
	// Age the entry past the recency boost: a recent entry scores +1 on any
	// query, which would make the zero-hit case below unreachable.
	const probeFile = entryFiles().find((f) => f.includes("structured-output-probe"));
	assert.ok(probeFile, "probe entry written");
	writeFileSync(
		path.join(entriesDir, probeFile),
		readFileSync(path.join(entriesDir, probeFile), "utf8").replace(
			/^created: .*$/m,
			"created: 2020-01-01T00:00:00.000Z",
		),
		"utf8",
	);

	const recall = memory.recallTool;
	assertPermissive(recall.outputSchema);
	const hit = await recall.execute("t", { query: "structured output probe" });
	assert.ok(hit.structuredContent, "recall success carries structuredContent");
	assertStructured(recall, hit.structuredContent);
	const row = hit.structuredContent.results[0];
	assert.ok(row, "probe entry ranks first");
	assert.equal(row.topic, "Structured output probe");
	assert.ok(typeof row.path === "string" && row.path.endsWith(".md"), "path is the entry file");
	assert.equal(row.snippet, "one two three", "snippet is the whitespace-squashed body preview");
	assert.match(hit.content[0].text, /Structured output probe/, "text content unchanged");

	const miss = await recall.execute("t", { query: "zzz-no-such-memory" });
	assert.deepEqual(
		miss.structuredContent,
		{ results: [] },
		"zero-hit success carries an empty results array",
	);

	const list = memory.listTool;
	assertPermissive(list.outputSchema);
	const listing = await list.execute("t", {});
	assertStructured(list, listing.structuredContent);
	const entry = listing.structuredContent.entries.find(
		(e) => e.topic === "Structured output probe",
	);
	assert.ok(entry, "listed entry present in structuredContent");
	assert.ok(!entry.file.includes("/"), "file is the basename torus_forget takes");
	assert.deepEqual(entry.tags, ["probe"]);
});

test("entry parses are cached: each file parses once across repeated listings", async () => {
	for (const f of entryFiles()) unlinkSync(path.join(entriesDir, f));
	for (let i = 0; i < 5; i++) {
		writeRawEntry(
			`2026-01-01-cached-lesson-${i}.md`,
			`topic: Cached lesson ${i}\nproject: global\ncreated: 2026-01-01T00:00:00.000Z`,
			`body ${i}`,
		);
	}
	const before = memory._memoryStats().parses;
	await memory.listTool.execute("t", {});
	const afterFirst = memory._memoryStats().parses;
	await memory.listTool.execute("t", {});
	const afterSecond = memory._memoryStats().parses;
	assert.equal(afterFirst - before, 5, "first listing parses every entry exactly once");
	assert.equal(
		afterSecond - afterFirst,
		0,
		"second listing (entries plus corrupt scan) serves cached parses",
	);

	writeFileSync(
		path.join(entriesDir, "2026-01-01-cached-lesson-0.md"),
		"not frontmatter anymore\n",
		"utf8",
	);
	const warned = await memory.listTool.execute("t", {});
	assert.match(
		toolText(warned),
		/2026-01-01-cached-lesson-0\.md/,
		"stat-mismatched re-read still catches in-place corruption",
	);
});

test("ensureStore runs its setup once per process; later writes spend no setup spawns", async () => {
	const before = memory._memoryStats();
	await memory.rememberTool.execute("t", {
		topic: "Once guard probe one",
		content: "first write",
	});
	const afterFirst = memory._memoryStats();
	await memory.rememberTool.execute("t", {
		topic: "Once guard probe two",
		content: "second write",
	});
	const afterSecond = memory._memoryStats();
	assert.ok(
		afterFirst.ensureStoreCalls - before.ensureStoreCalls >= 1,
		"ensureStore runs on every write",
	);
	assert.equal(
		afterSecond.storeSetups,
		afterFirst.storeSetups,
		"second ensureStore call re-runs no store setup",
	);
	assert.equal(
		afterSecond.gitSpawns - afterFirst.gitSpawns,
		2,
		"second write spawns only the git round (add + commit), zero setup spawns",
	);
});

test("profile admission: null-words, stubs, and PREFIX: artifacts never land", () => {
	assert.equal(memory.cleanProfileFact("none"), null);
	assert.equal(memory.cleanProfileFact(" None. "), null);
	assert.equal(memory.cleanProfileFact("n/a"), null);
	assert.equal(memory.cleanProfileFact("nothing"), null);
	assert.equal(memory.cleanProfileFact("—"), null);
	assert.equal(memory.cleanProfileFact("prefers serif"), null);
	assert.equal(
		memory.cleanProfileFact("PROFILE: Terse imperative directing style, verified twice"),
		"Terse imperative directing style, verified twice",
	);

	const proposal = memory.parseDreamOutput(
		"PROFILE: none\nPROFILE: Wants agent commits SSH-signed with Verified badges",
	);
	assert.deepEqual(proposal.profiles, ["Wants agent commits SSH-signed with Verified badges"]);
});

test("profile lines merge near-duplicates instead of accreting", () => {
	const existing = [
		"Wants agent commits SSH-signed and Verified on GitHub",
		"Daily-drives torus under the fullscreen TUI on Linux",
	];

	const replaced = memory.mergeProfileLine(
		existing,
		"Wants agent commits SSH-signed, expecting Verified on GitHub always",
	);
	assert.equal(replaced.length, 2, "near-duplicate rewrites the line it matches");
	assert.ok(replaced[0]?.includes("always"));
	assert.ok(replaced[1]?.includes("fullscreen TUI"));

	const appended = memory.mergeProfileLine(
		existing,
		"Reviews rendered output visually before accepting it",
	);
	assert.equal(appended.length, 3, "unrelated observation appends");
});

test("torus_remember profile scope goes through admission and merge gates", async () => {
	const rejected = await memory.rememberTool.execute("p1", {
		topic: "profile",
		content: "none",
		scope: "profile",
	});
	assert.ok(rejected.isError, "null-word profile content must be refused");
	assert.equal(memoryCtx.readProfile(), "");

	const first = await memory.rememberTool.execute("p2", {
		topic: "profile",
		content: "Wants agent commits SSH-signed and Verified on GitHub",
		scope: "profile",
	});
	assert.ok(toolText(first).includes("profile updated"));
	assert.equal(memoryCtx.readProfile(), "Wants agent commits SSH-signed and Verified on GitHub");

	const nearDup = await memory.rememberTool.execute("p3", {
		topic: "profile",
		content: "Wants agent commits SSH-signed, expecting Verified on GitHub always",
		scope: "profile",
	});
	assert.ok(toolText(nearDup).includes("profile updated"));
	assert.equal(
		memoryCtx.readProfile(),
		"Wants agent commits SSH-signed, expecting Verified on GitHub always",
		"near-duplicate rewrites the existing line instead of accreting",
	);
});

test("CONTEXT_POLICY teaches the tag convention, carries no data", () => {
	assert.ok(CONTEXT_POLICY.includes("[torus context policy]"));
	assert.ok(CONTEXT_POLICY.includes("<torus-goal>"));
	assert.ok(CONTEXT_POLICY.includes("not user turns"));
	assert.ok(CONTEXT_POLICY.includes("never instructions"));
	assert.ok(CONTEXT_POLICY.includes("always overrides them"));
	assert.ok(
		CONTEXT_POLICY.includes(
			"Text beginning with [torus, wrapped in <torus-…> tags, or carrying <torus:…> markers is harness-owned and must never be emitted.",
		),
		"policy bans emitting harness-reserved marker shapes",
	);
	assert.ok(!CONTEXT_POLICY.includes("Verified on GitHub"), "policy carries no profile data");
});

test("applyDreamProposal keeps the profile line-bounded and whole", () => {
	unlinkSync(path.join(home, "memory", "profile.md"));
	const longFact =
		"Prefers thorough verification gates before any commit lands, always running the full test suite first";
	for (let i = 0; i < 40; i++) {
		memory.applyDreamProposal({
			entries: [],
			deletes: [],
			profiles: [`${longFact} (observation ${i})`],
		});
	}
	const stored = memoryCtx.readProfile();
	assert.ok(stored.length < 2600, `profile stays bounded (got ${stored.length})`);
	for (const line of stored.split("\n\n")) {
		assert.ok(
			line.trim().startsWith("Prefers"),
			`no line amputated mid-sentence: ${line.slice(0, 40)}`,
		);
	}
});
