/**
 * torus — live monitor and bg-task state, promoted out of the monitor entry so
 * the handoff entry reports the live-task count without importing a manifest
 * entry.
 *
 * Both maps are globalThis-hosted (one per process, keyed by the
 * `Symbol.for` handles in shared-state.ts) and hold only live entries: bg
 * tasks self-remove on close, monitors on stop or fire. The monitor entry
 * imports this module back for its tools and chips.
 */

import type { ChildProcess } from "node:child_process";
import { BG_KEY, MONITORS_KEY } from "./shared-state.ts";

export interface MonitorEntry {
	name: string;
	command: string;
	intervalSec: number;
	stopOn: "change" | "fail";
	lastHash: string | null;
	checks: number;
	timer: ReturnType<typeof setInterval>;
	/** In-flight check promise: guards against overlapping ticks, and awaitable by tests. */
	checkPromise: Promise<void> | null;
}

export function monitors(): Map<string, MonitorEntry> {
	const existing = (globalThis as Record<symbol, unknown>)[MONITORS_KEY] as
		| Map<string, MonitorEntry>
		| undefined;
	if (existing) return existing;
	const created = new Map<string, MonitorEntry>();
	(globalThis as Record<symbol, unknown>)[MONITORS_KEY] = created;
	return created;
}

export interface BgEntry {
	name: string;
	command: string;
	child: ChildProcess;
	startedAt: number;
	logFile: string;
	/** Rolling in-memory tail; the log file keeps everything. */
	tail: string;
	stopped: boolean;
	timedOut: boolean;
	timeoutTimer: ReturnType<typeof setTimeout> | null;
	killTimer: ReturnType<typeof setTimeout> | null;
	closePromise: Promise<void>;
}

export function bgTasks(): Map<string, BgEntry> {
	const existing = (globalThis as Record<symbol, unknown>)[BG_KEY] as
		| Map<string, BgEntry>
		| undefined;
	if (existing) return existing;
	const created = new Map<string, BgEntry>();
	(globalThis as Record<symbol, unknown>)[BG_KEY] = created;
	return created;
}

/**
 * Live monitor + bg task count. Both maps hold only live entries: bg tasks
 * self-remove on close, monitors on stop or fire.
 */
export function liveTaskCount(): number {
	return monitors().size + bgTasks().size;
}
