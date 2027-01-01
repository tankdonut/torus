import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { AutomationError, parseAutomation, parseAutomationsDir } = await import(
	"../extensions/gateway/automations-spec.ts"
);

const FIXTURES = join(import.meta.dirname, "fixtures", "gateway", "automations");
const JOBS = ["daily-journal.md", "morning-briefing.md", "research-pipeline.md"];
const JOURNAL_PATH = "/tmp/gateway-journal";
const DOCS_PATH = "/tmp/gateway-docs";
const OPTS = { journalPath: JOURNAL_PATH, docsPath: DOCS_PATH };

const tmpRoot = mkdtempSync(join(tmpdir(), "gateway-automations-"));
after(() => {
	rmSync(tmpRoot, { force: true, recursive: true });
});

function parseFixture(name, opts = {}) {
	const raw = readFileSync(join(FIXTURES, name), "utf8");
	return parseAutomation(raw, { ...OPTS, fileName: name, ...opts });
}

function fixtureError(file, field, messagePattern) {
	return (err) => {
		assert.ok(err instanceof AutomationError, `expected AutomationError, got ${String(err)}`);
		assert.equal(err.file, file);
		assert.equal(err.field, field);
		if (messagePattern !== undefined) assert.match(err.message, messagePattern);
		return true;
	};
}

function parseInline(headerLines, body) {
	return parseAutomation(`---\n${headerLines.join("\n")}\n---\n${body}\n`, {
		...OPTS,
		fileName: "inline.md",
	});
}

function writeTempDir(name, files) {
	const dir = join(tmpRoot, name);
	mkdirSync(dir);
	for (const file of files) copyFileSync(join(FIXTURES, file), join(dir, file));
	return dir;
}

test("cron job parses with model and collapsed body", () => {
	const job = parseFixture("morning-briefing.md");
	assert.equal(job.name, "morning-briefing");
	assert.deepEqual(job.schedule, { kind: "cron", cron: "0 9 * * *" });
	assert.equal(job.deliver, "no-deliver");
	assert.equal(job.model, "litellm/glm-5.3-flash");
	assert.deepEqual(job.tools, []);
	assert.equal(job.topicEnv, undefined);
	assert.ok(job.body.includes("## Task"));
	assert.ok(!job.body.includes("\n"), "body must collapse to one line");
	assert.ok(!job.body.includes("{{"), "body must have no unresolved tokens");
});

test("every-duration job parses with the tool allow-list", () => {
	const job = parseFixture("research-pipeline.md");
	assert.equal(job.name, "research-pipeline");
	assert.deepEqual(job.schedule, { kind: "every", everyMs: 900_000 });
	assert.equal(job.deliver, "no-deliver");
	assert.equal(job.model, "litellm/glm-5.3-flash");
	assert.deepEqual(job.tools, [
		"read",
		"write",
		"edit",
		"apply_patch",
		"exec",
		"process",
		"web_search",
		"web_fetch",
		"x_search",
		"memory_search",
		"memory_get",
		"bundle-mcp",
		"skills_read",
	]);
});

test("announce job resolves JOURNAL and DOCS tokens in the body", () => {
	const job = parseFixture("daily-journal.md");
	assert.equal(job.name, "daily-journal");
	assert.deepEqual(job.schedule, { kind: "cron", cron: "2 9 * * *" });
	assert.equal(job.deliver, "announce");
	assert.equal(job.topicEnv, "GATEWAY_TELEGRAM_TOPIC_DAILY");
	assert.deepEqual(job.tools, ["read", "write", "edit", "exec", "memory_search"]);
	assert.ok(job.body.includes(`${JOURNAL_PATH}/tent-state.json`));
	assert.ok(job.body.includes(`${DOCS_PATH}/operations/pest-management.md`));
	assert.ok(!job.body.includes("{{"));
});

test("setting both every and cron throws", () => {
	assert.throws(
		() => parseFixture("both-schedules.md"),
		fixtureError("both-schedules.md", "every", /exactly one schedule is required/),
	);
});

test("missing schedule throws naming the file", () => {
	assert.throws(
		() => parseFixture("no-schedule.md"),
		fixtureError(
			"no-schedule.md",
			"every",
			/missing schedule — exactly one of "every" or "cron" is required/,
		),
	);
});

test("unknown header key throws naming the file and key", () => {
	assert.throws(
		() => parseFixture("unknown-key.md"),
		fixtureError("unknown-key.md", "notify", /unknown header key "notify"/),
	);
});

