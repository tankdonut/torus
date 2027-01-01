import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";

import {
	BURST_LIMIT,
	BURST_WINDOW_MS,
	BurstGuard,
	decodeFrame,
	encodeFrame,
	LINE_TIMEOUT_MS,
	SIZE_CAP,
} from "../extensions/mesh/protocol.ts";

test("protocol constants pin the wire contract", () => {
	assert.equal(SIZE_CAP, 32768);
	assert.equal(LINE_TIMEOUT_MS, 30_000);
	assert.equal(BURST_LIMIT, 10);
	assert.equal(BURST_WINDOW_MS, 60_000);
});

test("every frame type round-trips through the NDJSON codec", () => {
	const frames = [
		{ type: "auth", token: "abc123" },
		{ type: "ready" },
		{ type: "message", text: "hello", notice: true },
		{
			type: "message",
			text: "attributed",
			from: {
				id: "peer-a",
				title: "lead session",
				kind: "interactive",
				agent: "leader",
				model: "glm-test",
			},
		},
		{ type: "message", text: "plain" },
		{ type: "subscribe-idle", requester: { id: "peer-a", sock: "/mesh/sockets/peer-a.sock" } },
		{ type: "ack", status: "delivered" },
		{ type: "ack", status: "refused", reason: "target offline" },
	];
	for (const frame of frames) {
		const line = encodeFrame(frame);
		assert.ok(line.endsWith("\n"), "encoded frame is one NDJSON line");
		assert.equal(line.indexOf("\n"), line.length - 1, "no embedded newline");
		assert.deepEqual(decodeFrame(line), frame);
	}
});

test("decode accepts a line without the trailing newline too", () => {
	const line = encodeFrame({ type: "ready" });
	assert.deepEqual(decodeFrame(line.trimEnd()), { type: "ready" });
});

test("frames over SIZE_CAP are rejected before decode", () => {
	const overhead = Buffer.byteLength(JSON.stringify({ type: "message", text: "" }));
	const exactText = "a".repeat(SIZE_CAP - overhead);
	assert.equal(Buffer.byteLength(JSON.stringify({ type: "message", text: exactText })), SIZE_CAP);
	assert.deepEqual(decodeFrame(encodeFrame({ type: "message", text: exactText })), {
		type: "message",
		text: exactText,
	});

	const overText = `${exactText}a`;
	assert.throws(() => encodeFrame({ type: "message", text: overText }), /SIZE_CAP/);
	assert.throws(
		() => decodeFrame(`${JSON.stringify({ type: "message", text: overText })}\n`),
		/SIZE_CAP/,
	);
	// Over-cap garbage proves the size check runs before JSON parsing: the
	// rejection names the cap, not a syntax error.
	assert.throws(() => decodeFrame("z".repeat(SIZE_CAP + 1)), /SIZE_CAP/);
});

test("decode refuses frames that violate the schema", () => {
	assert.throws(() => decodeFrame("not json"), /malformed/);
	assert.throws(() => decodeFrame("[]"), /object/);
	assert.throws(() => decodeFrame('"text"'), /object/);
	assert.throws(() => decodeFrame('{"type":"nope"}'), /unknown frame type/);
	assert.throws(() => decodeFrame('{"type":"auth"}'), /token/);
	assert.throws(() => decodeFrame('{"type":"auth","token":""}'), /token/);
	assert.throws(() => decodeFrame('{"type":"message"}'), /text/);
	assert.throws(() => decodeFrame('{"type":"message","text":""}'), /text/);
	assert.throws(() => decodeFrame('{"type":"message","text":"ok","notice":"yes"}'), /notice/);
	// A retired frame field falls through the unknown-field drop: an older
	// sender's summary rides along harmlessly instead of refusing the frame.
	assert.deepEqual(decodeFrame('{"type":"message","text":"ok","summary":"legacy"}'), {
		type: "message",
		text: "ok",
	});
	assert.throws(() => decodeFrame('{"type":"message","text":"ok","from":"peer-a"}'), /from/);
	assert.throws(() => decodeFrame('{"type":"message","text":"ok","from":{}}'), /from/);
	assert.throws(() => decodeFrame('{"type":"message","text":"ok","from":{"id":""}}'), /from/);
	assert.throws(
		() => decodeFrame('{"type":"message","text":"ok","from":{"id":"a","title":7}}'),
		/from/,
	);
	assert.throws(() => decodeFrame('{"type":"ack"}'), /status/);
	assert.throws(() => decodeFrame('{"type":"ack","status":"maybe"}'), /status/);
	assert.throws(() => decodeFrame('{"type":"ack","status":"refused","reason":9}'), /reason/);
	assert.throws(() => decodeFrame('{"type":"subscribe-idle"}'), /requester/);
	assert.throws(() => decodeFrame('{"type":"subscribe-idle","requester":{}}'), /requester/);
	assert.throws(
		() => decodeFrame('{"type":"subscribe-idle","requester":{"id":"","sock":""}}'),
		/requester/,
	);
	assert.throws(() => decodeFrame('{"type":"subscribe-idle","requester":"peer-a"}'), /requester/);
});

test("BurstGuard admits the limit per target and refuses the next send", () => {
	const guard = new BurstGuard();
	for (let i = 0; i < BURST_LIMIT; i++) {
		assert.equal(guard.admit("t1", i * 1000), true);
	}
	assert.equal(
		guard.admit("t1", BURST_LIMIT * 1000),
		false,
		"the 11th send inside the window is refused",
	);
	assert.equal(guard.admit("t2", BURST_LIMIT * 1000), true, "a second target has its own window");
});

test("BurstGuard is a sliding window: admitted sends expire, refusals do not consume slots", () => {
	const guard = new BurstGuard();
	for (let i = 0; i < BURST_LIMIT; i++) {
		assert.equal(guard.admit("t1", i * 1000), true);
	}
	assert.equal(guard.admit("t1", 59_999), false, "all ten sends still inside the 60s window");
	assert.equal(guard.admit("t1", 60_000), true, "the oldest send slid out of the window");
});

test("BurstGuard defaults run on wall-clock time", () => {
	const guard = new BurstGuard();
	for (let i = 0; i < BURST_LIMIT; i++) {
		assert.equal(guard.admit("t1"), true);
	}
	assert.equal(guard.admit("t1"), false);
});
