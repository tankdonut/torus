/**
 * Mesh shared state: the machine-wide socket directory, the per-project peer
 * registry, idle-notify subscription sidecars, and the mesh auth secret.
 *
 * Sockets live under `<torusHome>/mesh/sockets` — never under the project
 * state dir: dashed state-dir keys routinely exceed the 108-char sun_path
 * limit, so a per-project socket path cannot be bound. The registry and
 * sidecars DO live per-project (`projectStateDir()/mesh`) because they
 * describe that project's sessions. Peer records carry `project`
 * (projectKeyFor of the peer's cwd) as data for a future machine-wide
 * upgrade; it is not a runtime control.
 */

import { chmodSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { projectStateDir, readJson, torusHome, writeJson } from "../fsutil.ts";
import { loadOrMintSecret as loadOrMintSecretFile } from "../secret.ts";

/** Linux sockaddr_un.sun_path array size; a longer socket path cannot be bound. */
const SUN_PATH_MAX = 108;

/** How a peer session joined the mesh. */
export type MeshPeerKind = "interactive" | "delegation" | "member" | "serve";

/** Who asked to be notified when a peer goes idle: peer id + its socket path. */
export interface MeshSubscriptionRequester {
	id: string;
	sock: string;
}

/** One idle-notify entry in a watched peer's sidecar file. */
export interface MeshIdleSubscription {
	requester: MeshSubscriptionRequester;
	/** Epoch ms when the requester asked (TTL-swept after SUBSCRIPTION_TTL_MS). */
	requestedAt: number;
}

export interface MeshPeerRecord {
	/** Session id (ctx.sessionManager.getSessionId() at the call site). */
	id: string;
	/** projectKeyFor(cwd) — carried as data for a future machine-wide upgrade. */
	project: string;
	/** The peer session's working directory. */
	cwd: string;
	/** OS pid — the registry's liveness key; sweep drops entries whose pid is dead. */
	pid: number;
	/** Session name (pi.getSessionName()). */
	title: string;
	kind: MeshPeerKind;
	/** Agent persona (TORUS_AGENT env at the call site). */
	agent: string;
	/** The peer session's current model. */
	model: string;
	/** Unix socket path the peer listens on. */
	sock: string;
	/** Epoch ms when the peer joined the mesh. */
	startedAt: number;
	/** Peer ids this peer watches for idle transitions (the reverse map lives in the sidecar files). */
	subscriptions: string[];
}

/**
 * The mesh socket directory, created owner-only on first use. Outside the
 * project state dir on purpose — see the module comment.
 */
export function meshSocketDir(): string {
	const dir = path.join(torusHome(), "mesh", "sockets");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	return dir;
}

/**
 * Socket path for peer `id`. Throws past SUN_PATH_MAX: an unbindable path
 * must fail loud at registration, not at listen time.
 */
export function meshSocketPath(id: string): string {
	const sock = path.join(meshSocketDir(), `${id}.sock`);
	if (sock.length > SUN_PATH_MAX) {
		throw new Error(
			`mesh socket path exceeds the ${SUN_PATH_MAX}-char sun_path limit (${sock.length} chars): ${sock}`,
		);
	}
	return sock;
}

/** Per-project mesh state root: `<projectStateDir>/mesh`. */
export function meshStateDir(): string {
	return path.join(projectStateDir(), "mesh");
}

function registryPath(): string {
	return path.join(meshStateDir(), "registry.json");
}

function readPeerList(): MeshPeerRecord[] {
	const parsed = readJson<{ peers?: MeshPeerRecord[] } | null>(registryPath(), null);
	return parsed && Array.isArray(parsed.peers) ? parsed.peers : [];
}

/** All registered peers, best-effort (missing or corrupt file → empty). */
export function readRegistry(): MeshPeerRecord[] {
	return readPeerList();
}

/**
 * Insert-or-replace `record` by id. The read-merge-write runs inside the
 * atomic write (fsutil writeJson's temp file + rename), mirroring the run
 * beacon technique: the freshly-read file — including any peer that
 * concurrently wrote its entry — is what this upsert merges into, so a
 * second peer's upsert never loses the first peer's entry.
 */
export function upsertPeer(record: MeshPeerRecord): void {
	const peers = readPeerList();
	const index = peers.findIndex((peer) => peer.id === record.id);
	if (index === -1) peers.push(record);
	else peers[index] = record;
	writeJson(registryPath(), { peers });
}

/** Drop peer `id` from the registry; unknown ids are a no-op. */
export function removePeer(id: string): void {
	const peers = readPeerList();
	if (!peers.some((peer) => peer.id === id)) return;
	writeJson(registryPath(), { peers: peers.filter((peer) => peer.id !== id) });
}

/**
 * True when `file` sits inside `dir`: a registry entry's sock is
 * self-reported, so sweep touches a recorded path only in-dir.
 */
function isInside(dir: string, file: string): boolean {
	const relative = path.relative(dir, file);
	return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Registry sweep with an injected liveness predicate (callers pass
 * registry.ts's pidAlive): dead-pid entries are dropped and their socket
 * files unlinked — only recorded sock paths inside this project's socket
 * dir, and the dir itself is never scanned. The socket dir is host-level
 * while the registry is per-project: an orphan sweep across it would let
 * any project's session_start prune other projects' live sockets.
 * Best-effort throughout.
 */
export function sweepRegistry(alive: (pid: number) => boolean): void {
	const peers = readPeerList();
	const kept = peers.filter((peer) => alive(peer.pid));
	const dir = meshSocketDir();
	for (const dead of peers) {
		if (alive(dead.pid)) continue;
		if (!isInside(dir, dead.sock)) continue;
		try {
			unlinkSync(dead.sock);
		} catch {}
	}
	if (kept.length !== peers.length) {
		writeJson(registryPath(), { peers: kept });
	}
}

/** Idle-notify subscriptions expire after 12h. */
export const SUBSCRIPTION_TTL_MS = 12 * 60 * 60 * 1000;

function subscriptionsPath(watchedId: string): string {
	return path.join(meshStateDir(), "subscriptions", `${watchedId}.json`);
}

/**
 * Who currently wants to be notified when peer `watchedId` goes idle.
 * Sidecar files keep subscription churn out of the shared registry — adding
 * or dropping a subscriber never rewrites registry.json.
 */
export function readSubscriptions(watchedId: string): MeshIdleSubscription[] {
	const parsed = readJson<MeshIdleSubscription[] | null>(subscriptionsPath(watchedId), null);
	return Array.isArray(parsed) ? parsed : [];
}

/** Register `requester` for `watchedId`'s idle transition; re-subscribing refreshes the timestamp. */
export function addSubscription(watchedId: string, requester: MeshSubscriptionRequester): void {
	const entries = readSubscriptions(watchedId);
	const entry: MeshIdleSubscription = { requester, requestedAt: Date.now() };
	const index = entries.findIndex((existing) => existing.requester.id === requester.id);
	if (index === -1) entries.push(entry);
	else entries[index] = entry;
	writeJson(subscriptionsPath(watchedId), entries);
}

/** Drop `requesterId` from `watchedId`'s sidecar; the emptied file is removed. */
export function removeSubscription(watchedId: string, requesterId: string): void {
	const entries = readSubscriptions(watchedId);
	const kept = entries.filter((entry) => entry.requester.id !== requesterId);
	if (kept.length === entries.length) return;
	if (kept.length === 0) {
		try {
			unlinkSync(subscriptionsPath(watchedId));
		} catch {}
		return;
	}
	writeJson(subscriptionsPath(watchedId), kept);
}

/**
 * TTL sweep across every sidecar file: entries older than
 * SUBSCRIPTION_TTL_MS are dropped (sidecars emptied this way are removed),
 * fully-fresh files are left untouched. Returns the number of expired
 * entries removed.
 */
export function sweepSubscriptions(now: number = Date.now()): number {
	const dir = path.join(meshStateDir(), "subscriptions");
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of files) {
		if (!name.endsWith(".json")) continue;
		const file = path.join(dir, name);
		const entries = readJson<MeshIdleSubscription[] | null>(file, null);
		if (!Array.isArray(entries)) continue;
		const kept = entries.filter(
			(entry) =>
				typeof entry.requestedAt === "number" && now - entry.requestedAt < SUBSCRIPTION_TTL_MS,
		);
		if (kept.length === entries.length) continue;
		removed += entries.length - kept.length;
		if (kept.length === 0) {
			try {
				unlinkSync(file);
			} catch {}
		} else {
			writeJson(file, kept);
		}
	}
	return removed;
}

/**
 * The mesh auth secret: mint-or-read the plain hex file at
 * `<projectStateDir>/mesh/secret` (0600) through the shared secret module —
 * the mint itself exists exactly once there.
 */
export function loadOrMintSecret(): { secret: string; created: boolean } {
	return loadOrMintSecretFile(path.join(meshStateDir(), "secret"));
}
