/**
 * Effect service that owns the live throughput state for one Pi session.
 *
 * Every state transition is a `Ref` update inside the Effect runtime, so the
 * footer can read a consistent snapshot while provider events mutate it. The
 * hot path (`addDelta`, called once per streamed chunk) stays synchronous.
 */
import { Context, Duration, Effect, Layer, Ref } from "effect";

import {
	addStreamChars,
	emptyRateState,
	finalRate,
	liveRate,
	type RateState,
} from "./rate.ts";

export interface TpsReading {
	/** True while the agent is running (streaming or executing tools). */
	active: boolean;
	/** True while tokens are currently arriving. */
	streaming: boolean;
	/** Output tokens observed for the current / last response. */
	tokens: number;
	/** Milliseconds since the first token of the current response (or the whole response when idle). */
	elapsedMs: number;
	/** Current output tokens per second, when known. */
	tps: number | undefined;
}

export const IDLE_READING: TpsReading = Object.freeze({
	active: false,
	streaming: false,
	tokens: 0,
	elapsedMs: 0,
	tps: undefined,
});

interface MonitorState {
	runActive: boolean;
	responseActive: boolean;
	/** When the agent run started. */
	runStartedAt: number;
	/** When the current assistant response started. */
	responseStartedAt: number;
	/** When the first token of the current response arrived. */
	firstTokenAt: number | undefined;
	rate: RateState;
	/** Throughput of the last completed response. */
	lastRate: number | undefined;
	lastTokens: number;
	lastDurationMs: number | undefined;
}

const initialState = (): MonitorState => ({
	runActive: false,
	responseActive: false,
	runStartedAt: 0,
	responseStartedAt: 0,
	firstTokenAt: undefined,
	rate: emptyRateState(),
	lastRate: undefined,
	lastTokens: 0,
	lastDurationMs: undefined,
});

export interface TpsMonitorShape {
	readonly beginRun: Effect.Effect<void>;
	readonly endRun: Effect.Effect<void>;
	readonly beginResponse: Effect.Effect<void>;
	readonly addDelta: (chars: number, reportedTokens?: number) => Effect.Effect<void>;
	readonly endResponse: (actualTokens?: number, durationMs?: number) => Effect.Effect<void>;
	readonly read: Effect.Effect<TpsReading>;
}

export class TpsMonitor extends Context.Tag("pi-tps/TpsMonitor")<TpsMonitor, TpsMonitorShape>() {}

const defaultClock = (): number => performance.now();

/**
 * Build the service layer. `now` is injectable so tests can drive time
 * deterministically.
 */
export const makeTpsMonitorLive = (now: () => number = defaultClock) =>
	Layer.effect(
		TpsMonitor,
		Effect.gen(function* () {
			const state = yield* Ref.make<MonitorState>(initialState());

			const beginResponseAt = (at: number, current: MonitorState): MonitorState => ({
				...current,
				responseActive: true,
				responseStartedAt: at,
				firstTokenAt: undefined,
				rate: emptyRateState(),
				lastTokens: 0,
			});

			const monitor: TpsMonitorShape = {
				beginRun: Ref.update(state, (current) => ({
					...current,
					runActive: true,
					responseActive: false,
					runStartedAt: now(),
					responseStartedAt: 0,
					firstTokenAt: undefined,
					rate: emptyRateState(),
					lastRate: undefined,
					lastTokens: 0,
					lastDurationMs: undefined,
				})),

				endRun: Ref.update(state, (current) => ({
					...current,
					runActive: false,
					responseActive: false,
				})),

				beginResponse: Ref.update(state, (current) =>
					beginResponseAt(now(), current),
				),

				addDelta: (chars, reportedTokens) =>
					Ref.update(state, (current) => {
						if (!current.runActive) return current;
						const at = now();
						const started =
							current.responseActive
								? current
								: beginResponseAt(at, current);
						const firstTokenAt = started.firstTokenAt ?? at;
						const rate = addStreamChars(started.rate, chars, at, reportedTokens);
						return { ...started, firstTokenAt, rate };
					}),

				endResponse: (actualTokens, durationMs) =>
					Ref.update(state, (current) => {
						if (!current.responseActive) return current;
						const at = now();
						const tokens =
							actualTokens !== undefined && actualTokens > 0
								? actualTokens
								: current.rate.tokens;
						const start = current.firstTokenAt ?? current.responseStartedAt;
						const duration = durationMs ?? Math.max(0, at - start);
						return {
							...current,
							responseActive: false,
							rate: { ...current.rate, tokens },
							lastRate: finalRate(tokens, duration),
							lastTokens: tokens,
							lastDurationMs: duration,
						};
					}),

				read: Effect.map(Ref.get(state), (current): TpsReading => {
					if (!current.runActive) return IDLE_READING;
					const at = now();
					if (current.responseActive) {
						return {
							active: true,
							streaming: true,
							tokens: current.rate.tokens,
							elapsedMs: Math.max(0, at - (current.firstTokenAt ?? current.responseStartedAt)),
							tps: liveRate(current.rate, at, current.firstTokenAt),
						};
					}
					return {
						active: true,
						streaming: false,
						tokens: current.lastTokens,
						elapsedMs: current.lastDurationMs ?? 0,
						tps: current.lastRate,
					};
				}),
			};

			return monitor;
		}),
	);

export const TpsMonitorLive = makeTpsMonitorLive();

/**
 * Poll the monitor while a run is active and ask the TUI to repaint. Sleeping
 * instead of rendering on every delta keeps the terminal quiet and the rate
 * readable.
 */
export const refreshWhileActive = (
	onRefresh: () => void,
	activeInterval: Duration.DurationInput = Duration.millis(120),
	idleInterval: Duration.DurationInput = Duration.millis(500),
): Effect.Effect<void, never, TpsMonitor> =>
	Effect.gen(function* () {
		const monitor = yield* TpsMonitor;
		yield* Effect.forever(
			Effect.gen(function* () {
				const reading = yield* monitor.read;
				if (reading.active) {
					yield* Effect.sync(onRefresh);
					yield* Effect.sleep(activeInterval);
				} else {
					yield* Effect.sleep(idleInterval);
				}
			}),
		);
	});
