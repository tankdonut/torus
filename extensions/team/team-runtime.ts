import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import {
	childExtensionArgs,
	type EngineTally,
	reduceEngineEvent,
	resolveEngineBin,
	sessionIdFromState,
	tallyHasDeadTail,
} from "../engine-child.ts";
import { stripFrontmatter } from "../frontmatter.ts";
import {
	projectKey,
	projectStateDir,
	readJson,
	sleep,
	torusHome,
	writeFileIfAbsent,
	writeJson,
} from "../fsutil.ts";
import {
	type CredentialSourceOpts,
	DEFAULT_MEMBER_MODEL,
	fallbackReason,
	invalidModelMessage,
	markModelFailed,
	resolveModels,
	resolveRequestedModel,
} from "../models/index.ts";
import { AGENTS, ENV_CONVENTION, INFO_HYGIENE } from "../personas.ts";
import { AGENT_NAME_RE, repoRoot } from "../registry.ts";
import { RpcChild } from "../rpc.ts";

/**
 * Global team index ($TORUS_HOME/teams.json): team id → project key. Member children
 * resolve their team from foreign cwds (worktrees, other projects), so teamDir(id)
 * needs a cwd-independent resolver — the index is it.
 */
const TEAMS_INDEX = path.join(torusHome(), "teams.json");
const POLL_MS = 2_000;

export interface MemberSpec {
	name: string;
	agent: string;
	model?: string;
	cwd?: string;
}

export interface MemberHandle {
	stop: () => void;
	forceKill: () => void;
	mailboxDir: string;
	readonly exited: Promise<number>;
}

/** Canonical team location: ${TORUS_HOME}/state/--<project>--/teams/<id>/. */
function canonicalTeamDir(key: string, teamId: string): string {
	return path.join(torusHome(), "state", key, "teams", teamId);
}

type TeamsIndex = Record<string, string>;

function readTeamsIndex(): TeamsIndex {
	return readJson<TeamsIndex>(TEAMS_INDEX, {});
}

function writeTeamsIndex(index: TeamsIndex): void {
	writeJson(TEAMS_INDEX, index);
}

