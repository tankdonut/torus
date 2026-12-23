import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

// buildStatus keys its head padding off fleet liveness: isolate the beacon
// scan root so sessions running on the operator's machine cannot flip it
process.env.TORUS_HOME = mkdtempSync(path.join(tmpdir(), "torus-ports-test-"));
process.env.TORUS_STATE_DIR ??= tmpdir();

const { formatDoctorReport } = await import("../extensions/doctor/index.ts");
const { buildAstgrepArgs } = await import("../extensions/astgrep/index.ts");
const { searchSessions } = await import("../extensions/sessions/index.ts");
const { findSessionFile } = await import("../extensions/session-files.ts");
const { detectKeyword, DEFAULT_KEYWORDS, mergeKeywords } = await import(
	"../extensions/prompts/index.ts"
);
const {
	PERSONA_COLORS,
	buildStatus,
	personaFg,
	setStatusExtras,
	setStatusGoal,
	setStatusModel,
	setStatusPermission,
} = await import("../extensions/torus-status.ts");
const { COST_STATUS_KEY, registerUi, createTorusStatusline, createGoalBanner } = await import(
	"../extensions/ui/index.ts"
);
const { setTorusChip, torusChips } = await import("../extensions/statusline-chip.ts");
const { goalChipFor } = await import("../extensions/goal/index.ts");
const { GOAL_CHIP_KEY } = await import("../extensions/shared-state.ts");
const { AGENTS } = await import("../extensions/personas.ts");
const registry = await import("../extensions/registry.ts");
const { setSessionPersona } = await import("../extensions/registry.js");
const { STATUS_HEAD_WIDTH } = await import("../extensions/text.ts");

test("persona colors: every roster agent has a distinct RGB assignment", () => {
	for (const agent of AGENTS) {
		assert.ok(PERSONA_COLORS[agent.name], `no color for ${agent.name}`);
	}
	assert.equal(new Set(Object.values(PERSONA_COLORS)).size, Object.keys(PERSONA_COLORS).length);
	assert.deepEqual(PERSONA_COLORS["leader"], [86, 182, 194]);
});

test("personaFg wraps text in truecolor and unknown personas pass through", () => {
	assert.equal(
		personaFg("leader", "persona: leader"),
		"\x1b[38;2;86;182;194mpersona: leader\x1b[39m",
	);
	assert.equal(personaFg("unknown", "plain"), "plain");
});

test("buildStatus: plain mode keeps separators; themed mode paints segments and persona", () => {
	setSessionPersona("leader");
	setStatusModel(undefined, undefined);
	const fakeTheme = {
		fg: (color, text) => `<${color}>${text}</${color}>`,
		bold: (text) => `*${text}*`,
	};
	const plain = buildStatus();
	assert.match(plain, /leader/);
	assert.ok(plain.startsWith("◉ torus · "), "alone in the band, the head carries no pad");
	assert.ok(!plain.includes("persona:"), "verbose persona prefix should be gone");
	assert.ok(!plain.includes("[pi]"), "stock engine tag should be hidden");
	assert.ok(plain.includes(" · "), "plain separator missing");

	const themed = buildStatus(fakeTheme);
	assert.ok(themed.includes("<accent>*◉ torus*</accent>"), "brand not accent-bold");
	assert.ok(themed.includes("<dim> · </dim>"), "separator not dimmed");
	assert.ok(themed.includes(personaFg("leader", "leader")), "persona chip not RGB-painted");
	assert.ok(!themed.includes("<warning>"), "goal gold leaked into status");
	setSessionPersona(null);
	assert.ok(!buildStatus().includes("leader"), "persona segment should drop when unset");
});

test("buildStatus: model and thinking effort are persona-colored and shortened", () => {
	setSessionPersona("builder");
	setStatusModel("zai/glm-4.7", "high");
	const fakeTheme = {
		fg: (color, text) => `<${color}>${text}</${color}>`,
		bold: (text) => `*${text}*`,
	};
	const themed = buildStatus(fakeTheme);
	assert.ok(themed.includes(personaFg("builder", "glm-4.7")), "model not persona-colored");
	assert.ok(!themed.includes("zai/"), "provider prefix not stripped");
	assert.ok(themed.includes(personaFg("builder", "high")), "effort not persona-colored");
	assert.ok(
		themed.includes("<accent>*zai*</accent>"),
		"the provider the session model runs on is emphasized",
	);
	assert.ok(themed.includes("<dim>opencode-go</dim>"), "idle providers stay dim");
	setStatusModel(undefined, undefined);
	const bare = buildStatus(fakeTheme);
	assert.ok(!bare.includes("glm-4.7"), "model should drop when unset");
	assert.ok(!bare.includes("high"), "effort should drop when unset");
	assert.ok(!bare.includes("<accent>*zai*</accent>"), "no model means no provider is emphasized");
	setSessionPersona(null);
});

