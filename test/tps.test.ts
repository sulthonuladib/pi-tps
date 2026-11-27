import { describe, expect, test } from "bun:test";
import { Effect } from "effect";

import { makeTpsMonitorLive, TpsMonitor, type TpsMonitorShape } from "../src/tps.ts";

function harness(options: { displayIntervalMs?: number } = {}) {
	let now = 0;
	const layer = makeTpsMonitorLive(() => now, options);
	const run = <A>(effect: Effect.Effect<A, never, TpsMonitor>): A =>
		Effect.runSync(Effect.provide(effect, layer));
	const withMonitor = <A>(use: (monitor: TpsMonitorShape) => Effect.Effect<A>): A =>
		run(Effect.flatMap(TpsMonitor, use));
	return {
		advance: (ms: number) => {
			now += ms;
		},
		withMonitor,
	};
}

describe("TpsMonitor", () => {
	test("starts idle", () => {
		const h = harness();
		const reading = h.withMonitor((m) => m.read);
		expect(reading.phase).toBe("idle");
		expect(reading.active).toBe(false);
		expect(reading.tps).toBeUndefined();
	});

	test("waits for the first token in the pending phase", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				h.advance(200);
				yield* m.beginRequest;
				h.advance(50);
				yield* m.beginResponse;
				h.advance(1_500);
				const waiting = yield* m.read;
				yield* m.addDelta(40);
				const streaming = yield* m.read;
				return { waiting, streaming };
			}),
		);

		expect(readings.waiting.phase).toBe("pending");
		expect(readings.waiting.lastTps).toBeUndefined(); // first wait of the session
		expect(readings.waiting.active).toBe(true);
		// Counted from the request going out, not from the stream opening.
		expect(readings.waiting.waitMs).toBe(1_550);
		expect(readings.waiting.tps).toBeUndefined();

		expect(readings.streaming.phase).toBe("live");
		expect(readings.streaming.waitMs).toBeUndefined();
		expect(readings.streaming.tokens).toBe(10);
	});

	test("tracks the live rate from streamed characters", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				h.advance(100);
				yield* m.beginResponse;
				yield* m.addDelta(40);

				h.advance(500);
				const midway = yield* m.read;

				h.advance(500);
				yield* m.addDelta(40);
				const later = yield* m.read;

				return { midway, later };
			}),
		);

		// 10 tokens over the first 0.5s of the window, then 20 over 1s.
		expect(readings.midway.tps).toBeCloseTo(20);
		expect(readings.later.tokens).toBe(20);
		expect(readings.later.tps).toBeCloseTo(20);
	});

	test("holds the presented rate between display steps", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginResponse;
				yield* m.addDelta(40);
				h.advance(400);
				const shown = yield* m.read;
				// A burst inside the same step must not move the number.
				h.advance(300);
				yield* m.addDelta(4_000);
				const held = yield* m.read;
				// Cross the step boundary and it does move.
				h.advance(1_000);
				const stepped = yield* m.read;
				return { shown, held, stepped };
			}),
		);

		expect(readings.shown.tps).toBeDefined();
		expect(readings.held.tps).toBe(readings.shown.tps);
		expect(readings.stepped.tps).not.toBe(readings.shown.tps);
	});

	test("closes one bucket per 500ms, including empty ones", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginResponse;
				yield* m.addDelta(400); // 100 tokens at the first token
				h.advance(500);
				const first = yield* m.read;
				h.advance(500);
				const second = yield* m.read;
				return { first, second };
			}),
		);

		expect(readings.first.history).toHaveLength(1);
		expect(readings.first.history[0]).toBeCloseTo(200);
		// No tokens arrived in the second bucket: it still closes, at zero.
		expect(readings.second.history).toHaveLength(2);
		expect(readings.second.history[1]).toBe(0);
		expect(readings.second.partial).toBe(0);
		expect(readings.second.spark).toBe("█▁▁");
	});

	test("keeps the scale monotone so old bars never shrink", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginResponse;
				// A fast first bucket, then a much slower one.
				yield* m.addDelta(2_000); // 500 tokens
				h.advance(500);
				const fast = yield* m.read;
				h.advance(500);
				yield* m.addDelta(200); // 50 tokens in the second bucket
				h.advance(500);
				const slow = yield* m.read;
				return { fast, slow };
			}),
		);

		expect(readings.fast.spark).toBe("█▁");
		// 100 tok/s against the 1000 scale is nearly flat, not a full bar: the
		// scale did not drop back down to the newest bucket.
		expect(readings.slow.history[1]).toBeCloseTo(100);
		expect(readings.slow.spark![1]).toBe("▂");
	});

	test("caps the strip at eight columns", () => {
		const h = harness();
		const reading = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginResponse;
				for (let i = 0; i < 12; i++) {
					yield* m.addDelta(40);
					h.advance(500);
					yield* m.read;
				}
				return yield* m.read;
			}),
		);
		expect(reading.history).toHaveLength(8);
		// Eight columns total: the open bucket takes the last slot.
		expect(reading.spark).toHaveLength(8);
		expect(reading.partial).toBeDefined();
	});

	test("reconciles with provider usage and freezes on the response's end", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				h.advance(200);
				yield* m.beginRequest;
				h.advance(500);
				yield* m.beginResponse;
				h.advance(700);
				yield* m.addDelta(400);
				h.advance(500);
				yield* m.read;
				yield* m.endResponse(25, 2_000);
				const done = yield* m.read;
				yield* m.endRun;
				const settled = yield* m.read;
				return { done, settled };
			}),
		);

		expect(readings.done.phase).toBe("last");
		expect(readings.done.active).toBe(true);
		// 25 tokens over the 800ms of streaming, not the 2s from the request:
		// the settled average excludes time-to-first-token, like the live number.
		expect(readings.done.tps).toBeCloseTo(31.25);
		// 1.2s from the request going out, not the 700ms from the stream opening.
		expect(readings.done.ttftMs).toBe(1_200);
		expect(readings.done.history).toHaveLength(1);
		// No open bucket in a finished response.
		expect(readings.done.partial).toBeUndefined();

		// Settled keeps the last readout instead of disappearing, so two turns can
		// be compared; it simply stops being refreshed.
		expect(readings.settled.phase).toBe("last");
		expect(readings.settled.active).toBe(false);
		expect(readings.settled.tps).toBeCloseTo(31.25);
	});

	test("resets the strip and the TTFT for the next response in the same run", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginResponse;
				yield* m.addDelta(400);
				h.advance(1_000);
				yield* m.read;
				yield* m.endResponse(100, 1_000);

				// Tool result came back; the next assistant response starts.
				h.advance(500);
				yield* m.beginResponse;
				const fresh = yield* m.read;
				return fresh;
			}),
		);

		expect(readings.phase).toBe("pending");
		expect(readings.history).toEqual([]);
		expect(readings.spark).toBeUndefined();
		expect(readings.ttftMs).toBeUndefined();
	});

	test("ignores deltas outside an agent run", () => {
		const h = harness();
		const reading = h.withMonitor((m) => m.addDelta(400).pipe(Effect.zipRight(m.read)));
		expect(reading.active).toBe(false);
		expect(reading.tokens).toBe(0);
	});
});

	test("stops counting the wait when a request ends without a stream", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginRequest;
				h.advance(900);
				// Provider error or abort: the request ends, no stream ever opened.
				yield* m.endResponse(0, 0);
				h.advance(4_500);
				const duringTools = yield* m.read;
				yield* m.endRun;
				const settled = yield* m.read;
				return { duringTools, settled };
			}),
		);

		// Pending must not leak into the tool phase and keep counting.
		expect(readings.duringTools.phase).not.toBe("pending");
		expect(readings.duringTools.waitMs).toBeUndefined();
		expect(readings.settled.phase).toBe("idle");
	});

	test("settles with no rate when the response produced no tokens", () => {
		const h = harness();
		const reading = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginRequest;
				yield* m.beginResponse;
				h.advance(500);
				// A response that produced no tokens: nothing to report a rate from.
				yield* m.endResponse(0, 0);
				return yield* m.read;
			}),
		);
		expect(reading.phase).toBe("last");
		expect(reading.tps).toBeUndefined();
	});

	test("falls back to the stream when no request event was seen", () => {
		const h = harness();
		const reading = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginResponse;
				h.advance(300);
				yield* m.addDelta(40);
				h.advance(500);
				// The host reports 1100ms from a request we never saw start. Subtracting our
				// stream-relative 300ms TTFT would give 800ms (12.5 tok/s), and using the
				// span as-is gives 1100ms (9.1 tok/s). Both include the unobserved wait, so
				// the locally measured 500ms stream wins.
				yield* m.endResponse(10, 1_100);
				return yield* m.read;
			}),
		);
		expect(reading.ttftMs).toBe(300);
		// 10 tokens over the 500ms we watched stream, not 800ms.
		expect(reading.tps).toBeCloseTo(20);
	});

	test("counts the wait from the request, before the stream opens", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				h.advance(300);
				yield* m.beginRequest;
				h.advance(1_200);
				const waiting = yield* m.read;
				yield* m.beginResponse;
				yield* m.addDelta(40);
				const streaming = yield* m.read;
				return { waiting, streaming };
			}),
		);

		// No message_start yet: this is the wait the user actually experiences.
		expect(readings.waiting.phase).toBe("pending");
		expect(readings.waiting.lastTps).toBeUndefined(); // first wait of the session
		expect(readings.waiting.waitMs).toBe(1_200);
		expect(readings.streaming.phase).toBe("live");
	});

	test("a response with nothing to measure keeps the previous readout", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginRequest;
				yield* m.beginResponse;
				yield* m.addDelta(400);
				h.advance(1_000);
				yield* m.endResponse(100, 1_000); // settled at 100 tok/s
				const good = yield* m.read;

				// A second request that produces no tokens and no usable usage.
				h.advance(1_000);
				yield* m.beginRequest;
				yield* m.beginResponse;
				h.advance(500);
				yield* m.endResponse(0, 0);
				const empty = yield* m.read;
				return { good, empty };
			}),
		);

		expect(readings.good.tps).toBeCloseTo(100);
		// Not blanked, and not a stale rate glued to a zero-token body.
		expect(readings.empty.phase).toBe("last");
		expect(readings.empty.tps).toBeCloseTo(100);
		expect(readings.empty.tokens).toBe(100);
		expect(readings.empty.elapsedMs).toBe(1_000);
	});

	test("keeps the previous rate across runs so the wait is never blank", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginRequest;
				yield* m.beginResponse;
				yield* m.addDelta(400);
				h.advance(1_000);
				yield* m.endResponse(100, 1_000);
				h.advance(1_000);
				yield* m.endRun;
				const settled = yield* m.read;

				// Next turn: the request is out, no token yet.
				h.advance(1_000);
				yield* m.beginRun;
				yield* m.beginRequest;
				h.advance(2_000);
				const waiting = yield* m.read;
				return { settled, waiting };
			}),
		);

		expect(readings.settled.phase).toBe("last");
		expect(readings.waiting.phase).toBe("pending");
		expect(readings.waiting.tps).toBeUndefined();
		expect(readings.waiting.lastTps).toBeCloseTo(100);
		expect(readings.waiting.waitMs).toBe(2_000);
	});

	test("carries the seed between responses inside one run", () => {
		const h = harness();
		const reading = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginRequest;
				yield* m.beginResponse;
				yield* m.addDelta(400); // 100 tokens
				h.advance(500);
				yield* m.read;
				yield* m.endResponse(100, 500); // settled at 200 tok/s

				// Tool result returned; the next response in the same run.
				h.advance(1_000);
				yield* m.beginRequest;
				h.advance(100);
				yield* m.beginResponse;
				h.advance(100);
				yield* m.addDelta(40); // 10 tokens in 0.1s
				return yield* m.read;
			}),
		);
		// 40 tok/s (250ms clamp) against the 200 step the previous response seeded.
		expect(reading.spark).toBe("▂");
	});

	test("seeds each response's scale from the previous settled rate", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginRequest;
				yield* m.beginResponse;
				yield* m.addDelta(400); // 100 tokens
				h.advance(500);
				yield* m.read;
				yield* m.endResponse(100, 1_500);
				yield* m.endRun;

				// Second run, settled at 100 tokens over 1.5s: the first bar of the next
				// response is scaled from that, not from the 20 tok/s floor.
				h.advance(1_000);
				yield* m.beginRun;
				yield* m.beginRequest;
				h.advance(400);
				yield* m.beginResponse;
				h.advance(100);
				yield* m.addDelta(40);
				return yield* m.read;
			}),
		);

		// 10 tokens in 0.1s is clamped to the 250ms floor, so 40 tok/s. The seed is the
		// previous 66.7 tok/s settled rate, snapped to the 80 step, so 40/80 is level 4.
		// On the 20 floor this would have been a full bar ("█").
		expect(readings.spark).toBe("▅");
});
