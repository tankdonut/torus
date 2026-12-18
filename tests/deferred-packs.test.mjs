import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

// The deferred-packs shim stands in for pi-web-access and pi-lsp-client in the
// manifest: its factory returns before they load, the first agent turn waits
// for the load, session_start is replayed to a late subscriber, and a
// before_agent_start emission in flight during the load reaches the handlers
// registered meanwhile. The recording pi below mirrors the engine's
// per-emission snapshot (a handler registered during an emission is not
// called for it); the last test loads the real packs, token-free.

const { DEFERRED_PACKS, deferPacks, engineJitiAliases } = await import(
	"../extensions/deferred-packs/index.ts"
);

const noop = () => {};

/** Records like the engine: handlers per event in registration order, tools by name. */
function recordingPi() {
	const handlers = new Map();
	const tools = new Map();
	const base = {
		handlers,
		tools,
		on(type, handler) {
			const list = handlers.get(type) ?? [];
			list.push(handler);
			handlers.set(type, list);
			return () => {
				const current = handlers.get(type) ?? [];
				handlers.set(
					type,
					current.filter((h) => h !== handler),
				);
			};
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		getActiveTools: () => [...tools.keys()],
		getAllTools: () => [...tools.values()],
		setActiveTools: noop,
	};
	return new Proxy(base, {
		get(target, prop) {
			if (prop in target) return target[prop];
			return noop;
		},
	});
}

/** Emit like the engine: snapshot the handler list, then await each handler. */
async function emit(pi, type, event = { type }, ctx = {}) {
	const results = [];
	for (const handler of [...(pi.handlers.get(type) ?? [])]) results.push(await handler(event, ctx));
	return results;
}

const CTX = {
	isIdle: () => true,
	modelRegistry: { getModels: () => Promise.resolve([]) },
	ui: new Proxy({}, { get: () => noop }),
};

function packRoot(name, source) {
	const root = mkdtempSync(path.join(tmpdir(), `torus-deferred-packs-${name}-`));
	writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
	const file = path.join(root, "pack.js");
	if (source !== undefined) writeFileSync(file, source);
	return { root, file: path.relative(root, file) };
}

test("the factory returns before the load and the first agent turn waits for it", async () => {
	const { root, file } = packRoot(
		"order",
		`globalThis.__packCalls = [];
export default function (pi) {
	pi.on("session_start", (event) => { globalThis.__packCalls.push("session_start:" + event.reason); });
	pi.on("before_agent_start", () => { globalThis.__packCalls.push("before_agent_start"); return { systemPrompt: "from pack" }; });
	pi.registerTool({ name: "pack_tool", parameters: {}, execute: async () => ({ content: [] }) });
}`,
	);
	const pi = recordingPi();
	deferPacks(pi, root, [file]);
	assert.equal(pi.tools.size, 0, "nothing is registered before the load");
	assert.equal(globalThis.__packCalls, undefined, "the load has not started in the factory's tick");

	await emit(pi, "session_start", { type: "session_start", reason: "startup" }, CTX);
	const first = await emit(pi, "before_agent_start", { type: "before_agent_start" }, CTX);
	assert.deepEqual(
		first,
		[{ systemPrompt: "from pack" }],
		"the in-flight turn sees the pack's result",
	);
	assert.deepEqual(globalThis.__packCalls, ["session_start:startup", "before_agent_start"]);
	assert.ok(pi.tools.has("pack_tool"), "the pack's tools are registered once loaded");

	const second = await emit(pi, "before_agent_start", { type: "before_agent_start" }, CTX);
	assert.equal(second.length, 2, "from the next turn the engine calls the pack's handler itself");
	assert.deepEqual(second[1], { systemPrompt: "from pack" });
	assert.deepEqual(globalThis.__packCalls, [
		"session_start:startup",
		"before_agent_start",
		"before_agent_start",
	]);
	rmSync(root, { recursive: true, force: true });
});

test("a later session_start reaches the pack through the engine, not as a replay", async () => {
	const { root, file } = packRoot(
		"replay",
		`globalThis.__packCalls = [];
export default function (pi) {
	pi.on("session_start", (event) => { globalThis.__packCalls.push("session_start:" + event.reason); });
}`,
	);
	const pi = recordingPi();
	deferPacks(pi, root, [file]);
	await emit(pi, "session_start", { type: "session_start", reason: "startup" }, CTX);
	await emit(pi, "before_agent_start", { type: "before_agent_start" }, CTX);
	await emit(pi, "session_start", { type: "session_start", reason: "new" }, CTX);
	assert.deepEqual(globalThis.__packCalls, ["session_start:startup", "session_start:new"]);
	rmSync(root, { recursive: true, force: true });
});

test("a pack that fails to load is reported once and does not block the turn", async () => {
	const { root, file } = packRoot("failing");
	mkdirSync(path.join(root, "good"));
	writeFileSync(
		path.join(root, "good", "pack.js"),
		"export default function (pi) { pi.registerTool({ name: 'good_tool', parameters: {}, execute: async () => ({ content: [] }) }); }",
	);

	const notices = [];
	const realWrite = process.stderr.write;
	process.stderr.write = (chunk) => {
		notices.push(String(chunk));
		return true;
	};
	try {
		const pi = recordingPi();
		deferPacks(pi, root, [file, "good/pack.js"]);
		const results = await emit(pi, "before_agent_start", { type: "before_agent_start" }, CTX);
		assert.deepEqual(results, [undefined]);
		assert.ok(pi.tools.has("good_tool"), "the pack after the failing one still loads");
	} finally {
		process.stderr.write = realWrite;
	}
	assert.equal(notices.length, 1, "one stderr notice");
	assert.match(notices[0], /deferred-packs\] pack\.js failed to load/);
	rmSync(root, { recursive: true, force: true });
});