test("registerUi: model/effort state self-heals from ctx when events were missed", () => {
	const handlers = {};
	registerUi({
		on: (event, handler) => (handlers[event] = handler),
		getMcpServers: () => [],
		getActiveTools: () => [],
	});
	const ctx = {
		ui: {
			setWidget: () => {},
			theme: { fg: (color, text) => `<${color}>${text}</${color}>`, bold: (text) => `*${text}*` },
		},
		model: undefined,
		thinkingLevel: undefined,
	};
	setSessionPersona("leader");
	setStatusModel(undefined, undefined);
	torusChips().clear();

	// startup before the model was selected: no model in the line
	handlers["session_start"]({ type: "session_start", reason: "startup" }, ctx);
	assert.ok(!(torusChips().get("torus") ?? "").includes("glm"), "no model expected yet");

	// same-model persona switch: engine fires NO model_select — a later
	// turn_start must still backfill model+effort from live ctx
	ctx.model = { id: "zai/glm-4.7" };
	ctx.thinkingLevel = "high";
	handlers["turn_start"]({ type: "turn_start" }, ctx);
	assert.ok(
		(torusChips().get("torus") ?? "").includes(personaFg("leader", "glm-4.7")),
		"model must backfill from ctx without a model_select event",
	);
	assert.ok(
		(torusChips().get("torus") ?? "").includes(personaFg("leader", "high")),
		"effort must backfill from ctx without a thinking_level_select event",
	);
	setSessionPersona(null);
	setStatusModel(undefined, undefined);
});

test("statusline: stale cached model loses to live ctx.model on repaint", () => {
	const handlers = {};
	registerUi({
		on: (event, handler) => (handlers[event] = handler),
		getMcpServers: () => [],
		getActiveTools: () => [],
	});
	const ctx = {
		ui: { setWidget: () => {} },
		sessionManager: { getSessionId: () => "sess-stale-model" },
		model: { id: "zai/glm-5.3-flash" },
		thinkingLevel: undefined,
	};
	setSessionPersona("explorer");
	torusChips().clear();
	// the engine moved to flash without emitting model_select (same-model
	// persona switch): a stale cache must never override the live ctx model
	setStatusModel("zai/glm-5.3", undefined);
	handlers["turn_start"]({ type: "turn_start" }, ctx);
	assert.ok(
		(torusChips().get("torus") ?? "").includes(personaFg("explorer", "glm-5.3-flash")),
		"repaint must take the model from ctx.model, not a stale cache",
	);
	setSessionPersona(null);
	setStatusModel(undefined, undefined);
});

test("buildStatus: a credentialed Radius provider joins the chip and highlights a Radius session model", () => {
	const prev = process.env["RADIUS_API_KEY"];
	process.env["RADIUS_API_KEY"] = "torus-test-dummy";
	try {
		const fakeTheme = {
			fg: (color, text) => `<${color}>${text}</${color}>`,
			bold: (text) => `*${text}*`,
		};
		setStatusModel("radius/glm-5.3-flash", "high");
		const live = buildStatus(fakeTheme);
		assert.ok(live.includes("<accent>*radius*</accent>"), "the Radius leg is emphasized as live");
		setStatusModel(undefined, undefined);
		const idle = buildStatus(fakeTheme);
		assert.ok(idle.includes("<dim>radius</dim>"), "Radius dims while no session model runs on it");
	} finally {
		if (prev === undefined) delete process.env["RADIUS_API_KEY"];
		else process.env["RADIUS_API_KEY"] = prev;
		setStatusModel(undefined, undefined);
	}
});

test("buildStatus: engine tag only when overridden", () => {
	setSessionPersona("leader");
	setStatusModel(undefined, undefined);
	assert.ok(!buildStatus().includes("[pi]"), "stock engine tag should be hidden");
	process.env["TORUS_ENGINE"] = "pi-dev";
	try {
		assert.ok(buildStatus().includes("[pi-dev]"), "override tag missing");
	} finally {
		delete process.env["TORUS_ENGINE"];
	}
	setSessionPersona(null);
});

