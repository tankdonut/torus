import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Theme } from "@earendil-works/pi-coding-agent";

const home = mkdtempSync(path.join(tmpdir(), "torus-persona-state-"));
process.env["TORUS_HOME"] = home;

const { applyPersonaTheme } = await import("../extensions/persona-theme.ts");
const { personaFg } = await import("../extensions/torus-status.ts");
const prompts = await import("../extensions/prompts/index.ts");
const { projectStateDir } = await import("../extensions/fsutil.ts");
const { sessionFileExists } = await import("../extensions/session-files.ts");

const realTheme = new Theme(
	{ muted: "#888888", text: "#ffffff", thinkingXhigh: "#aaaaaa" },
	{ selectedBg: "#222222" },
	"dark",
	// Engine-loaded themes always carry their name (theme-controller passes
	// options.name); persona-theme resolves its base instance from it.
	{ name: "dark" },
);
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

function makeUi() {
	const calls = [];
	// The live theme carries its name (real ones do); persona-theme resolves
	// its base instance from that name, never from settings.json.
	let current = { name: "dark", live: "plain-object reconstruction" };
	return {
		calls,
		ctx: {
			ui: {
				get theme() {
					return current;
				},
				getTheme: (_name) => realTheme,
				setTheme: (t) => {
					current = t;
					calls.push(t);
					return { success: true };
				},
			},
		},
	};
}

test("persona theme applies on the next macrotask as a real-Theme override", async () => {
	const { calls, ctx } = makeUi();
	applyPersonaTheme(ctx, "builder");
	// Synchronous window: the engine's post-rebind applyFromSettings still runs
	// here — nothing may be applied yet.
	assert.equal(calls.length, 0);
	await tick();
	assert.equal(calls.length, 1);
	const override = calls[0];
	assert.ok(override instanceof Theme);
	assert.equal(override.getThinkingBorderColor("thinking")("hello"), personaFg("builder", "hello"));
});

test("deferred apply lands after the engine's settings-theme reset (resume clobber)", async () => {
	const { calls, ctx } = makeUi();
	applyPersonaTheme(ctx, "reviewer");
	// Simulate themeController.applyFromSettings() firing synchronously after
	// session_start handlers return — the /resume, /new, /fork, /reload path.
	ctx.ui.setTheme(realTheme);
	assert.equal(calls.length, 1);
	await tick();
	assert.equal(calls.length, 2);
	assert.ok(calls[1] instanceof Theme);
	assert.notEqual(calls[1], realTheme);
	assert.equal(calls[1].getThinkingBorderColor("thinking")("x"), personaFg("reviewer", "x"));
});

test("persona null restores the real base theme, deferred", async () => {
	const { calls, ctx } = makeUi();
	applyPersonaTheme(ctx, null);
	assert.equal(calls.length, 0);
	await tick();
	assert.equal(calls.length, 1);
	assert.equal(calls[0], realTheme);
});

test("rapid persona switches keep last-call-wins order (timer FIFO)", async () => {
	const { calls, ctx } = makeUi();
	applyPersonaTheme(ctx, "builder");
	applyPersonaTheme(ctx, "looker");
	await tick();
	assert.equal(calls.length, 2);
	assert.equal(calls[1].getThinkingBorderColor("thinking")("x"), personaFg("looker", "x"));
});

test("base-instance resolution follows the live theme's name, not settings", async () => {
	const lightTheme = new Theme(
		{ muted: "#777777", text: "#222222", thinkingXhigh: "#555555" },
		{ selectedBg: "#eeeeee" },
		"dark",
		{ name: "light" },
	);
	const calls = [];
	let current = { name: "light", live: "plain-object reconstruction" };
	const ctx = {
		ui: {
			get theme() {
				return current;
			},
			getTheme: (name) => (name === "light" ? lightTheme : realTheme),
			setTheme: (t) => {
				current = t;
				calls.push(t);
				return { success: true };
			},
		},
	};
	applyPersonaTheme(ctx, "builder");
	await tick();
	assert.equal(calls.length, 1);
	// The override derives from the live (light) instance: a --use-theme boot
	// must survive the persona re-apply instead of flipping to settings.json.
	assert.equal(Object.getPrototypeOf(calls[0]), lightTheme);

	// A live theme with no resolvable name leaves the live theme rendering.
	const nameless = [];
	const bareCtx = {
		ui: {
			get theme() {
				return { live: "nameless reconstruction" };
			},
			getTheme: () => undefined,
			setTheme: (t) => {
				nameless.push(t);
				return { success: true };
			},
		},
	};
	applyPersonaTheme(bareCtx, "builder");
	await tick();
	assert.equal(nameless.length, 0);
});

// Per-project persona state: writes land under TORUS_HOME/state/--<cwd>--/persona/,
// and GC is orphan-only.
const { projectKeyFor } = await import("../extensions/fsutil.ts");
const dashedCwd = projectKeyFor(process.cwd());
const personaStateDir = () => path.join(projectStateDir(), "persona");
const personaFile = (id) => path.join(personaStateDir(), `${id}.json`);
const ageFile = (file, days) => {
	const aged = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
	utimesSync(file, aged, aged);
};

test("persona write lands under the project state dir for the sandboxed cwd", () => {
	try {
		prompts.persistPersona("sess-a", "builder");
		const expected = path.join(home, "state", dashedCwd, "persona", "sess-a.json");
		assert.equal(personaFile("sess-a"), expected);
		assert.equal(existsSync(expected), true);
		assert.deepEqual(JSON.parse(readFileSync(expected, "utf8")), { persona: "builder" });
		assert.equal(prompts.restorePersona("sess-a"), "builder");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("orphan GC prunes an aged orphan and keeps a fresh one (age floor)", () => {
	try {
		const sessionsRoot = path.join(home, "sessions");
		mkdirSync(sessionsRoot, { recursive: true });
		prompts.persistPersona("sess-gone", "builder");
		prompts.persistPersona("sess-fresh", "builder");
		ageFile(personaFile("sess-gone"), 40);

		const removed = prompts.prunePersonaOrphans(() => false);
		assert.equal(removed, 1);
		assert.equal(existsSync(personaFile("sess-gone")), false);
		assert.equal(existsSync(personaFile("sess-fresh")), true);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("orphan GC keeps aged state for a live session (injected sessionFileExists)", () => {
	try {
		const sessionsRoot = path.join(home, "sessions");
		mkdirSync(sessionsRoot, { recursive: true });
		writeFileSync(path.join(sessionsRoot, "hit_sess-live.jsonl"), "", "utf8");
		prompts.persistPersona("sess-live", "builder");
		ageFile(personaFile("sess-live"), 40);

		const removed = prompts.prunePersonaOrphans((id) => sessionFileExists(id, sessionsRoot));
		assert.equal(removed, 0);
		assert.equal(existsSync(personaFile("sess-live")), true);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("unreadable sessions root keeps all persona state", () => {
	try {
		prompts.persistPersona("sess-null", "builder");
		ageFile(personaFile("sess-null"), 40);

		const missingRoot = path.join(home, "no-such-sessions-root");
		const removed = prompts.prunePersonaOrphans((id) => sessionFileExists(id, missingRoot));
		assert.equal(removed, 0);
		assert.equal(existsSync(personaFile("sess-null")), true);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
