import {
	AssistantMessageComponent,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	matchesKey,
	Text,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import {
	type DelegationRecord,
	externalRunAgeSeconds,
	FLEET_OPENER,
	listDelegations,
	listExternalRuns,
	type RunRecordView,
	steerDelegation,
	stopDelegation,
} from "../registry.ts";
import { sanitizeRender } from "../text.ts";
import {
	delegationIcon,
	entityColor,
	externalRunIcon,
	flattenPreview,
	fleetStats,
	rule,
	SPINNER,
	shortModel,
	type Theme,
	teamBadgeText,
} from "../theme-kit.ts";
import { liveTail, type TranscriptItem, transcriptItems } from "../transcript.ts";

export const PLATFORM_SUPPORT: PlatformSupport = {
	platforms: ["linux", "darwin", "win32"],
};

type ToolDefinitionLike = ConstructorParameters<typeof ToolExecutionComponent>[4];

const TOOL_DEFINITION_FACTORIES: Record<string, (cwd: string) => ToolDefinitionLike> = {
	bash: createBashToolDefinition,
	edit: createEditToolDefinition,
	find: createFindToolDefinition,
	grep: createGrepToolDefinition,
	ls: createLsToolDefinition,
	powershell: createPowerShellToolDefinition,
	read: createReadToolDefinition,
	write: createWriteToolDefinition,
};

const toolDefinitionCache = new Map<string, ToolDefinitionLike>();

function torusToolDefinition(
	name: string,
	title: (args: Record<string, unknown>) => string,
): ToolDefinitionLike {
	return defineTool({
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		renderCall(args) {
			return new Text(title(args as Record<string, unknown>), 0, 0);
		},
		async execute() {
			return { content: [{ type: "text", text: `${name} (replayed)` }], details: {} };
		},
	}) as unknown as ToolDefinitionLike;
}

const TORUS_TOOL_DEFINITIONS: Record<string, ToolDefinitionLike> = {
	torus_delegate: torusToolDefinition(
		"torus_delegate",
		(args) =>
			`delegate ${String(args["agent"] ?? "?")} · ${sanitizeRender(flattenPreview(args["task"], 60))}`,
	),
	torus_fanout: torusToolDefinition(
		"torus_fanout",
		(args) => `fan-out ${Array.isArray(args["runs"]) ? args["runs"].length : "?"} runs`,
	),
	torus_chain: torusToolDefinition(
		"torus_chain",
		(args) => `chain ${Array.isArray(args["steps"]) ? args["steps"].length : "?"} steps`,
	),
	torus_roster: torusToolDefinition("torus_roster", () => "roster"),
	torus_results: torusToolDefinition(
		"torus_results",
		(args) => `results ${String(args["id"] ?? args["status"] ?? "(list)")}`,
	),
	torus_steer: torusToolDefinition(
		"torus_steer",
		(args) =>
			`steer ${args["handle"] ? `@${String(args["handle"]).replace(/^@+/, "")}` : String(args["id"] ?? "?")} · ${sanitizeRender(flattenPreview(args["message"], 48))}`,
	),
	torus_stop: torusToolDefinition(
		"torus_stop",
		(args) =>
			`stop ${args["handle"] ? `@${String(args["handle"]).replace(/^@+/, "")}` : String(args["id"] ?? "?")}${args["reason"] ? ` · ${sanitizeRender(flattenPreview(args["reason"], 48))}` : ""}`,
	),
	hashline_edit: torusToolDefinition("hashline_edit", (args) => {
		const file =
			String(args["path"] ?? "?")
				.split("/")
				.pop() ?? "?";
		if (args["delete"] === true) return `hashline ${file} · delete`;
		const count = Array.isArray(args["edits"]) ? args["edits"].length : 0;
		return `hashline ${file} · ${count} op${count === 1 ? "" : "s"}`;
	}),
	interactive_bash: torusToolDefinition(
		"interactive_bash",
		(args) => `tty ${sanitizeRender(flattenPreview(args["command"], 48))}`,
	),
	team_create: torusToolDefinition(
		"team_create",
		(args) => `team create ${String(args["name"] ?? "?")}`,
	),
	team_status: torusToolDefinition("team_status", () => "team status"),
	team_msg: torusToolDefinition(
		"team_msg",
		(args) =>
			`team msg → ${String(args["to"] ?? "?")} · ${sanitizeRender(flattenPreview(args["text"], 50))}`,
	),
	team_delete: torusToolDefinition("team_delete", () => "team delete"),
	team_respawn: torusToolDefinition("team_respawn", () => "team respawn"),
	team_task_create: torusToolDefinition(
		"team_task_create",
		(args) => `task+ ${sanitizeRender(flattenPreview(args["subject"], 60))}`,
	),
	team_task_list: torusToolDefinition("team_task_list", () => "tasks"),
	team_task_update: torusToolDefinition(
		"team_task_update",
		(args) => `task ${String(args["task"] ?? "?")} → ${String(args["status"] ?? "?")}`,
	),
	codemode: torusToolDefinition("codemode", (args) => {
		const code = typeof args["code"] === "string" ? args["code"] : "";
		const first =
			code
				.split("\n")
				.map((line) => line.trim())
				.find((line) => line.length > 0 && !line.startsWith("//")) ?? "";
		return `codemode ${code.split("\n").length} lines · ${sanitizeRender(flattenPreview(first, 60))}`;
	}),
	web_search: torusToolDefinition("web_search", (args) => {
		const query = Array.isArray(args["queries"])
			? String((args["queries"] as unknown[])[0] ?? "")
			: String(args["query"] ?? "");
		return `search ${sanitizeRender(flattenPreview(query, 60)) || "?"}`;
	}),
	source_check: torusToolDefinition(
		"source_check",
		(args) => `source check · ${sanitizeRender(flattenPreview(args["claim"], 60))}`,
	),
	fetch_content: torusToolDefinition("fetch_content", (args) => {
		const urls = Array.isArray(args["urls"]) ? (args["urls"] as unknown[]).join(" ") : "";
		const url = String(args["url"] ?? urls);
		return `fetch ${sanitizeRender(flattenPreview(url, 60)) || "?"}`;
	}),
	get_search_content: torusToolDefinition(
		"get_search_content",
		(args) => `search content · ${String(args["responseId"] ?? "?")}`,
	),
	look_at: torusToolDefinition("look_at", (args) => {
		const paths = Array.isArray(args["paths"]) ? (args["paths"] as unknown[]).length : 0;
		return `look ${paths} file${paths === 1 ? "" : "s"}`;
	}),
	work_start: torusToolDefinition("work_start", (args) => {
		const target =
			String(args["session"] ?? args["spec"] ?? "") ||
			(args["issue"] !== undefined ? `issue #${String(args["issue"])}` : "");
		return `work start · ${sanitizeRender(flattenPreview(target, 40)) || "?"}`;
	}),
	work_note: torusToolDefinition(
		"work_note",
		(args) =>
			`work ${String(args["event"] ?? "?")} · ${sanitizeRender(flattenPreview(args["text"], 48))}`,
	),
	work_complete: torusToolDefinition("work_complete", () => "work complete"),
	goal_complete: torusToolDefinition("goal_complete", () => "goal complete"),
	handoff_session: torusToolDefinition(
		"handoff_session",
		(args) => `handoff · ${sanitizeRender(flattenPreview(args["brief"], 48))}`,
	),
	torus_todowrite: torusToolDefinition(
		"torus_todowrite",
		(args) => `todos ${Array.isArray(args["todos"]) ? args["todos"].length : "?"}`,
	),
	torus_sessions: torusToolDefinition(
		"torus_sessions",
		(args) => `sessions · ${sanitizeRender(flattenPreview(args["query"], 48)) || "?"}`,
	),
	torus_monitor: torusToolDefinition(
		"torus_monitor",
		(args) => `monitor ${String(args["name"] ?? "?")}`,
	),
	torus_monitor_stop: torusToolDefinition(
		"torus_monitor_stop",
		(args) => `monitor stop ${String(args["name"] ?? "?")}`,
	),
	torus_bg: torusToolDefinition(
		"torus_bg",
		(args) =>
			`bg ${String(args["name"] ?? "?")} · ${sanitizeRender(flattenPreview(args["command"], 48))}`,
	),
	torus_bg_stop: torusToolDefinition(
		"torus_bg_stop",
		(args) => `bg stop ${String(args["name"] ?? "?")}`,
	),
	torus_remember: torusToolDefinition(
		"torus_remember",
		(args) => `remember · ${sanitizeRender(flattenPreview(args["topic"], 48)) || "?"}`,
	),
	torus_recall: torusToolDefinition(
		"torus_recall",
		(args) => `recall · ${sanitizeRender(flattenPreview(args["query"], 48)) || "?"}`,
	),
	torus_memories: torusToolDefinition("torus_memories", () => "memories"),
	torus_forget: torusToolDefinition(
		"torus_forget",
		(args) => `forget ${String(args["file"] ?? "?")}`,
	),
	torus_astgrep: torusToolDefinition(
		"torus_astgrep",
		(args) => `astgrep · ${sanitizeRender(flattenPreview(args["pattern"], 48)) || "?"}`,
	),
	torus_ask: torusToolDefinition("torus_ask", (args) => {
		const question = Array.isArray(args["questions"])
			? (args["questions"] as Record<string, unknown>[])[0]
			: undefined;
		return `ask · ${sanitizeRender(flattenPreview(question?.["header"] ?? question?.["question"], 48)) || "?"}`;
	}),
	worktree_create: torusToolDefinition(
		"worktree_create",
		(args) => `worktree + ${String(args["branch"] ?? "?")}`,
	),
	worktree_merge: torusToolDefinition(
		"worktree_merge",
		(args) => `worktree merge ${String(args["branch"] ?? "?")}`,
	),
	worktree_remove: torusToolDefinition(
		"worktree_remove",
		(args) => `worktree - ${String(args["branch"] ?? "?")}`,
	),
};

/** Replay definition for tools with no dedicated entry (MCP, LSP, and any
 * future engine tool): one flattened preview of the largest string argument.
 * Without it the engine's no-definition path renders pretty-printed JSON — a
 * wall of `{"code": …}` for every call. */
function genericToolDefinition(name: string): ToolDefinitionLike {
	return torusToolDefinition(name, (args) => {
		const strings = Object.values(args)
			.filter((value): value is string => typeof value === "string")
			.sort((a, b) => b.length - a.length);
		const preview =
			strings.length > 0
				? flattenPreview(strings[0], 60)
				: flattenPreview(JSON.stringify(args) ?? "", 60);
		return preview.length > 0 ? `${name} · ${sanitizeRender(preview)}` : name;
	});
}

function builtinToolDefinition(name: string): ToolDefinitionLike {
	const torus = TORUS_TOOL_DEFINITIONS[name];
	if (torus) return torus;
	if (!(name in TOOL_DEFINITION_FACTORIES)) return genericToolDefinition(name);
	let definition = toolDefinitionCache.get(name);
	if (!definition) {
		const factory = TOOL_DEFINITION_FACTORIES[name];
		if (factory) definition = factory(process.cwd());
		if (definition) toolDefinitionCache.set(name, definition);
	}
	return definition;
}

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
/**
 * Escape and ctrl+c are matched by key, not by byte: the engine negotiates the
 * Kitty keyboard protocol at startup, so on terminals that implement it
 * (Ghostty, kitty, foot, WezTerm) Escape arrives as `CSI 27u` and ctrl+c as
 * `CSI 99;5u`, never as `0x1b` / `0x03`. Enter and the arrows keep their
 * legacy bytes under the protocol and stay plain compares.
 */
const isEscape = (data: string): boolean => matchesKey(data, "escape");
const isCtrlC = (data: string): boolean => matchesKey(data, "ctrl+c");

// Scoped mouse takeover: SGR wheel reporting on while the overlay owns the screen.
// Fullscreen never writes these: the host TUI owns the mouse mode set
// (1000/1002/1004/1006, plus 1003 outside multiplexers) and any write from
// here — enable or disable — can clobber it and kill host clicks until restart.
const ENABLE_WHEEL = "\x1b[?1000h\x1b[?1006h";
const DISABLE_WHEEL = "\x1b[?1006l\x1b[?1000l";
const SGR_MOUSE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

/** Detail-transcript guard, not a tail: real sessions sit far below this, so
 * scrolling reaches the first item (the task prompt); only a runaway
 * multi-thousand-item session renders bounded. */
const TRANSCRIPT_RENDER_ITEM_CAP = 5000;
/** Detail action-log lines to render: everything liveTail's byte window can
 * hold for any real log, so the log's beginning stays reachable. */
const ACTION_LOG_RENDER_LINES = 10000;
// Wheel sequences can arrive split across reads; hold a strict prefix until it completes.
const PARTIAL_SGR_MOUSE = /^\x1b\[<\d*(?:;\d*){0,2}$/;
const WHEEL_UP = 64;
const WHEEL_DOWN = 65;
const WHEEL_LINES = 3;

type FleetItem =
	{ kind: "delegation"; record: DelegationRecord } | { kind: "external"; run: RunRecordView };

function headerLine(
	record: DelegationRecord,
	theme: Theme,
	tick: number,
	width: number,
	run?: RunRecordView,
): string {
	const color = entityColor(record.handle ?? record.agent);
	const icon = delegationIcon(theme, record.status, run, tick);
	const who = record.handle
		? `@${sanitizeRender(record.handle)} (${sanitizeRender(record.agent)})`
		: sanitizeRender(record.agent);
	const name = theme.fg(color, theme.bold(who));
	const model = theme.fg("dim", sanitizeRender(shortModel(record.model)));
	const badgeText = run === undefined ? "" : teamBadgeText(run.source);
	const badge = badgeText === "" ? "" : ` ${theme.fg("dim", sanitizeRender(badgeText))}`;
	const running = record.status === "running";
	const stats = theme.fg(
		"dim",
		fleetStats({
			turns: record.turns,
			tokensIn: record.tokensIn,
			tokensOut: record.tokensOut,
			cost: record.cost,
			idle: running && run?.memberStatus === "idle",
			finished: !running,
			durationMs: running
				? Date.now() - record.startedAt
				: record.finishedAt !== undefined
					? record.finishedAt - record.startedAt
					: undefined,
		}),
	);
	return truncateToWidth(`${icon} ${name}${badge} ${model} ${stats}`, width);
}

export function splitMouseBuffer(
	combined: string,
	wheel: (delta: -1 | 1) => void,
	click?: (x: number, y: number) => void,
): { keys: string; held: string } {
	let rest = combined.replace(
		SGR_MOUSE,
		(_match, button: string, col: string, row: string, final: string) => {
			const code = Number(button);
			if (code === WHEEL_UP) wheel(-1);
			else if (code === WHEEL_DOWN) wheel(1);
			// 1000h reports press ('M') and release ('m'); only a plain left press
			// is a click — releases and modifier variants are dropped.
			else if (click !== undefined && final === "M" && code === 0) click(Number(col), Number(row));
			return "";
		},
	);
	// A mouse-shaped prefix followed by content that can neither finish a CSI
	// sequence (final byte 0x40–0x7e, e.g. the A/B of arrow keys) nor continue
	// its parameter run (0x30–0x3f) is a dead fragment — dropping it keeps a
	// split read from swallowing the next key, e.g. ESC after a split wheel event.
	rest = rest.replace(/\x1b\[(?:<)?[\d;]*(?=[^\x30-\x7e])/g, "");
	if (PARTIAL_SGR_MOUSE.test(rest)) return { keys: "", held: rest };
	return { keys: rest, held: "" };
}

function withinSpan(x: number, span: readonly [number, number] | undefined): boolean {
	return span !== undefined && x >= span[0] && x <= span[1];
}

/** The footer's back affordance: colored text, click-routed like the buttons. */
const BACK_LABEL = "[esc] back";
/** The list header's close chip — the mouse-only exit from the fleet view. */
const CLOSE_LABEL = "[esc] close";
const STEER_LABEL = "[s] steer";
const STOP_LABEL = "[x] stop";
const SEP = " · ";

class FleetBrowser implements Component {
	private tui: TUI;
	private theme: Theme;
	private done: (result: undefined) => void;
	private cursor = 0;
	private mode: "list" | "detail" = "list";
	private scroll = 0;
	/** Top row of the list window; follows the cursor so every item stays reachable. */
	private listScroll = 0;
	private follow = true;
	private detailMaxScroll = 0;
	private pendingMouse = "";
	private items: FleetItem[] = [];
	/** Overlay-local row y → items index, rebuilt by renderList for click-to-open. */
	private listRows = new Map<number, number>();
	private tick = 0;
	private steerMode = false;
	private steerText = "";
	/** One-key stop guard: y confirms stopDelegation, anything else cancels. */
	private stopConfirm = false;
	/** Hovered list row index / footer button for bold-on-hover; null = none. */
	private hoverRow: number | null = null;
	private hoverButton: "steer" | "stop" | "back" | "close" | null = null;
	/** Screen-space hit-boxes in the detail footer line: the [steer]/[stop]
	 * buttons and the colored back label, each present only when fully rendered. */
	private footerButtons: {
		y: number;
		steer?: [number, number];
		stop?: [number, number];
		back?: [number, number];
	} | null = null;
	/** Hit-box for the list header's pinned [esc] close chip (y is always 1). */
	private listButtons: { y: number; close: [number, number] } | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private readonly componentCache = new Map<
		string,
		{ item: TranscriptItem; component: Component; resultApplied?: boolean }
	>();
	/** True once the list view has actually been shown: esc from detail goes back
	 * to the list only when the user came through it, otherwise it closes. */
	private listSeen = false;
	/** External runs by id, rebuilt each render: delegation rows read team
	 * badge and memberStatus from them without a beacon scan per row. */
	private externalById = new Map<string, RunRecordView>();

	constructor(
		tui: TUI,
		theme: Theme,
		done: (result: undefined) => void,
		focusDelegationId: string | null = null,
	) {
		this.tui = tui;
		this.theme = theme;
		this.done = done;
		if (focusDelegationId) {
			const records = listDelegations();
			const index = records.findIndex((record) => record.id === focusDelegationId);
			if (index >= 0) {
				this.cursor = index;
				this.mode = "detail";
			} else {
				// External runs render after every delegation row, in the same order
				// render() builds the list: running externals, delegations excluded
				// by id. A stale member id falls back to the list view.
				const delegated = new Set(records.map((record) => record.id));
				const running = listExternalRuns().filter(
					(run) => run.status === "running" && !delegated.has(run.id),
				);
				const external = running.findIndex((run) => run.id === focusDelegationId);
				if (external >= 0) {
					this.cursor = records.length + external;
					this.mode = "detail";
				}
			}
		}
		// A detail opened straight from a strip click has no list behind it.
		this.listSeen = this.mode !== "detail";
		this.timer = setInterval(() => {
			this.tick += 1;
			this.tui.requestRender();
		}, 80);
		if (tui.mode !== "fullscreen") process.stdout.write(ENABLE_WHEEL);
	}

	dispose(): void {
		// Undo only what the constructor enabled. In fullscreen the host owns
		// the mouse modes and we enabled nothing — writing a disable here (the
		// old hostMouse heuristic misfired on pi 1.0.0's unset default) killed
		// host clicks on the main screen after the overlay closed.
		if (this.tui.mode !== "fullscreen") process.stdout.write(DISABLE_WHEEL);
		if (this.timer) clearInterval(this.timer);
	}

	invalidate(): void {}

	private close(): void {
		this.done(undefined);
	}

	handleInput(data: string): void {
		const remainder = this.consumeMouse(data);
		if (remainder.length === 0) {
			this.tui.requestRender();
			return;
		}
		data = remainder;
		const selected = this.items[this.cursor];
		if (this.stopConfirm) {
			if (data === "y" || data === "Y") {
				if (selected?.kind === "delegation" && selected.record.status === "running")
					stopDelegation(selected.record.id);
				this.stopConfirm = false;
			} else if (data === "n" || data === "N" || isEscape(data) || data === "q" || isCtrlC(data)) {
				this.stopConfirm = false;
			}
			this.tui.requestRender();
			return;
		}
		if (this.mode === "detail") {
			const record = selected?.kind === "delegation" ? selected.record : undefined;
			if (this.steerMode) {
				if (data === ENTER) {
					if (record && this.steerText.trim().length > 0) {
						steerDelegation(record.id, this.steerText.trim());
					}
					this.steerMode = false;
					this.steerText = "";
				} else if (isEscape(data)) {
					this.steerMode = false;
					this.steerText = "";
				} else if (data.startsWith("\x1b")) {
					// navigation/escape sequence (arrows etc.) — neither text nor exit
				} else if (data === "\x7f" || data === "\b") {
					this.steerText = this.steerText.slice(0, -1);
				} else {
					const printable = [...data].filter((ch) => {
						const code = ch.codePointAt(0) ?? 0;
						return code >= 32 && code !== 127;
					});
					this.steerText += printable.join("");
				}
				this.tui.requestRender();
				return;
			}
			if (isEscape(data) || data === "q" || isCtrlC(data) || data === ENTER) {
				// Back to the list only when the user came through it; a detail opened
				// directly from a strip click returns straight to the main TUI.
				if (this.listSeen) this.mode = "list";
				else this.close();
			} else if (data === "s") {
				if (record && record.status === "running") {
					this.steerMode = true;
					this.steerText = "";
				}
			} else if (data === "x") {
				if (record && record.status === "running") this.stopConfirm = true;
			} else if (data === UP || data === "k") {
				this.follow = false;
				this.scroll = Math.max(0, this.scroll - 1);
			} else if (data === DOWN || data === "j") {
				this.scroll += 1;
			} else if (data === "g") {
				this.follow = false;
				this.scroll = 0;
			} else if (data === "G") {
				this.follow = true;
			} else if (data === " ") {
				this.follow = false;
				this.scroll += 10;
			} else if (data === "b") {
				this.follow = false;
				this.scroll = Math.max(0, this.scroll - 10);
			}
			this.tui.requestRender();
			return;
		}

		if (isEscape(data) || data === "q" || isCtrlC(data)) {
			this.close();
		} else if (data === ENTER) {
			if (this.items.length > 0) {
				this.mode = "detail";
				this.follow = true;
				this.scroll = 0;
			}
		} else if (data === "x") {
			if (selected?.kind === "delegation" && selected.record.status === "running")
				this.stopConfirm = true;
		} else if (data === UP || data === "k") {
			this.cursor = Math.max(0, this.cursor - 1);
		} else if (data === DOWN || data === "j") {
			this.cursor = Math.min(Math.max(0, this.items.length - 1), this.cursor + 1);
		}
		this.tui.requestRender();
	}

	/** Host-dispatched mouse (fullscreen): wheel scrolls, clicks route through
	 * clickAt. Regular mode never calls this — its mouse arrives as raw SGR in
	 * handleInput and routes through the same clickAt. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			const lines = event.wheelDelta ?? 0;
			if (lines !== 0) this.applyWheel(lines);
			return { handled: true };
		}
		if (event.type === "move") {
			let changed = false;
			const row = this.mode === "list" ? (this.listRows.get(event.y) ?? null) : null;
			const button =
				this.footerButtons && this.mode === "detail" && event.y === this.footerButtons.y
					? withinSpan(event.x, this.footerButtons.steer)
						? "steer"
						: withinSpan(event.x, this.footerButtons.stop)
							? "stop"
							: withinSpan(event.x, this.footerButtons.back)
								? "back"
								: null
					: this.mode === "list" &&
							this.listButtons &&
							event.y === this.listButtons.y &&
							withinSpan(event.x, this.listButtons.close)
						? "close"
						: null;
			if (row !== this.hoverRow) {
				this.hoverRow = row;
				changed = true;
			}
			if (button !== this.hoverButton) {
				this.hoverButton = button;
				changed = true;
			}
			if (changed) this.tui.requestRender();
			return undefined;
		}
		if (event.type === "click" && event.button === "left") return this.clickAt(event.x, event.y);
		return undefined;
	}

	/** Shared click routing for host-dispatched and raw-SGR clicks; `x`/`y` are
	 * overlay-local (0-based). The list close chip goes first — it is the only
	 * mouse path back to the main window on terminals that swallow esc. */
	private clickAt(x: number, y: number): TuiMouseEventResult | undefined {
		if (this.mode === "list") {
			if (
				this.listButtons !== null &&
				y === this.listButtons.y &&
				withinSpan(x, this.listButtons.close)
			) {
				this.close();
				this.tui.requestRender();
				return { handled: true };
			}
			const index = this.listRows.get(y);
			if (index === undefined || index >= this.items.length) return undefined;
			this.cursor = index;
			this.mode = "detail";
			this.follow = true;
			this.scroll = 0;
			return { handled: true };
		}
		if (this.footerButtons !== null && y === this.footerButtons.y) {
			if (withinSpan(x, this.footerButtons.back)) {
				// Same as pressing esc: leave steer/stop states, or back out of detail.
				if (this.steerMode) {
					this.steerMode = false;
					this.steerText = "";
				} else if (this.stopConfirm) {
					this.stopConfirm = false;
				} else if (this.listSeen) {
					this.mode = "list";
				} else {
					this.close();
				}
				this.tui.requestRender();
				return { handled: true };
			}
			const selected = this.items[this.cursor];
			const running = selected?.kind === "delegation" && selected.record.status === "running";
			if (running && withinSpan(x, this.footerButtons.steer)) {
				this.steerMode = true;
				this.steerText = "";
				this.tui.requestRender();
				return { handled: true };
			}
			if (running && withinSpan(x, this.footerButtons.stop)) {
				this.stopConfirm = true;
				this.tui.requestRender();
				return { handled: true };
			}
		}
		return undefined;
	}

	private consumeMouse(chunk: string): string {
		const combined = this.pendingMouse + chunk;
		this.pendingMouse = "";
		const { keys, held } = splitMouseBuffer(
			combined,
			(delta) => this.wheel(delta),
			// SGR reports 1-based screen cells and the overlay anchors top-left at
			// full width, so screen position minus one is overlay-local.
			(col, row) => this.clickAt(col - 1, row - 1),
		);
		this.pendingMouse = held;
		return keys;
	}

	private wheel(delta: -1 | 1): void {
		this.applyWheel(delta * WHEEL_LINES);
	}

	/** Signed logical lines; negative scrolls toward the top. */
	private applyWheel(lines: number): void {
		if (this.mode === "detail") {
			if (lines < 0) this.follow = false;
			this.scroll = Math.max(0, this.scroll + lines);
			if (this.scroll >= this.detailMaxScroll) this.follow = true;
		} else {
			const step = lines < 0 ? -1 : 1;
			this.cursor = Math.min(Math.max(0, this.items.length - 1), Math.max(0, this.cursor + step));
		}
	}

	render(width: number): string[] {
		const theme = this.theme;
		const records = listDelegations();
		this.externalById = new Map(listExternalRuns().map((r) => [r.id, r] as const));
		// The registry cache is the freshest copy of every record; the external
		// section carries only runs the delegation rows above do not already show.
		const delegatedIds = new Set(records.map((record) => record.id));
		const runningExternals = listExternalRuns().filter(
			(r) => r.status === "running" && !delegatedIds.has(r.id),
		);
		this.items = [
			...records.map((record) => ({ kind: "delegation" as const, record })),
			...runningExternals.map((run) => ({ kind: "external" as const, run })),
		];
		if (this.items.length > 0) this.cursor = Math.min(this.cursor, this.items.length - 1);
		const detailItem = this.mode === "detail" ? this.items[this.cursor] : undefined;
		const frameColor = detailItem
			? entityColor(
					detailItem.kind === "delegation"
						? (detailItem.record.handle ?? detailItem.record.agent)
						: (detailItem.run.handle ?? detailItem.run.label),
				)
			: undefined;
		const frameRule = rule(theme, Math.max(0, width), frameColor ?? "dim");
		let body: string[];
		if (this.mode === "detail" && this.items.length > 0) {
			const item = this.items[this.cursor];
			this.listButtons = null;
			body = item
				? this.renderDetail(item, theme, width)
				: this.renderList(records, runningExternals, theme, width);
		} else {
			body = this.renderList(records, runningExternals, theme, width);
		}
		// The overlay covers only what it renders — pad to full terminal height or the editor stays visible underneath.
		const rows = process.stdout.rows ?? 40;
		const framed = [frameRule, ...body.slice(0, -1), frameRule, "", ""];
		while (framed.length < rows) framed.push("");
		return framed.slice(0, Math.max(1, rows));
	}

	private renderList(
		records: DelegationRecord[],
		externals: RunRecordView[],
		theme: Theme,
		width: number,
	): string[] {
		this.listRows.clear();
		this.footerButtons = null;
		const bar = rule(theme, Math.max(0, width), "dim");
		const header = this.listHeader(theme, width);
		const lines: string[] = [];
		/** items index → row in `lines`, for click routing and cursor windowing. */
		const itemRow = new Map<number, number>();

		if (records.length === 0) {
			lines.push(theme.fg("dim", "no delegations yet · try /explorer <task>"));
		}
		for (const [index, record] of records.entries()) {
			const pointer = index === this.cursor ? theme.fg("accent", "❯ ") : "  ";
			itemRow.set(index, lines.length);
			const row = `${pointer}${headerLine(record, theme, this.tick, width, this.externalById.get(record.id))}`;
			lines.push(index === this.hoverRow ? theme.bold(row) : row);
		}

		if (externals.length > 0) {
			lines.push(bar, theme.fg("dim", `team members / external runs (${externals.length}):`));
			for (const [index, run] of externals.entries()) {
				const pointer = this.cursor === records.length + index ? theme.fg("accent", "❯ ") : "  ";
				const icon = externalRunIcon(theme, run, this.tick);
				const who = theme.fg(
					entityColor(run.handle ?? run.label),
					`@${sanitizeRender(run.handle ?? run.label)}`,
				);
				const model = theme.fg("dim", run.model ? sanitizeRender(shortModel(run.model)) : "");
				const badgeText = teamBadgeText(run.source);
				const badge = badgeText === "" ? "" : ` ${theme.fg("dim", sanitizeRender(badgeText))}`;
				const stats = theme.fg(
					"dim",
					fleetStats({
						turns: run.turns ?? 0,
						tokensIn: run.tokensIn ?? 0,
						tokensOut: run.tokensOut ?? 0,
						cost: run.cost,
						durationMs: externalRunAgeSeconds(run) * 1000,
					}),
				);
				itemRow.set(records.length + index, lines.length);
				const row = `  ${pointer}${truncateToWidth(`${icon} ${who}${badge} ${model} ${stats}`, width - 4)}`;
				lines.push(this.hoverRow === records.length + index ? theme.bold(row) : row);
			}
		}

		// The list shows the whole fleet: window the rows around the cursor so
		// every item stays reachable by key, wheel, and click no matter how many
		// runs exist. The pinned header (with its [esc] close chip), the frame
		// rules, the scroll hint, the stop prompt, and the trailing blank live
		// outside the window — header and bar claim two of its rows.
		const available = Math.max(3, (process.stdout.rows ?? 40) - 7 - (this.stopConfirm ? 1 : 0));
		this.listScroll = Math.max(0, Math.min(this.listScroll, lines.length - available));
		const cursorRow = itemRow.get(this.cursor) ?? 0;
		if (cursorRow < this.listScroll) this.listScroll = cursorRow;
		else if (cursorRow >= this.listScroll + available) this.listScroll = cursorRow - available + 1;
		const above = this.listScroll;
		const below = lines.length - Math.min(lines.length, this.listScroll + available);
		for (const [item, row] of itemRow) {
			if (row >= this.listScroll && row < this.listScroll + available) {
				this.listRows.set(row - this.listScroll + 3, item); // +3: rule, header, bar
			}
		}
		const out = [header, bar, ...lines.slice(this.listScroll, this.listScroll + available)];
		if (above > 0 || below > 0) {
			const parts = [`↑↓/j/k ${this.cursor + 1}/${this.items.length}`];
			if (above > 0) parts.push(`↑${above} above`);
			if (below > 0) parts.push(`+${below} more`);
			out.push(theme.fg("dim", parts.join(" · ")));
		}
		if (this.stopConfirm) {
			const selected = this.items[this.cursor];
			const who =
				selected?.kind === "delegation"
					? selected.record.handle
						? `@${sanitizeRender(selected.record.handle)}`
						: sanitizeRender(selected.record.agent)
					: "?";
			out.push(` ${theme.fg("error", theme.bold(`stop ${who}? y/n`))}`);
		}
		out.push("");
		return out;
	}

	/** List header line. The [esc] close chip is pinned (the header never
	 * scrolls) and click-routed — the mouse-only way back to the main window on
	 * terminals (e.g. VSCode's) where esc never reaches the overlay. The key
	 * hints truncate before the chip does. */
	private listHeader(theme: Theme, width: number): string {
		const chip = `${theme.fg("dim", SEP)}${theme.fg(
			"accent",
			this.hoverButton === "close" ? theme.bold(CLOSE_LABEL) : CLOSE_LABEL,
		)}`;
		const chipW = SEP.length + CLOSE_LABEL.length;
		const lead = `${theme.bold("torus fleet")} ${theme.fg(
			"dim",
			"· ↑↓ move · enter/click open · x stop (y/n)",
		)}`;
		const leadSeg =
			visibleWidth(lead) + chipW <= width
				? lead
				: truncateToWidth(lead, Math.max(0, width - chipW), "…");
		const start = visibleWidth(leadSeg) + SEP.length;
		this.listButtons =
			start + CLOSE_LABEL.length <= width
				? { y: 1, close: [start, start + CLOSE_LABEL.length - 1] }
				: null;
		return truncateToWidth(leadSeg + chip, width);
	}

	private componentForItem(sessionId: string, item: TranscriptItem): Component | null {
		const cacheKey = `${sessionId}:${item.kind}:${item.id}`;
		// transcriptItems reuses item objects for unchanged lines and mints fresh
		// ones on a full reparse; an entry built against a different item instance
		// must be dropped, or the first snapshot renders forever.
		let cached = this.componentCache.get(cacheKey);
		if (cached && cached.item !== item) {
			this.componentCache.delete(cacheKey);
			cached = undefined;
		}
		if (item.kind === "user") {
			if (!cached || !(cached.component instanceof UserMessageComponent)) {
				cached = { item, component: new UserMessageComponent(item.text) };
				this.componentCache.set(cacheKey, cached);
			}
			return cached.component;
		}
		if (item.kind === "assistant") {
			if (!cached || !(cached.component instanceof AssistantMessageComponent)) {
				cached = { item, component: new AssistantMessageComponent(item.message) };
				this.componentCache.set(cacheKey, cached);
			}
			return cached.component;
		}
		if (!cached || !(cached.component instanceof ToolExecutionComponent)) {
			const component = new ToolExecutionComponent(
				item.name,
				item.toolCallId,
				item.args,
				{},
				builtinToolDefinition(item.name),
				this.tui,
				process.cwd(),
			);
			cached = { item, component };
			this.componentCache.set(cacheKey, cached);
		}
		const component = cached.component as ToolExecutionComponent;
		if (item.output !== undefined && !cached.resultApplied) {
			component.updateResult({
				content: [{ type: "text", text: item.output }],
				details: item.details,
				isError: item.isError === true,
			});
			cached.resultApplied = true;
		}
		return component;
	}

	private renderDetail(item: FleetItem, theme: Theme, width: number): string[] {
		const rows = process.stdout.rows ?? 40;
		const canSteer = item.kind === "delegation" && item.record.status === "running";
		const stopPrompt = this.stopConfirm && canSteer;
		// The status header builds first: on narrow terminals it wraps its chip
		// row onto an extra line, and the steer box / stop prompt claim their own
		// footer rows. The transcript window shrinks by that footer height so the
		// footer — with its [esc] back chip, the only mouse exit while steer input
		// owns the keyboard — stays on screen even when the transcript fills it.
		const header =
			item.kind === "delegation"
				? this.delegationHeader(
						item.record,
						theme,
						width,
						canSteer && !this.steerMode && !stopPrompt,
					)
				: this.externalHeader(item.run, theme, width);
		const footerLines = (this.steerMode && canSteer ? 3 : stopPrompt ? 2 : 1) + header.length;
		// rows - 3: top rule, bottom rule, and the blank that keeps the transcript
		// clear of the footer rule — the same breathing room the main session
		// window keeps above the editor border.
		const visible = Math.max(1, rows - 3 - footerLines);
		const body =
			item.kind === "delegation"
				? this.delegationDetailBody(item.record, theme, width)
				: this.externalDetailBody(item.run, theme, width);
		if (this.follow) this.scroll = Math.max(0, body.length - visible);
		this.scroll = Math.min(this.scroll, Math.max(0, body.length - visible));
		this.detailMaxScroll = Math.max(0, body.length - visible);
		const page = body.slice(this.scroll, this.scroll + visible);
		const filler = Math.max(0, visible - page.length);
		const steerColor = entityColor(
			item.kind === "delegation"
				? (item.record.handle ?? item.record.agent)
				: (item.run.handle ?? item.run.label),
		);
		const frameRule = rule(theme, Math.max(0, width), steerColor);
		let footer: string[];
		// The header call above already left footerButtons holding exactly the
		// zones it rendered — back-only in steer/stop states, back+buttons otherwise.
		if (this.steerMode && canSteer) {
			const input = ` ${theme.fg(steerColor, `steer> ${this.steerText}█`)}`;
			footer = [frameRule, input, frameRule, ...header];
		} else if (stopPrompt && item.kind === "delegation") {
			const who = item.record.handle
				? `@${sanitizeRender(item.record.handle)}`
				: sanitizeRender(item.record.agent);
			footer = [` ${theme.fg("error", theme.bold(`stop ${who}? y/n`))}`, frameRule, ...header];
		} else {
			footer = [frameRule, ...header];
		}
		// One blank row keeps the transcript clear of the footer rule.
		const gap = [""];
		const result = [...page, ...new Array<string>(filler).fill(""), ...gap, ...footer, ""];
		// Status line is the last footer row; the outer render() adds one rule above it.
		if (this.footerButtons)
			this.footerButtons.y = 1 + page.length + filler + gap.length + footer.length - 1;
		return result;
	}

	/** Detail footer status header: the informational head plus the colored,
	 * click-routed control chips. Everything rides one line while it fits; when
	 * it cannot, the chips wrap onto their own row so nothing is clipped — the
	 * back chip is the only guaranteed mouse exit, so it never drops (steer/stop
	 * go first, the dim session id truncates last). Chips sit on the last line;
	 * renderDetail finalizes footerButtons.y from the footer block length. */
	private statusHeader(
		head: string,
		theme: Theme,
		width: number,
		chips: boolean,
		id: string,
	): string[] {
		const dim = (text: string) => theme.fg("dim", text);
		const back = theme.fg(
			"accent",
			this.hoverButton === "back" ? theme.bold(BACK_LABEL) : BACK_LABEL,
		);
		const steer = theme.fg(
			"accent",
			this.hoverButton === "steer" ? theme.bold(STEER_LABEL) : STEER_LABEL,
		);
		const stop = theme.fg(
			"error",
			this.hoverButton === "stop" ? theme.bold(STOP_LABEL) : STOP_LABEL,
		);
		const backSeg = `${dim(SEP)}${back}`;
		const chipsSeg = `${dim(SEP)}${steer}${dim(SEP)}${stop}`;
		const backW = SEP.length + BACK_LABEL.length;
		const chipsW = SEP.length + STEER_LABEL.length + SEP.length + STOP_LABEL.length;
		const idSeg = dim(`${SEP}${id}`);
		const spans: {
			steer?: [number, number];
			stop?: [number, number];
			back?: [number, number];
		} = {};
		let lines: string[];
		if (visibleWidth(head) + (chips ? chipsW : 0) + backW <= width) {
			let col = visibleWidth(head);
			if (chips) {
				spans.steer = [col + SEP.length, col + SEP.length + STEER_LABEL.length - 1];
				col += SEP.length + STEER_LABEL.length;
				spans.stop = [col + SEP.length, col + SEP.length + STOP_LABEL.length - 1];
				col += SEP.length + STOP_LABEL.length;
			}
			spans.back = [col + SEP.length, col + SEP.length + BACK_LABEL.length - 1];
			col += backW;
			const line = head + (chips ? chipsSeg : "") + backSeg;
			const room = width - col;
			lines = [room >= SEP.length + 1 ? line + truncateToWidth(idSeg, room, "…") : line];
		} else {
			// Wrapped: the head keeps the full width, the chips get their own row.
			lines = [truncateToWidth(head, width, "…")];
			let row = "";
			let col = 0;
			if (chips && width >= STEER_LABEL.length + SEP.length + STOP_LABEL.length + backW) {
				spans.steer = [0, STEER_LABEL.length - 1];
				spans.stop = [
					STEER_LABEL.length + SEP.length,
					STEER_LABEL.length + SEP.length + STOP_LABEL.length - 1,
				];
				col = STEER_LABEL.length + SEP.length + STOP_LABEL.length;
				row = `${steer}${dim(SEP)}${stop}`;
			}
			const room = width - col;
			if (room >= backW) {
				spans.back = [col + SEP.length, col + SEP.length + BACK_LABEL.length - 1];
				row += backSeg;
				const left = room - backW;
				if (left >= SEP.length + 1) row += truncateToWidth(idSeg, left, "…");
			} else {
				row = truncateToWidth(row + backSeg, width, "…");
			}
			lines.push(row);
		}
		this.footerButtons =
			spans.back !== undefined || spans.steer !== undefined ? { y: 0, ...spans } : null;
		return lines;
	}

	private delegationHeader(
		record: DelegationRecord,
		theme: Theme,
		width: number,
		buttons: boolean,
	): string[] {
		const run = this.externalById.get(record.id);
		const idle = record.status === "running" && run?.memberStatus === "idle";
		const statusIcon = idle
			? theme.fg("dim", "· idle")
			: record.status === "running"
				? theme.fg("warning", `${SPINNER[this.tick % SPINNER.length] ?? "•"} live`)
				: record.status === "done"
					? theme.fg("success", "✓ done")
					: theme.fg("error", "✗ failed");
		const badgeText = run === undefined ? "" : teamBadgeText(run.source);
		const badge = badgeText === "" ? "" : ` ${theme.fg("dim", sanitizeRender(badgeText))}`;
		const stats = theme.fg(
			"dim",
			fleetStats({
				turns: record.turns,
				tokensIn: record.tokensIn,
				tokensOut: record.tokensOut,
				cost: record.cost,
				finished: record.status !== "running",
				durationMs:
					record.status === "running"
						? run !== undefined
							? externalRunAgeSeconds(run) * 1000
							: Date.now() - record.startedAt
						: record.finishedAt !== undefined
							? record.finishedAt - record.startedAt
							: undefined,
			}),
		);
		const who = record.handle
			? `@${sanitizeRender(record.handle)} (${sanitizeRender(record.agent)})`
			: sanitizeRender(record.agent);
		const head = `${theme.bold("torus fleet")} ${theme.fg("dim", "·")} ${theme.fg(entityColor(record.handle ?? record.agent), who)}${badge} ${theme.fg("dim", sanitizeRender(record.model))} ${statusIcon} ${stats}${theme.fg("dim", " · j/k scroll · g/G ends")}`;
		return this.statusHeader(head, theme, width, buttons, record.sessionId ?? "no session");
	}

	private externalHeader(run: RunRecordView, theme: Theme, width: number): string[] {
		// External runs have no steer/stop controls, but the back chip below
		// still gets its colored render and click zone.
		const statusIcon =
			run.memberStatus === "idle" && run.status === "running"
				? theme.fg("dim", "· idle")
				: run.status === "running"
					? theme.fg("warning", `${SPINNER[this.tick % SPINNER.length] ?? "•"} live`)
					: run.status === "done"
						? theme.fg("success", "✓ done")
						: theme.fg("error", "✗ failed");
		const badgeText = teamBadgeText(run.source);
		const badge = badgeText === "" ? "" : ` ${theme.fg("dim", sanitizeRender(badgeText))}`;
		const stats = theme.fg(
			"dim",
			fleetStats({
				turns: run.turns ?? 0,
				tokensIn: run.tokensIn ?? 0,
				tokensOut: run.tokensOut ?? 0,
				cost: run.cost,
				durationMs: externalRunAgeSeconds(run) * 1000,
			}),
		);
		const head = `${theme.bold("torus fleet")} ${theme.fg("dim", "·")} ${theme.fg(entityColor(run.handle ?? run.label), `@${sanitizeRender(run.handle ?? run.label)}`)}${badge} ${run.model ? theme.fg("dim", sanitizeRender(run.model)) : ""} ${statusIcon} ${stats}${theme.fg("dim", " · j/k scroll · g/G ends")}`;
		return this.statusHeader(
			head,
			theme,
			width,
			false,
			sanitizeRender(run.sessionId ?? "no session"),
		);
	}

	private actionLogLines(logFile: string, theme: Theme, width: number): string[] {
		const body: string[] = [];
		for (const line of liveTail(logFile, ACTION_LOG_RENDER_LINES)) {
			if (line.startsWith("→ ")) {
				body.push(
					`  ${theme.fg("toolTitle", line.slice(0, 2))}${theme.fg("accent", line.slice(2))}`,
				);
			} else if (line.startsWith("← ")) {
				body.push(`  ${theme.fg("dim", line)}`);
			} else if (line.startsWith("~ steer")) {
				body.push(theme.fg("warning", line));
			} else if (
				line.startsWith("--- turn") ||
				line.startsWith("[") ||
				line.startsWith("<torus:")
			) {
				body.push(theme.fg("dim", line));
			} else {
				body.push(truncateToWidth(line, width - 2));
			}
		}
		return body;
	}

	private sessionTranscriptLines(sessionId: string, _theme: Theme, width: number): string[] {
		const body: string[] = [];
		for (const item of transcriptItems(sessionId, TRANSCRIPT_RENDER_ITEM_CAP)) {
			const component = this.componentForItem(sessionId, item);
			if (!component) continue;
			const lines = component.render(width);
			if (lines.length === 0) continue;
			// Spacing contract, mirroring the engine's chat container: assistant
			// components carry their own leading spacer, user components rely on the
			// container for one (added above every user message but the first entry),
			// and zero-line tool-only assistant items earn no blank at all.
			if (item.kind === "user" && body.length > 0) body.push("");
			body.push(...lines);
		}
		return body;
	}

	private delegationDetailBody(record: DelegationRecord, theme: Theme, width: number): string[] {
		if (record.status === "running" && record.sessionId) {
			const lines = this.sessionTranscriptLines(record.sessionId, theme, width);
			if (lines.length > 0) return lines;
		}
		if (record.status !== "running") {
			if (record.sessionId) {
				const lines = this.sessionTranscriptLines(record.sessionId, theme, width);
				if (lines.length > 0) return lines;
			}
		}
		return this.actionLogLines(record.logFile, theme, width);
	}

	private externalDetailBody(run: RunRecordView, theme: Theme, width: number): string[] {
		if (run.sessionId) {
			const lines = this.sessionTranscriptLines(run.sessionId, theme, width);
			if (lines.length > 0) return lines;
		}
		if (run.logFile) return this.actionLogLines(run.logFile, theme, width);
		return [theme.fg("dim", "(no output yet)")];
	}
}

export function registerBrowser(pi: ExtensionAPI): void {
	const openFleet = (ctx: ExtensionContext, focusDelegationId?: string) => {
		// Host as a full-viewport overlay rather than an editor replacement.
		// A rows-tall component in the main content flow pushes its own animated
		// header (and the fleet strip above it) out of the viewport; any change
		// there makes TuiMainScreen clear screen + scrollback and reprint
		// everything (fullRender), which reads as the transcript flickering
		// once per second while a delegation runs. Overlay lines composite into
		// the viewport, so animations stay differential updates.
		ctx.ui.custom<undefined>(
			(tui, theme, _keybindings, done) =>
				new FleetBrowser(tui, theme, done, focusDelegationId ?? null),
			{
				overlay: true,
				overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" },
			},
		);
	};

	(globalThis as Record<symbol, unknown>)[FLEET_OPENER] = (delegationId?: string) => {
		const hasContent =
			listDelegations().length > 0 || listExternalRuns().some((run) => run.status === "running");
		if (!hasContent) return;
		if (!latestCtx) return;
		openFleet(latestCtx, delegationId);
	};

	let latestCtx: ExtensionContext | null = null;
	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
	});

	pi.registerCommand("torus", {
		description: "Browse torus delegations (fleet view: status, outputs, logs)",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify(
					listDelegations()
						.map((r) => `${r.status} ${r.agent} t${r.turns}`)
						.join("\n") || "no delegations yet",
					"info",
				);
				return;
			}
			openFleet(ctx);
		},
	});

	pi.registerShortcut("alt+t", {
		description: "Open torus fleet view",
		handler: async (ctx) => {
			const hasContent =
				listDelegations().length > 0 || listExternalRuns().some((run) => run.status === "running");
			if (!ctx.hasUI || !hasContent) return;
			openFleet(ctx);
		},
	});
}

export default function browserExtension(pi: ExtensionAPI): void {
	if (!gateExtension("browser", PLATFORM_SUPPORT)) return;
	registerBrowser(pi);
}