test("buildStatus: MCP count and goal chip render on the torus line", () => {
	setSessionPersona("leader");
	setStatusModel("zai/glm-4.7", "high");
	setStatusExtras(null, null);
	const fakeTheme = {
		fg: (color, text) => `<${color}>${text}</${color}>`,
		bold: (text) => `*${text}*`,
	};
	const bare = buildStatus(fakeTheme);
	assert.ok(!bare.includes("mcp"), "MCP segment should drop when none registered");

	setStatusExtras(
		{ connected: 0, registered: 2 },
		{ status: "active", head: "ship the frobnicator" },
	);
	const loaded = buildStatus(fakeTheme);
	assert.ok(loaded.includes("<warning>mcp:0</warning>"), "down servers should warn");
	assert.ok(
		!loaded.includes("goal"),
		"the objective never rides the statusline; the banner widget carries it",
	);
	setStatusExtras(null, null);
	setSessionPersona(null);
});

test("statusline cost chip: message_end costs accumulate via the shared tally reducer", () => {
	const handlers = {};
	registerUi({
		on: (event, handler) => (handlers[event] = handler),
		getMcpServers: () => [],
		getActiveTools: () => [],
	});
	const ctx = {
		ui: { setWidget: () => {} },
		sessionManager: { getSessionId: () => "sess-cost-sum" },
	};
	torusChips().clear();
	const assistantEnd = (usage) =>
		handlers["message_end"](
			{
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: "hi" }], usage },
			},
			ctx,
		);

	assistantEnd({
		input: 100,
		output: 40,
		cacheRead: 0,
		cacheWrite: 0,
		cost: { input: 0.02, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.03 },
	});
	assistantEnd({
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		cost: { input: 0.004, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.005 },
	});

	assert.equal(
		torusChips().get(COST_STATUS_KEY),
		"cost:$0.035",
		"costs sum across message_end events",
	);
});

test("statusline cost chip: session_start seeds the tally from the session entries", () => {
	const handlers = {};
	registerUi({
		on: (event, handler) => (handlers[event] = handler),
		getMcpServers: () => [],
		getActiveTools: () => [],
	});
	torusChips().clear();
	const usage = (total) => ({ input: 100, output: 40, cost: { total } });
	const entries = [
		{ type: "session", id: "s0", parentId: null },
		{
			type: "message",
			id: "m1",
			parentId: "s0",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "a" }],
				usage: usage(0.02),
				stopReason: "stop",
			},
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			message: { role: "user", content: [{ type: "text", text: "?" }] },
		},
		{
			type: "message",
			id: "m3",
			parentId: "m2",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "b" }],
				usage: usage(0.01),
				stopReason: "stop",
			},
		},
	];
	const ctx = {
		ui: { setWidget: () => {} },
		sessionManager: { getSessionId: () => "sess-seed", getEntries: () => entries },
	};
	handlers["session_start"]({ type: "session_start", reason: "resume" }, ctx);
	assert.equal(
		torusChips().get(COST_STATUS_KEY),
		"cost:$0.030",
		"resumed session seeds past spend from its entries",
	);

	// a live turn adds on top of the seed instead of restarting the tally
	handlers["message_end"](
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "c" }],
				usage: usage(0.005),
			},
		},
		ctx,
	);
	assert.equal(torusChips().get(COST_STATUS_KEY), "cost:$0.035", "seeded past + live turn sum");
});