test("duplicate header key throws via the strict frontmatter mode", () => {
	assert.throws(
		() => parseFixture("duplicate-key.md"),
		fixtureError("duplicate-key.md", "cron", /duplicate header key\(s\): "cron"/),
	);
});

test("trigger-script is rejected with an explicit unsupported error", () => {
	assert.throws(
		() => parseFixture("trigger-script.md"),
		fixtureError("trigger-script.md", "trigger-script", /trigger-script is not supported/),
	);
});

test("unknown body token throws naming the file and token", () => {
	assert.throws(
		() => parseFixture("unknown-token.md"),
		fixtureError("unknown-token.md", "body", /unknown body token "\{\{WORKSPACE\}\}"/),
	);
});

test("directory parser loads every job once", () => {
	const dir = writeTempDir("all-jobs", JOBS);
	const { jobs } = parseAutomationsDir(dir, OPTS);
	assert.deepEqual(
		jobs.map((job) => job.name),
		["daily-journal", "morning-briefing", "research-pipeline"],
	);
	const schedules = new Map(jobs.map((job) => [job.name, job.schedule]));
	assert.deepEqual(schedules.get("morning-briefing"), { kind: "cron", cron: "0 9 * * *" });
	assert.deepEqual(schedules.get("research-pipeline"), { kind: "every", everyMs: 900_000 });
});

test("duplicate job names across files throw naming both files", () => {
	const dir = writeTempDir("duplicate-names", ["duplicate-a.md", "duplicate-b.md"]);
	assert.throws(
		() => parseAutomationsDir(dir, OPTS),
		(err) => {
			assert.ok(err instanceof AutomationError);
			assert.equal(err.field, "name");
			assert.match(err.message, /duplicate automation name "evening-close"/);
			assert.match(err.message, /duplicate-a\.md/);
			assert.match(err.message, /duplicate-b\.md/);
			return true;
		},
	);
});

test("durations accept integer, compound, and decimal hour forms", () => {
	assert.deepEqual(
		parseInline(["name: loop", "every: 15m", "deliver: no-deliver"], "Run.").schedule,
		{
			kind: "every",
			everyMs: 900_000,
		},
	);
	assert.deepEqual(
		parseInline(["name: loop", "every: 1h30m", "deliver: no-deliver"], "Run.").schedule,
		{
			kind: "every",
			everyMs: 5_400_000,
		},
	);
	assert.deepEqual(
		parseInline(["name: loop", "every: 0.25h", "deliver: no-deliver"], "Run.").schedule,
		{
			kind: "every",
			everyMs: 900_000,
		},
	);
});

test("invalid durations and invalid cron expressions throw", () => {
	assert.throws(
		() => parseInline(["name: loop", "every: 90x", "deliver: no-deliver"], "Run."),
		fixtureError("inline.md", "every", /invalid duration "90x"/),
	);
	assert.throws(
		() => parseInline(["name: loop", "every: 0m", "deliver: no-deliver"], "Run."),
		fixtureError("inline.md", "every", /invalid duration "0m"/),
	);
	assert.throws(
		() => parseInline(["name: loop", "cron: 0 9 * *", "deliver: no-deliver"], "Run."),
		fixtureError("inline.md", "cron", /expected 5 space-separated fields/),
	);
	assert.throws(
		() => parseInline(["name: loop", "cron: 99 9 * * *", "deliver: no-deliver"], "Run."),
		fixtureError("inline.md", "cron", /invalid cron expression "99 9 \* \* \*"/),
	);
	assert.throws(
		() => parseInline(["name: loop", "cron: @daily", "deliver: no-deliver"], "Run."),
		fixtureError("inline.md", "cron", /expected 5 space-separated fields/),
	);
});

test("a sub-millisecond duration throws after rounding below the 1ms floor", () => {
	// 0.0000001h = 0.36ms: the parsed value survives the positive check but
	// rounds to 0, and the loader rejects a duration that rounds below one
	// millisecond instead of arming a zero-interval job.
	assert.throws(
		() => parseInline(["name: loop", "every: 0.0000001h", "deliver: no-deliver"], "Run."),
		fixtureError("inline.md", "every", /invalid duration "0\.0000001h"/),
	);
});

test("invalid deliver mode throws", () => {
	assert.throws(
		() => parseInline(["name: loop", "every: 1h", "deliver: broadcast"], "Run."),
		fixtureError("inline.md", "deliver", /invalid deliver mode "broadcast"/),
	);
});