/** Visit (projectKey, teamId) for every team dir under any project's state store. */
function scanStateTeams(visit: (key: string, teamId: string) => void): void {
	const stateRoot = path.join(torusHome(), "state");
	let keys: string[] = [];
	try {
		keys = readdirSync(stateRoot, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch {
		return;
	}
	for (const key of keys) {
		const dir = path.join(stateRoot, key, "teams");
		let ids: string[] = [];
		try {
			ids = readdirSync(dir, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name);
		} catch {
			continue;
		}
		for (const id of ids) {
			if (existsSync(path.join(dir, id, "team.json"))) visit(key, id);
		}
	}
}

export function teamDir(teamId: string): string {
	const key = readTeamsIndex()[teamId];
	if (key) return canonicalTeamDir(key, teamId);
	return path.join(projectStateDir(), "teams", teamId);
}

export interface TeamSpec {
	name: string;
	objective: string;
	members: Array<{ name: string; agent: string; model?: string }>;
	status?: "active" | "shutdown";
	/** Session that created the team — member delegation records re-parent to it on respawn. */
	parentSession?: string | null;
	/** Opt-in: members are taught the atomic self-claim CLI protocol in their objective. Default off — absent behaves as false. */
	selfClaim?: boolean;
	/** Opt-in: members get the mail CLI sentence in their objective. Default off — absent behaves as false. */
	memberMail?: boolean;
	/** Project key that pins the team's state dir (state/--<key>--/teams/<id>/); writeTeamSpec stamps it on every write. */
	project?: string;
}

export function writeTeamSpec(teamId: string, spec: TeamSpec): void {
	const key = spec.project ?? projectKey(process.cwd());
	const canonical = canonicalTeamDir(key, teamId);
	writeJson(path.join(canonical, "team.json"), { id: teamId, ...spec, project: key });
	const index = readTeamsIndex();
	if (index[teamId] !== key) writeTeamsIndex({ ...index, [teamId]: key });
}

export function readTeamSpec(teamId: string): (TeamSpec & { id: string }) | null {
	let file = path.join(teamDir(teamId), "team.json");
	if (!existsSync(file)) {
		// Index lost the entry (crash between rename and index write) or another
		// project planted the team: sweep the state stores and self-heal the index.
		let found: string | null = null;
		scanStateTeams((key, id) => {
			if (id === teamId && found === null) found = key;
		});
		const healed = found;
		if (healed !== null) {
			const index = readTeamsIndex();
			if (index[teamId] !== healed) writeTeamsIndex({ ...index, [teamId]: healed });
			file = path.join(canonicalTeamDir(healed, teamId), "team.json");
		}
	}
	const parsed = readJson<Partial<TeamSpec> | null>(file, null);
	if (typeof parsed !== "object" || parsed === null) return null;
	if (
		typeof parsed.name !== "string" ||
		typeof parsed.objective !== "string" ||
		!Array.isArray(parsed.members)
	)
		return null;
	return parsed as TeamSpec & { id: string };
}

/**
 * Whether a team belongs to the given project key: a spec matches only the
 * key it records. Explicit team ids are never checked against this — only
 * default resolution filters by it.
 */
export function teamMatchesProject(teamId: string, key: string): boolean {
	return readTeamSpec(teamId)?.project === key;
}

export function markTeamStatus(teamId: string, status: "active" | "shutdown"): void {
	const spec = readTeamSpec(teamId);
	if (!spec) return;
	writeTeamSpec(teamId, { ...spec, status });
}

export function listTeamIds(): string[] {
	// Every project's state store (explicit team ids are cross-project; default
	// resolution filters by spec project afterwards).
	const ids = new Set<string>();
	scanStateTeams((_key, id) => ids.add(id));
	return [...ids];
}

export function memberMailbox(teamId: string, member: string): string {
	const dir = path.join(teamDir(teamId), "mailboxes", member);
	mkdirSync(dir, { recursive: true });
	for (const file of ["inbox.md", "outbox.md"]) {
		writeFileIfAbsent(path.join(dir, file), "", "utf8");
	}
	return dir;
}

export function deliverMail(teamId: string, member: string, from: string, text: string): string {
	const dir = memberMailbox(teamId, member);
	appendFileSync(
		path.join(dir, "inbox.md"),
		`\n[${new Date().toISOString()}] FROM ${from}:\n${text}\n`,
		"utf8",
	);
	return path.join(dir, "inbox.md");
}

/** Sender names reserved for torus itself: member mail must never arrive as them. */
const RESERVED_SENDERS = new Set(["lead", "tasklist"]);

/**
 * Validated member-to-member mail: every refusal is checked here so the
 * member CLI can never forge the reserved senders or write into a team it
 * does not belong to. Success delegates to deliverMail, which owns the
 * mailbox format and stamps the FROM header.
 */
export function deliverMemberMail(
	teamId: string,
	from: string,
	to: string,
	text: string,
): { ok: true } | { ok: false; reason: string } {
	const spec = readTeamSpec(teamId);
	if (!spec) return { ok: false, reason: `team "${teamId}" not found` };
	if (RESERVED_SENDERS.has(from))
		return { ok: false, reason: `sender "${from}" is reserved — member mail cannot arrive as it` };
	if (!spec.members.some((m) => m.name === from))
		return { ok: false, reason: `sender "${from}" is not a member of team "${teamId}"` };
	if (!spec.members.some((m) => m.name === to))
		return { ok: false, reason: `recipient "${to}" is not a member of team "${teamId}"` };
	if (from === to) return { ok: false, reason: "cannot send mail to yourself" };
	if (text.trim().length === 0) return { ok: false, reason: "mail text is empty" };
	deliverMail(teamId, to, from, text);
	return { ok: true };
}

/** Test-only counter: bytes readDelta has actually read — poll deltas only. */
let deltaBytesRead = 0;

export function _deltaBytesReadForTesting(): number {
	return deltaBytesRead;
}

export function _resetDeltaBytesReadForTesting(): void {
	deltaBytesRead = 0;
}

/**
 * Read only what a mailbox poll needs: stat first, so an unchanged size costs
 * no read at all. A grown file is read exactly over [cursor, size) — mailboxes
 * are append-only, so the delta is the whole read cost. A file that shrank
 * underneath the cursor (replaced, truncated) delivers nothing: the vanished
 * window is gone, the surviving prefix was already consumed, and re-reading it
 * would re-deliver that consumed mail — so the cursor jumps to the new size
 * (persisted) and onShrink, when given, reports the skipped byte count.
 * Cursors are byte offsets; persistence writes are unchanged.
 */
export function readDelta(
	file: string,
	cursorRef: { value: number },
	cursorFile?: string,
	onShrink?: (skipped: number) => void,
): string {
	try {
		const size = statSync(file).size;
		if (size === cursorRef.value) return "";
		let delta = "";
		if (size < cursorRef.value) {
			// The file was rewritten or truncated underneath us: the vanished
			// window is gone and the surviving prefix was already consumed, so
			// re-reading it would re-deliver old mail as NEW MAIL. Skip the
			// vanished bytes, pin the cursor to the new size, and deliver
			// nothing — only appends after the rewrite arrive. onShrink keeps
			// the rewrite visible in the caller's log.
			const skipped = cursorRef.value - size;
			cursorRef.value = size;
			if (cursorFile) {
				try {
					writeFileSync(cursorFile, String(size), "utf8");
				} catch {}
			}
			onShrink?.(skipped);
			return "";
		}
		const fd = openSync(file, "r");
		try {
			const tail = Buffer.alloc(size - cursorRef.value);
			const read = readSync(fd, tail, 0, tail.length, cursorRef.value);
			deltaBytesRead += read;
			cursorRef.value += read;
			delta = tail.subarray(0, read).toString("utf8");
		} finally {
			closeSync(fd);
		}
		if (delta.length <= 0) return "";
		if (cursorFile) {
			try {
				writeFileSync(cursorFile, String(cursorRef.value), "utf8");
			} catch {}
		}
		return delta.trim().length > 0 ? delta : "";
	} catch {
		return "";
	}
}

export function tasksFile(teamId: string): string {
	return path.join(teamDir(teamId), "tasks.json");
}

export interface Task {
	id: string;
	subject: string;
	assignee: string | null;
	status: string;
	updatedAt: string;
	/** Task ids that must complete before this task can be claimed (in_progress). */
	dependsOn?: string[];
}

interface TasksFile {
	tasks: Task[];
	nextId: number;
}
const TASK_STATUSES = new Set(["pending", "in_progress", "completed", "deleted"]);

/**
 * The tasklist is member-writable by hand, and members write plausible
 * non-canonical statuses ("done", "complete", "in-progress"). Consumers
 * compare status exactly (blockedTasks, the claim scan, the stale scan), so a
 * raw string that slips past the tool schema must not silently deadlock
 * dependents: synonyms fold to their canonical value, anything unknown reads
 * as "pending" — visible as re-work, never a hidden lock.
 */
function normalizeTaskStatus(raw: unknown): string {
	if (typeof raw === "string" && TASK_STATUSES.has(raw)) return raw;
	const folded =
		typeof raw === "string"
			? raw
					.trim()
					.toLowerCase()
					.replace(/[\s_-]+/g, "_")
			: "";
	switch (folded) {
		case "done":
		case "complete":
		case "completed":
		case "finished":
		case "closed":
			return "completed";
		case "in_progress":
		case "inprogress":
		case "working":
		case "active":
		case "wip":
			return "in_progress";
		case "delete":
		case "deleted":
		case "canceled":
		case "cancelled":
			return "deleted";
		default:
			return "pending";
	}
}

export function readTasksFile(teamId: string): TasksFile {
	const parsed = readJson<Partial<TasksFile>>(tasksFile(teamId), {});
	// A member hand-editing tasks.json can leave dependsOn as anything — only
	// an array is a dependency list; anything else reads as "no dependencies".
	const tasks = (Array.isArray(parsed.tasks) ? parsed.tasks : []).map((task) => ({
		...task,
		status: normalizeTaskStatus(task.status),
		dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : undefined,
	}));
	return {
		tasks,
		nextId: typeof parsed.nextId === "number" ? parsed.nextId : 1,
	};
}

export function writeTasksFile(teamId: string, file: TasksFile): void {
	// Writes must not persist a status the exact-match readers would misread.
	writeJson(tasksFile(teamId), {
		tasks: file.tasks.map((task) => ({ ...task, status: normalizeTaskStatus(task.status) })),
		nextId: file.nextId,
	});
}

/**
 * Derive which tasks are blocked by unmet dependencies. A task is blocked
 * when its dependsOn names at least one OTHER task that exists on the list
 * and is not completed; the map carries the blocking ids per blocked task.
 * Unknown dependency ids never block: they cannot complete, but a raw member
 * edit can leave one behind (a typo must not become a permanent lock) —
 * unknown ids are surfaced by create-time validation instead. A
 * self-reference is likewise not blocking (create rejects it). Pure: no I/O.
 */
export function blockedTasks(tasks: Task[]): Map<string, string[]> {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const blocked = new Map<string, string[]>();
	for (const task of tasks) {
		if (!task.dependsOn || task.dependsOn.length === 0) continue;
		const blockers = task.dependsOn.filter(
			(dep) => dep !== task.id && byId.has(dep) && byId.get(dep)?.status !== "completed",
		);
		if (blockers.length > 0) blocked.set(task.id, blockers);
	}
	return blocked;
}

/**
 * Tasks that stopped being blocked between two snapshots of the tasklist:
 * blocked before, unblocked after, and carrying an assignee to notify.
 * Still-blocked tasks and unassigned ones are excluded — only a woken
 * assignee can act on the news. Pure: no I/O.
 */
export function unblockedDependents(before: Task[], after: Task[]): Task[] {
	if (before.length === 0 || after.length === 0) return [];
	const blockedBefore = blockedTasks(before);
	if (blockedBefore.size === 0) return [];
	const blockedAfter = blockedTasks(after);
	return after.filter(
		(task) => blockedBefore.has(task.id) && !blockedAfter.has(task.id) && task.assignee !== null,
	);
}

/**
 * Tell each newly unblocked task's assignee that their dependency finished.
 * "tasklist" is a reserved system sender name. Callers invoke this only
 * after updateTasksFile resolves: deliverMail is a plain appendFileSync and
 * must never run inside the tasklist lock window.
 */
export function notifyUnblocked(teamId: string, unblocked: Task[]): void {
	for (const task of unblocked) {
		if (task.assignee === null) continue;
		deliverMail(
			teamId,
			task.assignee,
			"tasklist",
			`task ${task.id} (${task.subject}) is unblocked — its dependency completed. Claim it if it is yours.`,
		);
	}
}

/**
 * Find a dependency cycle: walk dependsOn edges depth-first from every
 * task; the first revisit of a node on the current walk yields the chain
 * (e.g. ["t2", "t4", "t2"]). Unknown ids are leaves — they cannot form a
 * cycle. Pure: no I/O.
 */
export function dependencyCycle(tasks: Task[]): string[] | null {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const settled = new Set<string>();
	for (const start of tasks) {
		if (settled.has(start.id)) continue;
		const path: string[] = [];
		const onPath = new Set<string>();
		const visit = (id: string): string[] | null => {
			if (onPath.has(id)) return [...path.slice(path.indexOf(id)), id];
			const task = byId.get(id);
			if (!task || settled.has(id)) return null;
			onPath.add(id);
			path.push(id);
			for (const dep of task.dependsOn ?? []) {
				const cycle = visit(dep);
				if (cycle) return cycle;
			}
			path.pop();
			onPath.delete(id);
			settled.add(id);
			return null;
		};
		const cycle = visit(start.id);
		if (cycle) return cycle;
	}
	return null;
}

/**
 * Serialized read-modify-write for the shared tasklist. Members edit
 * tasks.json via bash while the lead uses team_task_update; an unlocked RMW
 * loses one side's update. A directory lock (rename-atomic) serializes both
 * this helper and itself across processes; stale locks are taken over after
 * STALE_LOCK_MS. Contention waits sleep asynchronously, so waiting on the
 * lock never blocks the caller's event loop. Raw member writes bypass the
 * lock entirely, so the RMW also
 * compares the file's mtime before read and before write: a change means
 * someone wrote underneath us and the mutation re-runs against a fresh read
 * (bounded to CAS_RETRIES, then last-writer-wins). Mutators must therefore be
 * re-runnable — they may execute more than once. Lock acquisition is itself
 * bounded: past the stale deadline only a counted tail of force-takeover
 * retries remains, then the helper throws — a lock path that can never be
 * created (missing team directory) must not spin the caller forever.
 */
const STALE_LOCK_MS = 5_000;
const CAS_RETRIES = 3;
const LOCK_TAIL_RETRIES = 25;
const LOCK_POLL_MS = 20;

function mtimeOf(file: string): number | null {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return null;
	}
}

export async function updateTasksFile(
	teamId: string,
	// biome-ignore lint/suspicious/noConfusingVoidType: mutator returns a replacement or mutates in place
	mutate: (file: TasksFile) => TasksFile | void,
	/** `staleLockMs` bounds the wait for a lock nobody releases and ages out a dead holder's lock: 5000 by default, and tests shrink it. */
	options: { staleLockMs?: number } = {},
): Promise<TasksFile> {
	const lockDir = `${tasksFile(teamId)}.lock`;
	const staleLockMs = options.staleLockMs ?? STALE_LOCK_MS;
	const start = Date.now();
	const deadline = start + staleLockMs;
	let tail = 0;
	for (;;) {
		try {
			mkdirSync(lockDir);
			break;
		} catch {
			try {
				const stat = statSync(lockDir);
				if (Date.now() - stat.mtimeMs > staleLockMs)
					rmSync(lockDir, { recursive: true, force: true });
			} catch {
				// lock vanished between stat and now — retry immediately
			}
			if (Date.now() > deadline) {
				rmSync(lockDir, { recursive: true, force: true });
				if (++tail > LOCK_TAIL_RETRIES)
					throw new Error(
						`tasklist lock not acquirable at ${lockDir} after ${Date.now() - start}ms — check the team directory exists and is writable`,
					);
			}
			await sleep(LOCK_POLL_MS);
		}
	}
	try {
		const file = tasksFile(teamId);
		for (let attempt = 0; ; attempt++) {
			const before = mtimeOf(file);
			const current = readTasksFile(teamId);
			const next = mutate(current) ?? current;
			if (mtimeOf(file) !== before && attempt < CAS_RETRIES) continue;
			writeTasksFile(teamId, next);
			return next;
		}
	} finally {
		rmSync(lockDir, { recursive: true, force: true });
	}
}

async function rolePromptFor(spec: MemberSpec, teamId: string, objective: string): Promise<string> {
	const agentsDir = path.join(repoRoot(), "agents");
	let raw: string | null = null;
	if (AGENT_NAME_RE.test(spec.agent)) {
		try {
			raw = readFileSync(path.join(agentsDir, `${spec.agent}.md`), "utf8");
		} catch {
			raw = null;
		}
	}
	const body = raw ? stripFrontmatter(raw) : `ROLE: ${spec.agent}`;
	const mailRoot = path.join(teamDir(teamId), "mailboxes");
	return `${body.trim()}

<team-protocol>
You are a persistent team member "${spec.name}" (role: ${spec.agent}) on team ${teamId}.

TEAM OBJECTIVE: ${objective}

YOUR CHANNELS (plain files — use read/write via your tools):
- Inbox (work arrives here): ${path.join(mailRoot, spec.name, "inbox.md")}
- Outbox (your reports go here — append, never overwrite): ${path.join(mailRoot, spec.name, "outbox.md")}
- Shared tasklist (JSON; claim/complete your tasks by updating it via bash/read+write): ${tasksFile(teamId)} — when editing it, serialize with: flock ${tasksFile(teamId)} bash -c '<your read-edit-write>'
- Other members' inboxes: ${mailRoot}/<member>/inbox.md — message them by appending a \`[FROM ${spec.name}] <iso-ts>\` header line followed by your text.

${ENV_CONVENTION}

${INFO_HYGIENE}

PROTOCOL each cycle: finish current instruction, then read your inbox for new messages. Act on each message in order. Report outcomes by appending to your outbox (one block per report, with a timestamp line). Update the tasklist when you claim or complete work. Do not ask for permission to act within the objective — surface blockers in your outbox instead.
</team-protocol>`;
}

/** Test-only seam: the persona dir and fallback live inside rolePromptFor; see repoRoot for why TORUS_ROOT anchors it. */
export const _rolePromptForForTesting = rolePromptFor;

/**
 * Spawns a persistent team member: a long-lived RPC-mode engine child driven
 * by a supervisor loop. Each cycle: run current instruction, drain new inbox
 * content into the next prompt, publish outbox deltas to the log. Runs until
 * stopped (control.stop kills the child; the loop exits on child exit).
 */
/**
 * Resolve a member's model override the way runDelegation validates its own:
 * a shorthand or an available exact id becomes a real id, unset falls back
 * to the member default, and anything else throws the shared `Invalid model`
 * rejection, so an unavailable model is refused before a team record, a
 * registry row, or a spawn exists.
 */
export function resolveMemberModel(model: string | undefined): string {
	if (!model || model.trim() === "") return DEFAULT_MEMBER_MODEL;
	const resolved = resolveRequestedModel(model);
	if (resolved === undefined) throw new Error(invalidModelMessage(model));
	return resolved;
}

export function memberModelCandidates(
	spec: MemberSpec,
	credentialOpts?: CredentialSourceOpts,
): string[] {
	const chain = AGENTS.find((a) => a.name === spec.agent)?.chain ?? "primary";
	// The member default rides the availability-filtered fast head — a
	// credential-less provider's entry drops instead of burning a bootstrap
	// attempt, and a chains-section fast override retargets the default. The
	// static constant only covers the everything-uncredentialed corner. An
	// explicit id leads only while it resolves: validation refuses any other
	// before a spawn, and a spec that slipped past it must not lead with an
	// unavailable model.
	const requested = spec.model === undefined ? undefined : resolveRequestedModel(spec.model);
	const head = requested ?? resolveModels("fast", credentialOpts)[0] ?? DEFAULT_MEMBER_MODEL;
	return [...new Set([head, ...resolveModels(chain, credentialOpts)])];
}

export function spawnMember(
	teamId: string,
	spec: MemberSpec,
	objective: string,
	onState: (state: {
		status: "starting" | "working" | "idle" | "stopped";
		sessionId: string | null;
	}) => void,
	/** Outbox delta; `handshake` marks a pre-mail bootstrap write ("ready"). */
	onReport: (text: string, handshake: boolean) => void,
	onStats?: (stats: {
		turns: number;
		tokensIn: number;
		tokensOut: number;
		cacheRead: number;
		cacheWrite: number;
		/** Engine-computed dollar cost; 0 when the model has no catalog pricing. */
		cost: number;
		/** Last child text snapshot; feeds the delegation-registry turn log. */
		text: string;
	}) => void,
	/** `pollMs` paces the mailbox and outbox polls: two seconds by default, and tests shrink it to run the cadence in real time. `webAccess` and `lspClient` opt the member's engine into the external packs (see childExtensionArgs). */
	options?: { pollMs?: number; webAccess?: boolean; lspClient?: boolean },
): MemberHandle {
	const mailboxDir = memberMailbox(teamId, spec.name);
	const inboxFile = path.join(mailboxDir, "inbox.md");
	const outboxFile = path.join(mailboxDir, "outbox.md");
	const logFile = path.join(teamDir(teamId), `${spec.name}.log`);
	mkdirSync(teamDir(teamId), { recursive: true });
	const pollMs = options?.pollMs ?? POLL_MS;

	const root = repoRoot();
	const modelCandidates = memberModelCandidates(spec);
	const headModel = modelCandidates[0] ?? DEFAULT_MEMBER_MODEL;

	let settleResolve: (() => void) | null = null;
	let settleLatch = new Promise<void>((r) => {
		settleResolve = r;
	});
	let sessionId: string | null = null;
	let stopped = false;

	const engineBin = resolveEngineBin();
	const tally: EngineTally = {
		turns: 0,
		tokensIn: 0,
		tokensOut: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		text: "",
	};
	let modelIndex = 0;
	let turnsAtSpawn = 0;
	let tailAtSpawn = 0;
	let resolveExited: (code: number) => void = () => {};
	/**
	 * Healthy turns since a baseline: turns minus the dead tail they sit in
	 * (a progressing turn resets the tail, so any real work in the span shows
	 * here). The supervisor judges legs and mail runs by this, never by raw
	 * turns — a 429-failed turn still counts as a turn but is dead work, and
	 * the engine settles a quota-stormed run as cleanly as a real answer.
	 */
	const healthyTurnsSince = (turnsAt: number, tailAt: number): number => {
		const spanTurns = tally.turns - turnsAt;
		const spanTail = Math.max(0, (tally.noProgressTail ?? 0) - tailAt);
		return spanTurns - spanTail;
	};
	const exitedAll = new Promise<number>((r) => {
		resolveExited = r;
	});

	const createChild = (model: string): RpcChild =>
		new RpcChild(
			engineBin,
			[
				"--mode",
				"rpc",
				"--model",
				model,
				...childExtensionArgs(root, {
					webAccess: options?.webAccess,
					lspClient: options?.lspClient,
				}),
			],
			spec.cwd ?? process.cwd(),
			{
				onEvent: (event) => {
					const before = tally.turns;
					reduceEngineEvent(event, tally);
					if (tally.turns > before) {
						onStats?.({
							turns: tally.turns,
							tokensIn: tally.tokensIn,
							tokensOut: tally.tokensOut,
							cacheRead: tally.cacheRead,
							cacheWrite: tally.cacheWrite,
							cost: tally.cost,
							text: tally.text.slice(0, 2000),
						});
					}
				},
				onSettled: () => settleResolve?.(),
				meshKind: "member",
			},
			spec.agent,
		);
	let child = createChild(headModel);

	// Best-effort: the supervisor is a fire-and-forget IIFE, so a throw here
	// (e.g. team dir deleted mid-shutdown) would be an unhandled rejection.
	const appendLog = (line: string): void => {
		try {
			appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, "utf8");
		} catch {
			// log target gone — nothing further to do
		}
	};

	// Idle repeats every poll cycle, and state handlers re-derive fleet
	// bookkeeping on each fire, so idle is emitted only when ENTERING it —
	// every other status is itself a transition and is emitted as it occurs.
	let lastEmitted: "starting" | "working" | "idle" | "stopped" | undefined;
	const emitState = (status: "starting" | "working" | "idle" | "stopped"): void => {
		if (status === "idle" && lastEmitted === "idle") return;
		lastEmitted = status;
		onState({ status, sessionId });
	};

	const loadCursor = (cursorFile: string): { value: number } => {
		try {
			const raw = readFileSync(cursorFile, "utf8").trim();
			const n = Number(raw);
			return { value: Number.isFinite(n) && n >= 0 ? n : 0 };
		} catch {
			return { value: 0 };
		}
	};
	const inboxCursorFile = path.join(mailboxDir, "inbox.cursor");
	const outboxCursorFile = path.join(mailboxDir, "outbox.cursor");
	// The first instruction tells the member to read the inbox directly, so
	// content already in the file at supervisor start is consumed by that read;
	// seeding the cursor to the current length keeps the drain loop from
	// re-injecting the same bytes as NEW MAIL (fresh spawn and respawn alike —
	// only mail appended after start arrives as a delta).
	const seedInboxCursor = (): { value: number } => {
		try {
			const length = statSync(inboxFile).size;
			writeFileSync(inboxCursorFile, String(length), "utf8");
			return { value: length };
		} catch {
			return { value: 0 };
		}
	};
	const inboxCursorRef = seedInboxCursor();
	const outboxCursorRef = loadCursor(outboxCursorFile);
	// Outbox writes drained before the member's first mail delivery are the
	// bootstrap handshake ("ready"), not work products.
	let sawMail = false;

	const drainOutbox = (): void => {
		const delta = readDelta(outboxFile, outboxCursorRef, outboxCursorFile);
		if (delta) {
			appendLog(`report from ${spec.name}:\n${delta}`);
			onReport(delta, !sawMail);
		}
	};

	const armLatch = (): void => {
		settleLatch = new Promise<void>((r) => {
			settleResolve = r;
		});
	};
	const sendPrompt = async (text: string): Promise<Record<string, unknown>> => {
		armLatch();
		return Promise.race([
			child.prompt(text),
			child.exited.then(() => {
				throw new Error("member engine exited before responding");
			}),
		]);
	};

	const waitSettled = async (): Promise<"settled" | "exited"> => {
		// A slow member turn is not engine death: when the 600s window expires we
		// log and re-enter the wait. Only "exited" (child gone or stop requested)
		// escapes as failure — the former boolean conflated timeout with exit and
		// marked live members failed.
		const settledSignal = settleLatch.then(() => "settled" as const);
		const exitedSignal = child.exited.then(() => "exited" as const);
		// One timer per invocation: the settle/exit signals are built once, and
		// each poll cycle re-arms this single timer instead of allocating a fresh
		// Timeout per wake. Every race still gets a full poll window.
		let firePoll: (value: null) => void = () => {};
		const pollTimer = setTimeout(() => firePoll(null), pollMs);
		try {
			for (;;) {
				const start = Date.now();
				while (!stopped && Date.now() - start < 600_000) {
					const pollWindow = new Promise<null>((resolve) => {
						firePoll = resolve;
					});
					pollTimer.refresh();
					const wake = await Promise.race([settledSignal, exitedSignal, pollWindow]);
					drainOutbox();
					if (wake === "settled") return "settled";
					if (wake === "exited") return "exited";
				}
				if (stopped) return "exited";
				appendLog("member still working after 600s — continuing to wait");
			}
		} finally {
			clearTimeout(pollTimer);
		}
	};

	void (async () => {
		try {
			let initial: Record<string, unknown> = {};
			try {
				initial = await Promise.race([
					child.getState(),
					child.exited.then(() => {
						throw new Error("member engine exited before state");
					}),
				]);
			} catch {
				// dead on arrival — the fallback loop below handles it
			}
			const initialSessionId = sessionIdFromState(initial);
			if (initialSessionId) sessionId = initialSessionId;
			emitState("working");

			const role = await rolePromptFor(spec, teamId, objective);
			const firstInstruction = `${role}\n\nFIRST INSTRUCTION: Read your inbox. If empty, append "ready" to your outbox and await instructions.`;
			let alive = false;
			try {
				await sendPrompt(firstInstruction);
				alive = (await waitSettled()) === "settled";
			} catch (error) {
				appendLog(`bootstrap failed: ${String(error).slice(0, 160)}`);
			}
			// Judge work, not turns: the engine settles a run whose turns all
			// errored (provider 429/5xx storm, auto-retry exhausted) exactly as
			// cleanly as a real answer, so a settled bootstrap with a dead tail
			// is no work. A leg without healthy turns marks its model in the
			// shared cooldown so every chain consumer in this process —
			// delegations and ambient titling — skips it too.
			if (alive && tallyHasDeadTail(tally)) alive = false;
			if (!alive && healthyTurnsSince(turnsAtSpawn, tailAtSpawn) <= 0) markModelFailed(headModel);
			// No JSON-mode fallback here (unlike roster's one-shot delegations):
			// a member is a long-lived RPC child whose supervisor drives persistent
			// getState/prompt cycles plus mailbox polling; JSON mode is turn-based
			// and one-shot, so it cannot host that loop — a dead member is revived
			// wholesale by team_respawn instead.
			while (!alive && !stopped) {
				if (healthyTurnsSince(turnsAtSpawn, tailAtSpawn) > 0) {
					appendLog(
						`member engine died mid-work after ${tally.turns - turnsAtSpawn} turns — not retrying`,
					);
					break;
				}
				if (modelIndex >= modelCandidates.length - 1) break;
				modelIndex += 1;
				const nextModel = modelCandidates[modelIndex];
				const prevModel = modelCandidates[modelIndex - 1] ?? "engine";
				if (!nextModel) break;
				appendLog(
					`! ${prevModel} produced no work (${fallbackReason(0, tally.lastError)}) — falling back to ${nextModel}`,
				);
				turnsAtSpawn = tally.turns;
				tailAtSpawn = tally.noProgressTail ?? 0;
				child.kill();
				child = createChild(nextModel);
				try {
					const state = await Promise.race([
						child.getState(),
						child.exited.then(() => {
							throw new Error("fallback engine exited before state");
						}),
					]);
					const sid = sessionIdFromState(state);
					if (sid) sessionId = sid;
					await sendPrompt(firstInstruction);
					alive = (await waitSettled()) === "settled";
				} catch (error) {
					appendLog(`fallback bootstrap failed: ${String(error).slice(0, 160)}`);
				}
				if (alive && tallyHasDeadTail(tally)) alive = false;
				if (!alive && healthyTurnsSince(turnsAtSpawn, tailAtSpawn) <= 0) markModelFailed(nextModel);
			}
			if (!alive) stopped = true;
			drainOutbox();

			while (!stopped) {
				// A rewritten or truncated inbox is not mail: readDelta skips the
				// vanished bytes, pins the cursor, and delivers nothing, so consumed
				// mail can never come back as NEW MAIL; the warning keeps the rewrite
				// visible when debugging.
				const mail = readDelta(inboxFile, inboxCursorRef, inboxCursorFile, (skipped) =>
					appendLog(
						`inbox shrank unexpectedly: skipped ${skipped} bytes — mailbox was rewritten or truncated`,
					),
				);
				if (mail) {
					// Receipt for the member log: sender and size only, never the
					// content — member-to-member mail is otherwise invisible.
					const firstLine = mail.trimStart().split("\n", 1)[0] ?? "";
					const from = /FROM ([^:]+):/.exec(firstLine)?.[1];
					appendLog(
						from !== undefined
							? `mail from ${from}: ${mail.length} bytes`
							: `mail from unattributed: ${mail.length} bytes`,
					);
					// Set before the mail run: reports drained mid-turn (waitSettled
					// polls) must already count as work, not handshake.
					sawMail = true;
					emitState("working");
					const mailPrompt = `NEW MAIL:\n${mail}\n\nAct on it, report to your outbox.`;
					const turnsAtMail = tally.turns;
					const tailAtMail = tally.noProgressTail ?? 0;
					let settledRun = false;
					try {
						await sendPrompt(mailPrompt);
						settledRun = (await waitSettled()) === "settled";
					} catch (error) {
						appendLog(`member run failed: ${String(error).slice(0, 160)}`);
					}
					if (!settledRun && !stopped) {
						appendLog(
							`member engine exited during mail run (turns this child: ${tally.turns - turnsAtSpawn})`,
						);
						break;
					}
					// Mid-life model death: the run settled with only dead tail turns
					// (quota exhaustion, auth, provider storm). Mark the model and
					// rotate onto the next candidate, replaying this mail — the
					// member never idles on a model that can only answer with errors.
					if (stopped) continue;
					if (tally.turns > turnsAtMail && healthyTurnsSince(turnsAtMail, tailAtMail) <= 0) {
						const dead = modelCandidates[modelIndex] ?? "engine";
						markModelFailed(dead);
						const next = modelCandidates[modelIndex + 1];
						if (next === undefined) {
							appendLog(
								`! ${dead} produced no work (${fallbackReason(0, tally.lastError)}) — chain exhausted, member idle`,
							);
						} else {
							modelIndex += 1;
							appendLog(
								`! ${dead} produced no work (${fallbackReason(0, tally.lastError)}) — rotating to ${next}`,
							);
							turnsAtSpawn = tally.turns;
							tailAtSpawn = tally.noProgressTail ?? 0;
							child.kill();
							child = createChild(next);
							try {
								const state = await Promise.race([
									child.getState(),
									child.exited.then(() => {
										throw new Error("rotated engine exited before state");
									}),
								]);
								const sid = sessionIdFromState(state);
								if (sid) sessionId = sid;
								await sendPrompt(mailPrompt);
								settledRun = (await waitSettled()) === "settled";
							} catch (error) {
								appendLog(`rotated run failed: ${String(error).slice(0, 160)}`);
							}
							if (!settledRun && !stopped) {
								appendLog(
									`member engine exited during rotated mail run (turns this child: ${tally.turns - turnsAtSpawn})`,
								);
								break;
							}
						}
					}
					drainOutbox();
					continue;
				}
				emitState("idle");
				await sleep(pollMs);
				drainOutbox();
			}
		} catch (error) {
			appendLog(
				`supervisor error: ${String(error)} | engineBin=${engineBin} | stderr=${child.stderrText.slice(0, 300)}`,
			);
		} finally {
			stopped = true;
			void child.exited.then(
				(code) => resolveExited(typeof code === "number" ? code : 1),
				() => resolveExited(1),
			);
			emitState("stopped");
			appendLog("member stopped");
		}
	})();

	return {
		stop: () => {
			stopped = true;
			child.kill();
		},
		forceKill: () => {
			child.kill("SIGKILL");
		},
		mailboxDir,
		exited: exitedAll,
	};
}