test("statusline cost chip: registry spend appends as a colored +fleet suffix", async () => {
	const handlers = {};
	registerUi({
		on: (event, handler) => (handlers[event] = handler),
		getMcpServers: () => [],
		getActiveTools: () => [],
	});
	registry.resetRegistryForTesting();
	torusChips().clear();
	const ctx = {
		ui: { setWidget: () => {} },
		sessionManager: { getSessionId: () => "sess-fleet" },
	};
	await registry.startDelegation("fleet-run-1", "builder", "m", "sess-fleet", null);
	registry.updateDelegation("fleet-run-1", {
		text: "working",
		turns: 1,
		usage: { input: 10, output: 5, cost: 0.03 },
	});
	const ownTurn = (total) =>
		handlers["message_end"](
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "x" }],
					usage: { input: 100, output: 40, cost: { total } },
				},
			},
			ctx,
		);

	ownTurn(0.02);
	assert.equal(
		torusChips().get(COST_STATUS_KEY),
		"cost:$0.020+$0.030",
		"delegation spend folds in as the fleet suffix",
	);

	// finishing the run keeps the folded total; registry eviction cannot undo it
	await registry.finishDelegation("fleet-run-1", true, "done", null, { toast: false });
	ownTurn(0.005);
	assert.equal(
		torusChips().get(COST_STATUS_KEY),
		"cost:$0.025+$0.030",
		"finished run's spend stays folded",
	);

	// with a theme the fleet suffix rides warning color; own spend stays plain
	const themed = {
		ui: {
			setWidget: () => {},
			theme: { fg: (color, text) => `<${color}>${text}</${color}>`, bold: (t) => t },
		},
		sessionManager: ctx.sessionManager,
	};
	handlers["message_end"](
		{
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "y" }],
				usage: { input: 1, output: 1, cost: { total: 0.001 } },
			},
		},
		themed,
	);
	assert.equal(torusChips().get(COST_STATUS_KEY), "cost:$0.026<warning>+$0.030</warning>");
	registry.resetRegistryForTesting();
});

test("statusline cost chip: tokens without cost render $0; nothing spent keeps the chip absent", () => {
	const handlers = {};
	registerUi({
		on: (event, handler) => (handlers[event] = handler),
		getMcpServers: () => [],
		getActiveTools: () => [],
	});
	torusChips().clear();
	const mkCtx = (sessionId) => ({
		ui: { setWidget: () => {} },
		sessionManager: { getSessionId: () => sessionId },
	});
	const assistantEnd = (ctx, usage) =>
		handlers["message_end"](
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "hi" }],
					...(usage ? { usage } : {}),
				},
			},
			ctx,
		);

	// tokens spent, model has no catalog price: an explicit $0 beats an ambiguous blank
	assistantEnd(mkCtx("sess-cost-zero"), { input: 10, output: 4 });
	assert.equal(
		torusChips().get(COST_STATUS_KEY),
		"cost:$0",
		"zero cost with tokens spent renders $0",
	);

	// no usage at all: nothing measurable — the entry is cleared, not $0
	assistantEnd(mkCtx("sess-cost-empty"), undefined);
	assert.equal(torusChips().get(COST_STATUS_KEY), undefined, "no usage keeps the chip absent");

	// a fresh session boundary drops the prior session's chip
	handlers["session_start"](
		{ type: "session_start", reason: "new" },
		{ ...mkCtx("sess-cost-fresh"), model: undefined, thinkingLevel: undefined },
	);
	assert.equal(
		torusChips().get(COST_STATUS_KEY),
		undefined,
		"session_start clears the chip for the new session",
	);
});

test("statusline cost chip: TORUS_STATUSLINE_COST=0 never touches the cost key", () => {
	process.env["TORUS_STATUSLINE_COST"] = "0";
	try {
		const handlers = {};
		registerUi({
			on: (event, handler) => (handlers[event] = handler),
			getMcpServers: () => [],
			getActiveTools: () => [],
		});
		torusChips().clear();
		const ctx = {
			ui: {
				setWidget: () => {},
				theme: { fg: (_color, text) => text, bold: (text) => text },
			},
			sessionManager: { getSessionId: () => "sess-cost-off" },
		};
		const assistantEnd = (total) =>
			handlers["message_end"](
				{
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "hi" }],
						usage: {
							input: 100,
							output: 40,
							cacheRead: 0,
							cacheWrite: 0,
							cost: { input: 0.02, output: 0.01, cacheRead: 0, cacheWrite: 0, total },
						},
					},
				},
				ctx,
			);

		assistantEnd(0.03);
		assistantEnd(0.005);
		handlers["session_start"]({ type: "session_start", reason: "new" }, ctx);

		assert.equal(
			torusChips().has(COST_STATUS_KEY),
			false,
			"kill switch: the cost chip never lands in the store",
		);
	} finally {
		delete process.env["TORUS_STATUSLINE_COST"];
	}
});