test("the alias map points the packs' peers at the engine's copies, every target on disk", () => {
	const alias = engineJitiAliases(process.cwd());
	const engineDir = path.join("node_modules", "@earendil-works", "pi-coding-agent");
	assert.equal(
		alias["@earendil-works/pi-coding-agent"],
		path.join(process.cwd(), engineDir, "dist", "index.js"),
	);
	assert.ok(
		alias["@earendil-works/pi-ai"].endsWith(
			path.join(engineDir, "dist", "core", "extensions", "pi-ai-extension-view.js"),
		),
	);
	assert.equal(alias["@earendil-works/pi-ai/compat"], alias["@earendil-works/pi-ai"]);
	for (const target of Object.values(alias))
		assert.ok(path.isAbsolute(target), `alias target must be absolute: ${target}`);
});

test("without a session the packs never load: metadata commands exit first", async () => {
	const { root, file } = packRoot(
		"nosession",
		"export default function (pi) { pi.registerTool({ name: 'pack_tool', parameters: {}, execute: async () => ({ content: [] }) }); }",
	);
	const pi = recordingPi();
	deferPacks(pi, root, [file]);
	await new Promise((resolve) => setTimeout(resolve, 4 * 50));
	assert.equal(pi.tools.size, 0, "no session_start, no load");
	rmSync(root, { recursive: true, force: true });
});

test("an idle session loads the packs in the background, before any turn", async () => {
	const { root, file } = packRoot(
		"idle",
		"export default function (pi) { pi.registerTool({ name: 'pack_tool', parameters: {}, execute: async () => ({ content: [] }) }); }",
	);
	const pi = recordingPi();
	deferPacks(pi, root, [file]);
	await emit(pi, "session_start", { type: "session_start", reason: "startup" }, CTX);
	const deadline = performance.now() + 2000;
	while (!pi.tools.has("pack_tool") && performance.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.ok(pi.tools.has("pack_tool"), "the quiet-loop trigger loads without a turn");
	assert.equal(
		pi.handlers.has("before_agent_start"),
		true,
		"the barrier stays armed for the first turn",
	);
	rmSync(root, { recursive: true, force: true });
});

test("a TTY session loads after the first TUI frame, and only then", async () => {
	const { root, file } = packRoot(
		"tty",
		"export default function (pi) { pi.registerTool({ name: 'pack_tool', parameters: {}, execute: async () => ({ content: [] }) }); }",
	);
	const pi = recordingPi();
	const stream = {
		isTTY: true,
		write() {
			return true;
		},
	};
	const original = stream.write;
	deferPacks(pi, root, [file], { stdout: stream });
	await emit(pi, "session_start", { type: "session_start", reason: "startup" }, CTX);
	assert.notEqual(stream.write, original, "session_start arms the frame trigger");
	stream.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l");
	stream.write("\x1b[?u\x1b[c\x1b]10;?\x07");
	await new Promise((resolve) => setTimeout(resolve, 4 * 50));
	assert.equal(pi.tools.size, 0, "alt-screen and terminal queries are not a frame");

	stream.write("\x1b[1;1H\x1b[2Kheader\x1b[2;1H\x1b[2K");
	assert.equal(stream.write, original, "the wrapper restores the original write after the frame");
	const deadline = performance.now() + 2000;
	while (!pi.tools.has("pack_tool") && performance.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.ok(pi.tools.has("pack_tool"), "the first frame starts the load");
	rmSync(root, { recursive: true, force: true });
});

test("the real packs load through the shim and register their tools", async () => {
	const pi = recordingPi();
	deferPacks(pi, process.cwd(), DEFERRED_PACKS);
	assert.equal(pi.tools.size, 0);
	await emit(pi, "session_start", { type: "session_start", reason: "startup" }, CTX);
	await emit(pi, "before_agent_start", { type: "before_agent_start" }, CTX);
	for (const name of ["web_search", "fetch_content", "get_search_content", "source_check"]) {
		assert.ok(pi.tools.has(name), `pi-web-access tool missing: ${name}`);
	}
	for (const name of [
		"lsp_diagnostics",
		"lsp_goto_definition",
		"lsp_find_references",
		"lsp_symbols",
		"lsp_prepare_rename",
		"lsp_rename",
	]) {
		assert.ok(pi.tools.has(name), `pi-lsp-client tool missing: ${name}`);
	}
});
