import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Mesh state invariants: sockets live under <torusHome>/mesh/sockets (never
// under the project state dir — dashed keys overflow sun_path), the peer
// registry merges by id without losing concurrently-written peers, sweep
// drops dead peers plus their socket files and never scans the shared
// socket dir (another project's sockets are not this project's to prune),
// idle-notify
// subscriptions live in per-watched-peer sidecar files with a 12h TTL, and
// the mesh secret mints once 0600.
//
// The suite points TORUS_HOME at a fresh sandbox before importing the modules,
// so planted state never touches real user state.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-mesh-state-test-"));
const PREV_TORUS_HOME = process.env.TORUS_HOME;
const PREV_TORUS_STATE_DIR = process.env.TORUS_STATE_DIR;
process.env.TORUS_HOME = HOME;

const state = await import("../extensions/mesh/state.ts");
const secret = await import("../extensions/secret.ts");
const { projectKeyFor, projectStateDir, writeJson } = await import("../extensions/fsutil.ts");

const MESH_STATE = path.join(HOME, "state", projectKeyFor(process.cwd()), "mesh");
const PROJ = path.join(HOME, "proj");
mkdirSync(path.join(PROJ, ".git"), { recursive: true });

const sandboxHomes = [];
const probes = [];

after(() => {
	for (const probe of probes) probe.kill();
	if (PREV_TORUS_HOME === undefined) delete process.env.TORUS_HOME;
	else process.env.TORUS_HOME = PREV_TORUS_HOME;
	if (PREV_TORUS_STATE_DIR === undefined) delete process.env.TORUS_STATE_DIR;
	else process.env.TORUS_STATE_DIR = PREV_TORUS_STATE_DIR;
	rmSync(HOME, { recursive: true, force: true });
	for (const sandbox of sandboxHomes) rmSync(sandbox, { recursive: true, force: true });
});

const mkPeer = (id, overrides = {}) => ({
	id,
	project: projectKeyFor(PROJ),
	cwd: PROJ,
	pid: 4242,
	title: `session ${id}`,
	kind: "interactive",
	agent: "leader",
	model: "glm-5.3-flash",
	sock: state.meshSocketPath(id),
	startedAt: 1_800_000_000_000,
	subscriptions: [],
	...overrides,
});

test("meshStateDir sits at <projectStateDir>/mesh", () => {
	assert.equal(state.meshStateDir(), MESH_STATE);
});

test("meshSocketDir creates <torusHome>/mesh/sockets owner-only", () => {
	const dir = state.meshSocketDir();
	assert.equal(dir, path.join(HOME, "mesh", "sockets"));
	assert.ok(existsSync(dir), "socket dir created on first use");
	assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("meshSocketPath joins <id>.sock under the socket dir within sun_path", () => {
	const sock = state.meshSocketPath("abc");
	assert.equal(sock, path.join(HOME, "mesh", "sockets", "abc.sock"));
	assert.ok(sock.length < 108, "a normal home yields a path under the limit");
});

test("meshSocketPath throws when the path exceeds the 108-char sun_path limit", () => {
	const longHome = path.join(tmpdir(), `torus-mesh-long-${"x".repeat(130)}`);
	sandboxHomes.push(longHome);
	process.env.TORUS_HOME = longHome;
	try {
		assert.throws(() => state.meshSocketPath("abc"), /sun_path/);
	} finally {
		process.env.TORUS_HOME = HOME;
	}
});

test("a socket path of exactly 108 chars is allowed", () => {
	// "<home>/mesh/sockets/x.sock" — the tail is 20 chars, so an 88-char home
	// lands the socket path exactly on the limit.
	const base = path.join(tmpdir(), "torus-mesh-pad-");
	const home = `${base}${"p".repeat(88 - base.length)}`;
	sandboxHomes.push(home);
	process.env.TORUS_HOME = home;
	try {
		assert.equal(state.meshSocketPath("x").length, 108);
	} finally {
		process.env.TORUS_HOME = HOME;
	}
});

test("mesh secret mints once, reloads unchanged, and the file is 0600", () => {
	const first = state.loadOrMintSecret();
	assert.equal(first.created, true);
	assert.match(first.secret, /^[0-9a-f]{64}$/);
	const file = path.join(MESH_STATE, "secret");
	assert.ok(existsSync(file), "secret file lives at mesh/secret");
	assert.equal(statSync(file).mode & 0o777, 0o600);
	const second = state.loadOrMintSecret();
	assert.equal(second.created, false);
	assert.equal(second.secret, first.secret);
	assert.equal(secret.secretsMatch("wrong-token", first.secret), false, "mismatch refused");
	assert.equal(secret.secretsMatch(first.secret, first.secret), true);
});

test("shared JSON token mint keeps serve's auth-file lifecycle", () => {
	const file = path.join(HOME, "serve-auth-fixture.json");
	const first = secret.loadOrMintToken(file);
	assert.equal(first.created, true);
	assert.match(first.token, /^[0-9a-f]{64}$/);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	const parsed = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(parsed.token, first.token);
	assert.equal(typeof parsed.createdAt, "string");
	const second = secret.loadOrMintToken(file);
	assert.equal(second.created, false);
	assert.equal(second.token, first.token);
});

test("upsert merges by id and a second peer never evicts the first", () => {
	const a = mkPeer("peer-a", { pid: 100 });
	state.upsertPeer(a);
	state.upsertPeer(mkPeer("peer-b", { pid: 200 }));
	const peers = state.readRegistry();
	assert.deepEqual(
		peers.map((p) => p.id),
		["peer-a", "peer-b"],
	);
	assert.deepEqual(peers[0], a);

	state.upsertPeer(mkPeer("peer-a", { pid: 100, title: "renamed" }));
	const afterUpsert = state.readRegistry();
	assert.deepEqual(
		afterUpsert.map((p) => p.id),
		["peer-a", "peer-b"],
		"no duplicate for the same id",
	);
	assert.equal(afterUpsert[0].title, "renamed");
	assert.equal(afterUpsert[0].model, a.model, "the re-upserted record carries its own fields");
});

test("removePeer drops only the named peer and ignores unknown ids", () => {
	state.removePeer("peer-b");
	assert.deepEqual(
		state.readRegistry().map((p) => p.id),
		["peer-a"],
	);
	state.removePeer("missing");
	assert.deepEqual(
		state.readRegistry().map((p) => p.id),
		["peer-a"],
	);
});

test("sweep drops dead-pid entries and unlinks their sockets; unregistered sockets stay", () => {
	const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	probes.push(live);
	state.upsertPeer(mkPeer("peer-a", { pid: 100 }));
	state.upsertPeer(mkPeer("peer-live", { pid: live.pid }));
	writeFileSync(state.meshSocketPath("peer-a"), "");
	writeFileSync(state.meshSocketPath("peer-live"), "");
	writeFileSync(state.meshSocketPath("orphan"), "");

	state.sweepRegistry((pid) => pid === live.pid);

	const peers = state.readRegistry();
	assert.deepEqual(
		peers.map((p) => p.id),
		["peer-live"],
		"dead-pid entries dropped, live kept",
	);
	assert.ok(!existsSync(state.meshSocketPath("peer-a")), "dead peer's socket unlinked");
	assert.ok(existsSync(state.meshSocketPath("peer-live")), "live peer's socket stays");
	assert.ok(
		existsSync(state.meshSocketPath("orphan")),
		"a socket with no registry entry stays: the sweep never scans the shared socket dir",
	);
});

test("a sweep from one project never touches another project's live socket or registry", () => {
	// Two project state dirs share ONE TORUS_HOME: the socket dir is
	// host-level while each registry is per-project, so project B's sweep
	// (this suite's cwd) must not prune project A's registrations. Both
	// projectStateDir flavors are distinct: A is an explicit-cwd key, B is
	// the suite's own cwd key.
	const PROJ_A = path.join(HOME, "proj-a");
	mkdirSync(path.join(PROJ_A, ".git"), { recursive: true });
	const projARegistry = path.join(projectStateDir(PROJ_A), "mesh", "registry.json");
	const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	probes.push(live);
	const sockA = state.meshSocketPath("proj-a-peer");
	writeFileSync(sockA, "");
	writeJson(projARegistry, {
		peers: [
			mkPeer("proj-a-peer", {
				pid: live.pid,
				project: projectKeyFor(PROJ_A),
				cwd: PROJ_A,
				sock: sockA,
			}),
		],
	});

	// Project B's sweep with an all-alive predicate: nothing in B's own
	// registry is dead, and the shared socket dir is never scanned.
	state.sweepRegistry(() => true);

	assert.ok(existsSync(sockA), "project A's live socket survives project B's sweep");
	assert.deepEqual(
		JSON.parse(readFileSync(projARegistry, "utf8")).peers.map((p) => p.id),
		["proj-a-peer"],
		"project A's registry entry survives",
	);
});

test("an unregistered socket file survives the sweep", () => {
	const sandbox = mkdtempSync(path.join(tmpdir(), "torus-mesh-sweep-"));
	sandboxHomes.push(sandbox);
	process.env.TORUS_HOME = sandbox;
	try {
		const orphan = state.meshSocketPath("ghost");
		writeFileSync(orphan, "");
		state.sweepRegistry(() => true);
		assert.ok(existsSync(orphan), "socket file with no registry entry stays");
		assert.deepEqual(state.readRegistry(), []);
	} finally {
		process.env.TORUS_HOME = HOME;
	}
});

test("the subscription TTL boundary is exclusive: exactly TTL old is swept, younger entries stay", () => {
	const now = 1_800_000_000_000;
	state.addSubscription("watched-ttl-boundary", {
		id: "req-edge",
		sock: "/mesh/sockets/edge.sock",
	});
	state.addSubscription("watched-ttl-boundary", {
		id: "req-fresh",
		sock: "/mesh/sockets/fresh.sock",
	});
	const sidecar = path.join(MESH_STATE, "subscriptions", "watched-ttl-boundary.json");
	const entries = JSON.parse(readFileSync(sidecar, "utf8"));
	entries[0].requestedAt = now - state.SUBSCRIPTION_TTL_MS;
	entries[1].requestedAt = now - state.SUBSCRIPTION_TTL_MS + 1;
	writeFileSync(sidecar, JSON.stringify(entries));

	assert.equal(state.sweepSubscriptions(now), 1);
	assert.deepEqual(
		state.readSubscriptions("watched-ttl-boundary").map((e) => e.requester.id),
		["req-fresh"],
		"the comparator keeps only entries strictly younger than the TTL",
	);
});

test("idle-notify subscriptions live in per-watched-peer sidecar files", () => {
	const requesterA = { id: "peer-a", sock: "/mesh/sockets/peer-a.sock" };
	state.addSubscription("watched-1", requesterA);
	const entries = state.readSubscriptions("watched-1");
	assert.equal(entries.length, 1);
	assert.equal(entries[0].requester.id, "peer-a");
	assert.equal(entries[0].requester.sock, requesterA.sock);
	assert.equal(typeof entries[0].requestedAt, "number");
	const sidecar = path.join(MESH_STATE, "subscriptions", "watched-1.json");
	assert.ok(existsSync(sidecar), "sidecar file under mesh/subscriptions");

	state.addSubscription("watched-1", requesterA);
	assert.equal(
		state.readSubscriptions("watched-1").length,
		1,
		"re-subscribing refreshes, not duplicates",
	);
	state.addSubscription("watched-1", { id: "peer-c", sock: "/mesh/sockets/peer-c.sock" });
	assert.equal(state.readSubscriptions("watched-1").length, 2);

	state.removeSubscription("watched-1", "peer-a");
	const kept = state.readSubscriptions("watched-1");
	assert.deepEqual(
		kept.map((e) => e.requester.id),
		["peer-c"],
	);
	state.removeSubscription("watched-1", "peer-c");
	assert.ok(!existsSync(sidecar), "emptied sidecar removed");
	assert.deepEqual(state.readSubscriptions("watched-1"), []);
	assert.deepEqual(state.readSubscriptions("never-watched"), []);
});

test("subscription TTL sweep drops entries older than 12h and keeps fresh ones", () => {
	const now = 1_800_000_000_000;
	state.addSubscription("watched-ttl", { id: "req-1", sock: "/mesh/sockets/r1.sock" });
	state.addSubscription("watched-ttl", { id: "req-2", sock: "/mesh/sockets/r2.sock" });
	const sidecar = path.join(MESH_STATE, "subscriptions", "watched-ttl.json");
	const entries = JSON.parse(readFileSync(sidecar, "utf8"));
	entries[0].requestedAt = now - state.SUBSCRIPTION_TTL_MS - 60_000;
	entries[1].requestedAt = now - 5_000;
	writeFileSync(sidecar, JSON.stringify(entries));

	assert.equal(state.sweepSubscriptions(now), 1);
	assert.deepEqual(
		state.readSubscriptions("watched-ttl").map((e) => e.requester.id),
		["req-2"],
	);

	state.addSubscription("watched-gone", { id: "req-3", sock: "/mesh/sockets/r3.sock" });
	const goneFile = path.join(MESH_STATE, "subscriptions", "watched-gone.json");
	const gone = JSON.parse(readFileSync(goneFile, "utf8"));
	gone[0].requestedAt = now - state.SUBSCRIPTION_TTL_MS - 1;
	writeFileSync(goneFile, JSON.stringify(gone));
	assert.equal(state.sweepSubscriptions(now), 1);
	assert.ok(!existsSync(goneFile), "fully expired sidecar removed");
});