test("goalChipFor: banner payload for active/paused, collapsed head; complete and empty drop", () => {
	assert.deepEqual(
		goalChipFor({ goal: "x".repeat(300), status: "active", createdAt: 0, notes: [] }),
		{ status: "active", head: `${"x".repeat(239)}…` },
	);
	assert.deepEqual(
		goalChipFor({ goal: "multi\nline   goal", status: "paused", createdAt: 0, notes: [] }),
		{ status: "paused", head: "multi line goal" },
	);
	assert.equal(
		goalChipFor({ goal: "done thing", status: "complete", createdAt: 0, notes: [] }),
		undefined,
	);
	assert.equal(goalChipFor(null), undefined);
	assert.equal(goalChipFor({ goal: "   ", status: "active", createdAt: 0, notes: [] }), undefined);
});

test("goal banner: renders only with a goal, truncates to width, state rides the color", () => {
	const fakeTheme = {
		fg: (color, text) => `<${color}>${text}</${color}>`,
		bold: (text) => `*${text}*`,
	};
	setStatusExtras(null, null);
	setStatusGoal(undefined);
	assert.deepEqual(createGoalBanner(fakeTheme).render(80), [], "no goal, no banner row");

	setStatusGoal({ status: "active", head: "ship the frobnicator" });
	assert.equal(
		globalThis[GOAL_CHIP_KEY]?.head,
		"ship the frobnicator",
		"payload lives on the Symbol.for slot, not a module local: pi gives each manifest entry its own module root",
	);
	const active = createGoalBanner(fakeTheme).render(80);
	assert.equal(active.length, 1);
	assert.ok(active[0].includes("<warning>▶ goal</warning>"), "active label warns");
	assert.ok(active[0].includes("<dim> · </dim>"), "head joins with the chip separator");
	assert.ok(active[0].includes("ship the frobnicator"), "objective head renders");

	setStatusExtras(null, { status: "paused", head: "y".repeat(120) });
	const paused = createGoalBanner(fakeTheme).render(40);
	assert.equal(paused.length, 1);
	assert.ok(paused[0].includes("<dim>■ goal</dim>"), "paused label dims");
	const plain = paused[0].replaceAll(/<[^>]+>|\x1b\[[0-9]*m/g, "");
	assert.ok(plain.includes("..."), "head truncates with an ellipsis");
	assert.equal(plain.length, 40, "banner fits the terminal width exactly");

	setStatusExtras(null, null);
});

test("status band: torus and goal row heads pad to one column so separators align", () => {
	// identity painter: fake-theme literal tags and bold asterisks would count
	// as columns, so alignment is measured on an unstyled render
	const flat = { fg: (_color, text) => text, bold: (text) => text };
	setSessionPersona("leader");
	setStatusGoal({ status: "active", head: "align the band" });
	const torusDot = buildStatus(flat).indexOf("·");
	const goalDot = createGoalBanner(flat).render(80)[0].indexOf("·");
	assert.equal(torusDot, STATUS_HEAD_WIDTH + 1, "torus row separator column");
	assert.equal(goalDot, STATUS_HEAD_WIDTH + 1, "goal row separator column");
	setSessionPersona(null);
	setStatusGoal(undefined);
});

test("status band: a live fleet row expands the torus head pad, its exit collapses it", () => {
	setSessionPersona("leader");
	assert.ok(buildStatus().startsWith("◉ torus · "), "no companions, no pad");
	registry.startDelegation("band-pad-1", "builder", "zai/glm-5.3-flash", "sess", "probe");
	assert.ok(
		buildStatus().startsWith(`◉ torus${" ".repeat(STATUS_HEAD_WIDTH - 7)} · `),
		"a running delegation pads the head to the band column",
	);
	registry.resetRegistryForTesting();
	assert.ok(buildStatus().startsWith("◉ torus · "), "companions gone, pad collapses");
	setSessionPersona(null);
});

test("built-in keywords: trio present, user file overrides same key, new keys merge", () => {
	assert.deepEqual(Object.keys(DEFAULT_KEYWORDS).sort(), ["blueprint", "deepwork", "team"]);
	const merged = mergeKeywords({ deepwork: "custom", mine: "new" });
	assert.equal(merged.deepwork, "custom");
	assert.equal(merged.mine, "new");
	assert.equal(merged.blueprint, DEFAULT_KEYWORDS.blueprint);
});
const { validateMonitorSpec } = await import("../extensions/monitor/index.ts");

test("formatDoctorReport: icons, summary line, fail/warn counts", () => {
	const checks = [
		{ name: "engine", status: "ok", detail: "pi 0.99.1" },
		{ name: "lsp", status: "warn", detail: "absent" },
		{ name: "auth", status: "fail", detail: "missing" },
	];
	const report = formatDoctorReport(checks);
	assert.match(report, /3 checks: 1 fail, 1 warn/);
	assert.match(report, /✓ engine: pi 0.99.1/);
	assert.match(report, /⚠ lsp: absent/);
	assert.match(report, /✗ auth: missing/);
});

test("buildAstgrepArgs: pattern, language, paths, rewrite ordering", () => {
	assert.deepEqual(buildAstgrepArgs("foo($X)", "ts"), ["run", "-p", "foo($X)", "-l", "ts", "."]);
	assert.deepEqual(buildAstgrepArgs("p", undefined, ["a", "b"], "r($X)"), [
		"run",
		"-p",
		"p",
		"--rewrite",
		"r($X)",
		"a",
		"b",
	]);
});

test("searchSessions: finds matches with uuid, project, snippet; limit respected", () => {
	const root = mkdtempSync(path.join(tmpdir(), "torus-sessions-"));
	const proj = path.join(root, "--proj-a--");
	mkdirSync(proj);
	const sessionId = "01234567-89ab-cdef-0123-456789abcdef";
	writeFileSync(
		path.join(proj, `2026-09-30T10-00-00-000Z_${sessionId}.jsonl`),
		'{"type":"message","message":{"role":"user","content":[{"type":"text","text":"fix the mailbox cursors please"}]}}\n',
	);
	const hits = searchSessions("mailbox cursors", root, 5);
	assert.equal(hits.length, 1);
	assert.equal(hits[0]?.sessionId, sessionId);
	assert.equal(hits[0]?.project, "--proj-a--");
	assert.match(hits[0]?.snippet ?? "", /mailbox cursors/);
	assert.equal(searchSessions("nonexistent", root, 5).length, 0);
});

test("findSessionFile: uuid-suffix match across project dirs; null when absent", () => {
	const root = mkdtempSync(path.join(tmpdir(), "torus-sessions-find"));
	const projA = path.join(root, "--proj-a--");
	const projB = path.join(root, "--proj-b--");
	mkdirSync(projA);
	mkdirSync(projB);
	const sessionId = "fedcba98-7654-3210-fed-cba987654321";
	const expected = path.join(projB, `2026-10-04T15-00-00-000Z_${sessionId}.jsonl`);
	writeFileSync(expected, "{}\n");
	// decoys: same timestamp, different session id; same session prefix, not a suffix match
	writeFileSync(
		path.join(projA, "2026-10-04T15-00-00-000Z_00000000-0000-0000-0000-000000000000.jsonl"),
		"{}\n",
	);
	writeFileSync(path.join(projA, `2026-10-04T15-00-00-000Z-prefix-${sessionId}.jsonl.bak`), "{}\n");

	assert.equal(findSessionFile(sessionId, root), expected);
	assert.equal(findSessionFile("01234567-89ab-cdef-0123-456789abc000", root), null);
	assert.equal(findSessionFile(sessionId, path.join(root, "no-such-dir")), null);
});

test("detectKeyword: word-boundary match, regex metachars safe, first hit wins", () => {
	const map = { deepwork: "full precision mode", "c++": "lang mode" };
	assert.equal(detectKeyword("let's deepwork this", map), "deepwork");
	assert.equal(detectKeyword("deepworking is not a keyword hit", map), null);
	assert.equal(detectKeyword("regex c++ literal", map), "c++");
});

test("validateMonitorSpec: name charset and interval floor", () => {
	assert.equal(validateMonitorSpec("ci-tail", 30), null);
	assert.equal(validateMonitorSpec("Bad Name", 30) !== null, true);
	assert.equal(validateMonitorSpec("ok", 4) !== null, true);
});

test("splitMouseBuffer: complete wheels dispatch, split fragments hold, dead fragments free trailing keys", async () => {
	const { splitMouseBuffer } = await import("../extensions/browser/index.ts");
	let ticks = 0;
	const wheel = () => {
		ticks += 1;
	};
	const complete = splitMouseBuffer("\x1b[<65;10;8M", wheel);
	assert.equal(complete.keys, "", "complete wheel consumed");
	assert.equal(complete.held, "");
	assert.equal(ticks, 1, "wheel dispatched");

	const split = splitMouseBuffer("\x1b[<6", wheel);
	assert.deepEqual([split.keys, split.held], ["", "\x1b[<6"], "partial wheel held for next chunk");

	const merged = splitMouseBuffer(`${split.held}5;10;8M`, wheel);
	assert.equal(merged.keys, "", "held prefix completes across chunks");

	const freedEsc = splitMouseBuffer("\x1b[<6\x1b", wheel);
	assert.equal(freedEsc.keys, "\x1b", "dead fragment stripped, ESC passes through");
	assert.equal(freedEsc.held, "");

	const plain = splitMouseBuffer("jk", wheel);
	assert.equal(plain.keys, "jk", "plain keys untouched");
});

test("personaModel maps personas to session models (explicit model field honored, chain head fallback)", async () => {
	const { personaModel, parseAgentFile } = await import("../extensions/personas.ts");
	const leader = personaModel("leader");
	const explorer = personaModel("explorer");
	assert.ok(leader?.includes("glm-5.4"), `leader maps to a glm-5.4 model, got ${String(leader)}`);
	assert.ok(
		explorer?.includes("flash"),
		`explorer maps to the flash chain, got ${String(explorer)}`,
	);
	assert.equal(personaModel("does-not-exist"), null, "unknown persona has no model");

	const pinned = parseAgentFile(
		"pinned.md",
		"---\nname: probe\ndescription: probe agent\nchain: fast\nmodel: zai/glm-5.3-flash\n---\nbody",
	);
	assert.equal(pinned?.model, "zai/glm-5.3-flash", "explicit model frontmatter parses");
});

test("alt+p paints the engine's live model even across duplicated ui module instances", async () => {
	const home = mkdtempSync(path.join(tmpdir(), "torus-altp-model-"));
	const prevHome = process.env["TORUS_HOME"];
	process.env["TORUS_HOME"] = home;
	try {
		// pi loads every manifest entry with its own module graph, so the ui
		// copy the prompts entry repaints through never sees model_select
		// events — only the query-busted copy below owns the listeners
		const uiEntry = await import(`../extensions/ui/index.ts?entry-copy=${Date.now()}`);
		const promptsMod = await import("../extensions/prompts/index.ts");

		const engine = { model: { id: "glm-5.3", provider: "zai" } };
		const listeners = new Map();
		const shortcuts = new Map();
		const sameModel = (a, b) => a?.provider === b?.provider && a?.id === b?.id;
		const pi = {
			on: (event, handler) => {
				if (!listeners.has(event)) listeners.set(event, []);
				listeners.get(event).push(handler);
			},
			emit: async (event, payload) => {
				for (const handler of listeners.get(event) ?? []) await handler(payload, ctx);
			},
			registerShortcut: (keys, def) => shortcuts.set(keys, def),
			registerCommand: () => {},
			getMcpServers: () => [],
			getActiveTools: () => [],
			setModel: async (model) => {
				const previous = engine.model;
				engine.model = model;
				if (!sameModel(previous, model)) {
					await pi.emit("model_select", {
						type: "model_select",
						model,
						previousModel: previous,
						source: "set",
					});
				}
				return true;
			},
		};
		const ctx = {
			get model() {
				return engine.model;
			},
			thinkingLevel: undefined,
			modelRegistry: {
				find: (provider, id) =>
					provider === "zai" && id === "glm-5.3-flash"
						? { id: "glm-5.3-flash", provider: "zai" }
						: { id: "glm-5.3", provider: "zai" },
			},
			sessionManager: { getSessionId: () => `sess-altp-${Date.now()}` },
			ui: {
				setWidget: () => {},
				notify: () => {},
				theme: undefined,
			},
		};

		promptsMod.registerPrompts(pi);
		uiEntry.registerUi(pi);
		torusChips().clear();
		await pi.emit("session_start", { type: "session_start" });

		// land on explorer like the user: the final dreamer->explorer hop is a
		// same-model switch, so the engine never emits model_select for it
		let finalPaint = "";
		for (let i = 0; i < 8; i++) {
			await shortcuts.get("alt+p").handler(ctx);
			finalPaint = (torusChips().get("torus") ?? "").replaceAll(/\x1b\[[0-9;]*m/g, "");
			if (finalPaint.split(" · ")[1] === "explorer") break;
		}
		assert.ok(finalPaint.includes("explorer"), `expected explorer persona, got: ${finalPaint}`);
		assert.ok(
			finalPaint.includes("glm-5.3-flash"),
			`same-model switch must repaint the engine's live model, got: ${finalPaint}`,
		);
		setSessionPersona(null);
	} finally {
		if (prevHome === undefined) delete process.env["TORUS_HOME"];
		else process.env["TORUS_HOME"] = prevHome;
	}
});

test("statusline renders the permission chip in every mode", () => {
	setStatusPermission("auto");
	assert.ok(buildStatus().split(" · ").includes("perm:auto"));
	setStatusPermission("auto", true);
	assert.ok(buildStatus().split(" · ").includes("perm:auto·ask"));
	setStatusPermission("bypass");
	assert.ok(buildStatus().split(" · ").includes("perm:bypass"));
	setStatusPermission("default");
	assert.ok(buildStatus().split(" · ").includes("perm:default"));
});

test("torus statusline wraps chips onto rows instead of truncating the line", () => {
	const line = createTorusStatusline();
	torusChips().clear();
	setTorusChip("torus", "torus · leader · glm-4.7 · high · zai|opencode-go · perm:default");
	setTorusChip("torus:cost", "cost:$0.015");
	setTorusChip("torus:sandbox", "sbx:off");
	setTorusChip("torus:worktree", "wt:2");

	const rows = line.render(70);
	assert.equal(rows.length, 2, "chips wrap onto a second row at narrow widths");
	assert.match(rows[0], /perm:default/);
	assert.match(rows[1], /sbx:off/, "trailing chips survive instead of being ellipsized away");
	assert.match(rows[1], /wt:2/);
	for (const row of rows) {
		assert.ok(!row.startsWith("·"), "wrapped rows must not open with a separator");
		assert.ok(!row.endsWith("·"), "wrapped rows must not end with a dangling separator");
	}

	const wide = line.render(400);
	assert.equal(wide.length, 1, "wide terminals keep one row");
	assert.ok(wide[0].includes("perm:default · cost:"), "chip boundaries need the separator too");
	for (const key of ["torus", "torus:cost", "torus:sandbox", "torus:worktree"]) {
		setTorusChip(key, undefined);
	}
	assert.deepEqual(line.render(400), [], "no chips renders nothing");
});

test("statusline chip boundaries carry the same dim dot as the composite chip", () => {
	const painter = {
		fg: (color, text) => `<${color}>${text}</${color}>`,
		bold: (text) => `*${text}*`,
	};
	const line = createTorusStatusline(painter);
	torusChips().clear();
	setTorusChip("torus", "torus · perm:auto · mcp:2 · lsp:2");
	setTorusChip("torus:cost", "cost:$0.01");

	const [row] = line.render(200);
	assert.ok(
		row.includes("lsp:2<dim> · </dim>cost:"),
		`composite→chip boundary must use the dim separator, got: ${row}`,
	);

	torusChips().set("torus:cost", "cost:$0.01");
	const narrow = line.render(36);
	assert.equal(narrow.length, 2, "narrow width wraps the cost chip to its own row");
	assert.ok(
		narrow[1].startsWith("cost:"),
		"wrapped row must open with the chip, not the separator",
	);
	assert.ok(narrow[0].endsWith("lsp:2"), "row break must not leave a dangling separator");
	torusChips().clear();
});

test("mcp poll: a stale pi/ctx tick clears the timer instead of crashing", async () => {
	const handlers = {};
	let stale = false;
	registerUi({
		on: (event, handler) => (handlers[event] = handler),
		// One registered, never-connected server keeps the poll alive past its
		// first tick; flipping `stale` simulates the engine invalidating the
		// captured pi after a session replacement (/reload).
		getMcpServers: () => {
			if (stale)
				throw new Error("This extension ctx is stale after session replacement or reload.");
			return [{ name: "x" }];
		},
		getActiveTools: () => [],
	});
	const ctx = {
		ui: { setWidget: () => {} },
		sessionManager: { getSessionId: () => "sess-mcp-poll" },
		model: undefined,
		thinkingLevel: undefined,
	};
	handlers["session_start"]({ type: "session_start", reason: "startup" }, ctx);
	stale = true;
	// Two poll ticks at the 250ms cadence: the first throws inside the timer
	// callback and must self-destruct; without the guard the throw escapes a
	// timer callback and kills the process, and a failed clear throws again
	// on the second tick.
	await new Promise((resolve) => setTimeout(resolve, 700));
});
