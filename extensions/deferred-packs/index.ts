/**
 * torus — deferred external packs.
 *
 * pi-web-access and pi-lsp-client cost roughly 450 ms of every cold start (a
 * 1.2 MB bundle plus a TypeScript source tree, both through jiti), yet nothing
 * needs them before the first turn. This extension stands in for them in the
 * manifest: its factory returns at once, and the packs load once the TUI has
 * painted (the first frame written to stdout) or, in a session with no TUI
 * (rpc, print), once the event loop goes quiet after session_start, so the
 * load runs behind the user's reading time instead of ahead of the first
 * paint. A session that goes straight to a turn (print mode) may get there
 * first: its before_agent_start starts the load and waits for it, so the
 * model never sees a session without their tools. session_start is replayed
 * to a pack that subscribes after the event fired, and a before_agent_start
 * emission in flight while a pack loads is forwarded to the handlers the
 * pack registered meanwhile, which the engine's per-emission snapshot would
 * otherwise skip. Metadata commands (--list-models, --help) start no
 * session, so they never load the packs at all.
 *
 * The packs load through the same loader and alias map the engine uses for
 * its own extension imports (jiti; the engine's typebox and pi-ai extension
 * view), so their tools register exactly as they did from the manifest. A
 * pack that fails to load leaves the session without its tools and says so
 * once on stderr.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { gateExtension, type PlatformSupport } from "../platform.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

/** Pack entry files relative to the torus root, in the order the manifest listed them. */
export const DEFERRED_PACKS = [
	"node_modules/pi-web-access/dist/index.js",
	"node_modules/pi-lsp-client/src/index.ts",
] as const;

/** Events replayed to a pack that subscribes to them after they already fired. */
const REPLAYED = new Set<string>(["session_start"]);

/** Poll cadence of the quiet-loop trigger; the load starts after this many on-time ticks. */
const IDLE_POLL_MS = 50;
const IDLE_QUIET_TICKS = 2;

