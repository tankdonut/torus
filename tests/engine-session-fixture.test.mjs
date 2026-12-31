// The engine-session fixture's own contract, on the real surface: a spawned
// launcher session registers in the mesh registry (kind=interactive, socket
// bound), and a graceful teardown removes the peer. Delivery itself is
// covered by the mesh-children integration test.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
	closeSession,
	kickRegistration,
	meshStateDir,
	readRegistry,
	spawnLauncherSession,
	waitFor,
} from "./fixtures/engine-session.mjs";

const ROOT = path.join(import.meta.dirname, "..");

test("engine-session fixture: a launcher session registers, then teardown removes the peer", async () => {
	const scratch = mkdtempSync(path.join(tmpdir(), "engine-session-"));
	const marker = path.basename(scratch);
	const projectDir = path.join(scratch, "project");
	const sessionDir = path.join(scratch, "sessions");
	const home = path.join(scratch, "home");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });

	const child = spawnLauncherSession({ root: ROOT, projectDir, sessionDir, home });
	let kicks = 0;
	const kicker = setInterval(() => kickRegistration(child, `fixture-${kicks++}`), 1500);
	try {
		const meshDir = waitFor(() => meshStateDir(home, marker), 90_000, "the project mesh state dir");
		const peer = waitFor(
			() => readRegistry(meshDir)?.peers?.[0] ?? null,
			30_000,
			"the session's mesh registry entry",
		);
		assert.equal(peer.kind, "interactive");
		const sockFile = path.join(home, "mesh", "sockets", `${peer.id}.sock`);
		assert.equal(existsSync(sockFile), true, "the session's socket is bound");
	} finally {
		clearInterval(kicker);
		await closeSession(child);
	}

	const meshDir = meshStateDir(home, marker);
	const after = readRegistry(meshDir);
	assert.equal(after?.peers?.length ?? 0, 0, "teardown removes the peer record");
});
