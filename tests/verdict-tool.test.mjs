import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// registry derives the logs dir from TORUS_HOME at module load, so the pin
// lands before the imports resolve.
const HOME = mkdtempSync(path.join(tmpdir(), "torus-verdict-tool-test-"));
process.env.TORUS_HOME = HOME;

const {
	default: verdictExtension,
	recordVerdict,
	verdictMarkerLine,
} = await import("../extensions/verdict/index.ts");
const { parseVerdictMarker } = await import("../extensions/registry.ts");

after(() => {
	rmSync(HOME, { recursive: true, force: true });
});

// Reach the tool's execute handler through a capture stub so the isError
// wrapping is covered alongside the record writer itself.
const registered = [];
verdictExtension({ registerTool: (tool) => registered.push(tool) });
const verdictTool = registered.find((tool) => tool.name === "torus_verdict");

// Each test owns its run record in a fresh tmp dir; the ambient TORUS_RUN_LOG
// is restored or unset in finally so sibling suites never see the pin.
async function withRecord(body) {
	mkdirSync(HOME, { recursive: true });
	const dir = mkdtempSync(path.join(HOME, "record-"));
	const recordFile = path.join(dir, "record.log");
	const saved = process.env.TORUS_RUN_LOG;
	process.env.TORUS_RUN_LOG = recordFile;
	try {
		await body(recordFile);
	} finally {
		if (saved === undefined) delete process.env.TORUS_RUN_LOG;
		else process.env.TORUS_RUN_LOG = saved;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("torus_verdict appends the exact marker line at column 0 on a fresh record", async () => {
	await withRecord(async (recordFile) => {
		const result = await verdictTool.execute("probe", { verdict: "OKAY" });
		assert.deepEqual(result.details, { verdict: "OKAY" });
		assert.equal(result.content[0].text, "verdict recorded: OKAY");
		const text = readFileSync(recordFile, "utf8");
		assert.match(
			text,
			/^<torus:verdict value="OKAY" ts="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"\/>\n$/,
		);
		assert.equal(text.indexOf("<torus:verdict"), 0);

		// The handler stamps its own ts, so the writer's direct path pins the
		// byte-exact grammar with an injected one.
		recordVerdict("OKAY", "2026-09-30T00:00:00.000Z");
		const pinned = readFileSync(recordFile, "utf8");
		assert.equal(pinned, `${text}<torus:verdict value="OKAY" ts="2026-09-30T00:00:00.000Z"/>\n`);
	});
});

test("a record tail lacking a newline cannot glue the marker to the previous line", async () => {
	await withRecord(async (recordFile) => {
		const seed = "prior line the conductor wrote without a trailing newline";
		writeFileSync(recordFile, seed, "utf8");
		recordVerdict("REJECT", "2026-09-30T00:00:01.000Z");
		const text = readFileSync(recordFile, "utf8");
		const line = verdictMarkerLine("REJECT", "2026-09-30T00:00:01.000Z");
		assert.equal(text, `${seed}\n${line}\n`);
		// The marker starts one byte past the seeded text: the defensive
		// newline put it at column 0 of its own line.
		assert.equal(text.indexOf("<torus:verdict"), seed.length + 1);
		assert.equal(parseVerdictMarker(text), "REJECT");
	});
});

test("torus_verdict refuses with an error naming the knob when TORUS_RUN_LOG is unset", async () => {
	await withRecord(async () => {
		delete process.env.TORUS_RUN_LOG;
		const result = await verdictTool.execute("probe", { verdict: "OKAY" });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /TORUS_RUN_LOG/);
	});
});

test("an empty-string TORUS_RUN_LOG takes the same refusal path", async () => {
	await withRecord(async (recordFile) => {
		process.env.TORUS_RUN_LOG = "";
		const recorded = recordVerdict("OKAY", "2026-09-30T00:00:02.000Z");
		assert.equal(recorded.ok, false);
		assert.match(recorded.error, /TORUS_RUN_LOG/);
		const result = await verdictTool.execute("probe", { verdict: "OKAY" });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /TORUS_RUN_LOG/);
		// The refusal wrote nothing: the record file was never created.
		assert.equal(existsSync(recordFile), false);
	});
});

test("recordVerdict creates the record's missing parent directory", async () => {
	mkdirSync(HOME, { recursive: true });
	const dir = mkdtempSync(path.join(HOME, "record-"));
	const recordFile = path.join(dir, "nested", "deeper", "record.log");
	const saved = process.env.TORUS_RUN_LOG;
	process.env.TORUS_RUN_LOG = recordFile;
	try {
		recordVerdict("OKAY", "2026-09-30T00:00:05.000Z");
		const text = readFileSync(recordFile, "utf8");
		assert.equal(text, '<torus:verdict value="OKAY" ts="2026-09-30T00:00:05.000Z"/>\n');
		assert.equal(parseVerdictMarker(text), "OKAY");
	} finally {
		if (saved === undefined) delete process.env.TORUS_RUN_LOG;
		else process.env.TORUS_RUN_LOG = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("last call wins: the parser reads the second verdict and the record keeps both lines", async () => {
	await withRecord(async (recordFile) => {
		recordVerdict("OKAY", "2026-09-30T00:00:03.000Z");
		recordVerdict("REJECT", "2026-09-30T00:00:04.000Z");
		const text = readFileSync(recordFile, "utf8");
		const markerLines = text
			.split("\n")
			.filter((candidate) => candidate.startsWith("<torus:verdict "));
		assert.equal(markerLines.length, 2);
		assert.match(markerLines[0], /value="OKAY"/);
		assert.match(markerLines[1], /value="REJECT"/);
		assert.equal(parseVerdictMarker(text), "REJECT");
	});
});