/** The first stdout write that positions the cursor by row and column or clears a line is a TUI frame. */
const FIRST_FRAME = /\x1b\[(?:\d+;\d+H|2K)/;

type PackHandler = (event: never, ctx: ExtensionContext) => unknown;

/**
 * The alias map the engine hands its own jiti (getAliases in the engine's
 * core/extensions/loader.js): an extension sees the engine's typebox and the
 * pi-ai extension view, not whatever copy Node would resolve from the pack's
 * own position in node_modules. A target missing on disk stays out, so jiti
 * falls back to plain resolution for that specifier.
 */
export function engineJitiAliases(root: string): Record<string, string> {
	const engineDir = path.join(root, "node_modules", "@earendil-works", "pi-coding-agent");
	const engineRequire = createRequire(path.join(engineDir, "package.json"));
	const piAiView = path.join(engineDir, "dist", "core", "extensions", "pi-ai-extension-view.js");
	const alias: Record<string, string> = {};
	const add = (specifier: string, target: string | null): void => {
		if (target !== null && existsSync(target)) alias[specifier] = target;
	};
	const resolved = (specifier: string): string | null => {
		try {
			return engineRequire.resolve(specifier);
		} catch {
			return null;
		}
	};
	add("@earendil-works/pi-coding-agent", path.join(engineDir, "dist", "index.js"));
	add("@earendil-works/pi-ai", piAiView);
	add("@earendil-works/pi-ai/compat", piAiView);
	for (const specifier of [
		"@earendil-works/pi-agent-core",
		"@earendil-works/pi-tui",
		"@earendil-works/pi-ai/models",
		"@earendil-works/pi-ai/oauth",
		"@earendil-works/pi-ai/providers/all",
		"typebox",
		"typebox/compile",
		"typebox/value",
	]) {
		add(specifier, resolved(specifier));
	}
	return alias;
}

/**
 * Stand in for `packs` (entry files under `root`) on `pi`: return at once,
 * load them after the first TUI frame or, without a TTY, once the loop goes
 * quiet after session_start, and gate the first agent turn on that load.
 * Exported for tests, which drive it with a recording pi.
 */
export function deferPacks(
	pi: ExtensionAPI,
	root: string,
	packs: readonly string[],
	options: { stdout?: FrameStream } = {},
): void {
	const recorded = new Map<string, { event: unknown; ctx: ExtensionContext }>();
	const packHandlers = new Map<string, PackHandler[]>();
	let awaiting = false;
	let forwardOnResume = false;
	let loading: Promise<void> | null = null;
	let poll: ReturnType<typeof setInterval> | null = null;

	const start = (): void => {
		loading ??= load();
	};

	/**
	 * The no-TTY trigger: start the load once the event loop has been quiet
	 * for IDLE_QUIET_TICKS poll ticks. A tick that fires on time means the
	 * engine's startup burst is over; a late tick resyncs, so an idle gap
	 * inside it does not count. Unref'd: the poll never keeps a process alive.
	 */
	function armIdleTrigger(): void {
		if (loading || poll) return;
		let expected = performance.now() + IDLE_POLL_MS;
		let quiet = 0;
		poll = setInterval(() => {
			if (loading) {
				disarm();
				return;
			}
			const now = performance.now();
			const onTime = now - expected < IDLE_POLL_MS / 2;
			quiet = onTime ? quiet + 1 : 0;
			expected = onTime ? expected + IDLE_POLL_MS : now + IDLE_POLL_MS;
			if (quiet >= IDLE_QUIET_TICKS) {
				disarm();
				start();
			}
		}, IDLE_POLL_MS);
		poll.unref();
	}

	function disarm(): void {
		if (poll) clearInterval(poll);
		poll = null;
	}

	const packPi = new Proxy(pi, {
		get(target, prop) {
			if (prop !== "on") {
				const value = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			}
			return (type: string, handler: PackHandler) => {
				const list = packHandlers.get(type) ?? [];
				list.push(handler);
				packHandlers.set(type, list);
				if (type === "before_agent_start" && awaiting) forwardOnResume = true;
				const unsubscribe = (target.on as unknown as (type: string, h: PackHandler) => () => void)(
					type,
					handler,
				);
				const seen = recorded.get(type);
				if (seen && REPLAYED.has(type)) void replay(handler, seen, type);
				return unsubscribe;
			};
		},
	});

	async function load(): Promise<void> {
		const jiti = createJiti(import.meta.url, {
			moduleCache: false,
			alias: engineJitiAliases(root),
		});
		for (const pack of packs) {
			try {
				const factory: unknown = await jiti.import(path.join(root, pack), { default: true });
				if (typeof factory !== "function") throw new Error("no factory export");
				await factory(packPi);
			} catch (error) {
				process.stderr.write(
					`[torus: deferred-packs] ${pack} failed to load: ${describe(error)}\n`,
				);
			}
		}
	}

	async function forward(event: BeforeAgentStartEvent, ctx: ExtensionContext) {
		let result: BeforeAgentStartEventResult | undefined;
		for (const handler of packHandlers.get("before_agent_start") ?? []) {
			const returned = (await handler(event as never, ctx)) as
				| BeforeAgentStartEventResult
				| undefined;
			if (!returned) continue;
			result ??= {};
			if (returned.message !== undefined) result.message ??= returned.message;
			if (returned.systemPrompt !== undefined) result.systemPrompt = returned.systemPrompt;
		}
		return result;
	}

	pi.on("session_start", (event: SessionStartEvent, ctx: ExtensionContext) => {
		recorded.set("session_start", { event, ctx });
		if (options.stdout?.isTTY) afterFirstFrame(options.stdout, start);
		else armIdleTrigger();
	});
	pi.on("before_agent_start", async (event, ctx) => {
		disarm();
		awaiting = true;
		try {
			start();
			await loading;
		} finally {
			awaiting = false;
		}
		if (!forwardOnResume) return;
		forwardOnResume = false;
		return forward(event, ctx);
	});
}

/** The slice of a Node write stream the frame trigger needs; process.stdout in a session. */
export interface FrameStream {
	isTTY?: boolean;
	write(chunk: string | Uint8Array, ...args: unknown[]): boolean;
}

/**
 * Call `done` once the first TUI frame has been written to `stream`. The
 * engine's startup writes terminal queries and mode switches; the first
 * write that positions the cursor by row and column or clears a line is a
 * frame, which means the screen is painted. The wrapper restores the
 * original write once it fires; a stream that is not a TTY never fires
 * (print and rpc sessions use the quiet-loop trigger).
 */
export function afterFirstFrame(stream: FrameStream, done: () => void): void {
	if (!stream.isTTY) return;
	const original = stream.write;
	let fired = false;
	const wrapper = (chunk: string | Uint8Array, ...args: unknown[]): boolean => {
		const result = original.call(stream, chunk, ...args);
		if (
			!fired &&
			FIRST_FRAME.test(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1"))
		) {
			fired = true;
			if (stream.write === wrapper) stream.write = original;
			setImmediate(done);
		}
		return result;
	};
	stream.write = wrapper;
}

async function replay(
	handler: PackHandler,
	seen: { event: unknown; ctx: ExtensionContext },
	type: string,
) {
	try {
		await handler(seen.event as never, seen.ctx);
	} catch (error) {
		process.stderr.write(
			`[torus: deferred-packs] replayed ${type} handler failed: ${describe(error)}\n`,
		);
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The launcher exports TORUS_ROOT; a source checkout resolves it from this file's location. */
function payloadRoot(): string {
	return (
		process.env["TORUS_ROOT"] ??
		path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
	);
}

export default function deferredPacksExtension(pi: ExtensionAPI): void {
	if (!gateExtension("deferred-packs", PLATFORM_SUPPORT)) return;
	deferPacks(pi, payloadRoot(), DEFERRED_PACKS, { stdout: process.stdout });
}
