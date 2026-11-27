import { describe, expect, test } from "bun:test";
import { Effect } from "effect";

import { makeTpsMonitorLive, TpsMonitor, type TpsMonitorShape } from "../src/tps.ts";

function harness() {
	let now = 0;
	const layer = makeTpsMonitorLive(() => now);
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
		expect(reading.active).toBe(false);
		expect(reading.tps).toBeUndefined();
	});

	test("only becomes active inside a run", () => {
		const h = harness();
		const reading = h.withMonitor((m) => m.beginRun.pipe(Effect.zipRight(m.read)));
		expect(reading.active).toBe(true);
		expect(reading.streaming).toBe(false);
	});

	test("tracks the live rate from streamed characters", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				h.advance(100);
				yield* m.beginResponse;
				const empty = yield* m.read;

				// 40 chars ~= 10 tokens, first token at t=100.
				yield* m.addDelta(40);
				const first = yield* m.read;

				h.advance(500);
				const midway = yield* m.read;

				// 40 more chars ~= 10 more tokens, one second after the first.
				h.advance(500);
				yield* m.addDelta(40);
				const later = yield* m.read;

				return { empty, first, midway, later };
			}),
		);

		expect(readings.empty.streaming).toBe(true);
		expect(readings.empty.tokens).toBe(0);
		expect(readings.empty.tps).toBeUndefined();

		expect(readings.first.tokens).toBe(10);
		expect(readings.midway.tps).toBeCloseTo(20);
		expect(readings.later.tokens).toBe(20);
		expect(readings.later.tps).toBeCloseTo(20);
	});

	test("reconciles with provider usage when the response ends", () => {
		const h = harness();
		const readings = h.withMonitor((m) =>
			Effect.gen(function* () {
				yield* m.beginRun;
				yield* m.beginResponse;
				yield* m.addDelta(40);
				h.advance(1_000);
				yield* m.endResponse(25, 2_000);
				const done = yield* m.read;
				yield* m.endRun;
				const ended = yield* m.read;
				return { done, ended };
			}),
		);

		expect(readings.done.streaming).toBe(false);
		expect(readings.done.tokens).toBe(25);
		expect(readings.done.tps).toBeCloseTo(12.5);
		expect(readings.ended.active).toBe(false);
	});

	test("ignores deltas outside an agent run", () => {
		const h = harness();
		const reading = h.withMonitor((m) =>
			m.addDelta(400).pipe(Effect.zipRight(m.read)),
		);
		expect(reading.active).toBe(false);
		expect(reading.tokens).toBe(0);
	});
});
