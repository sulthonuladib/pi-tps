/**
 * Effect service that owns the live throughput state for one Pi session.
 *
 * Agent events (run, response, deltas, finish) change what is measured; each is a
 * `Ref` update, so the footer always reads one consistent snapshot. The hot path
 * (`addDelta`, once per streamed chunk) stays synchronous.
 *
 * The monitor is also where the *presentation* cadence lives: the footer is
 * rendered on every streamed chunk, so a value recomputed per render would
 * twitch. `read` therefore advances the held number and the sparkline buckets
 * and hands the footer one consistent series.
 */
import { Context, Duration, Effect, Layer, Ref } from "effect";

import {
	addStreamChars,
	advanceDisplay,
	advanceSpark,
	emptyRateState,
	emptySpark,
	finalRate,
	liveRate,
	partialBucketRate,
	RATE_DISPLAY_INTERVAL_MS,
	RATE_DISPLAY_SMOOTHING,
	sparkGlyphs,
	sparkScale,
	type DisplayState,
	type RateState,
	type SparkState,
} from "./rate.ts";

/** What the readout is showing right now. */
export type TpsPhase = "idle" | "pending" | "live" | "last";

export interface TpsReading {
	phase: TpsPhase;
	/** True while the agent is running (streaming or executing tools). */
	active: boolean;
	/** Output tokens observed for the current / last response. */
	tokens: number;
	/** Milliseconds of streamed output, excluding time-to-first-token. */
	elapsedMs: number;
	/** Current output tokens per second, when known. */
	tps: number | undefined;
	/** Settled rate of the previous response, shown while this one has none yet. */
	lastTps: number | undefined;
	/** Rates of closed 500ms buckets, oldest first, at most 8. */
	history: readonly number[];
	/** Rate of the bucket still filling; absent once the response has finished. */
	partial: number | undefined;
	/** Rendered sparkline for `history` + `partial`. */
	spark: string | undefined;
	/** Frozen time-to-first-token of the last finished response. */
	ttftMs: number | undefined;
	/** Time waited so far for the first token, while pending. */
	waitMs: number | undefined;
}

const EMPTY_READING: TpsReading = {
	phase: "idle",
	active: false,
	tokens: 0,
	elapsedMs: 0,
	tps: undefined,
	lastTps: undefined,
	history: [],
	partial: undefined,
	spark: undefined,
	ttftMs: undefined,
	waitMs: undefined,
};

export const IDLE_READING: TpsReading = Object.freeze({ ...EMPTY_READING });

/** Build a reading from the empty one, so a new field is added in one place. */
const reading = (over: Partial<TpsReading> & { phase: TpsPhase }): TpsReading => ({
	...EMPTY_READING,
	...over,
});

interface MonitorState {
	runActive: boolean;
	responseActive: boolean;
	/** When the agent run started. */
	runStartedAt: number;
	/** When the current assistant response started (provider stream's `start`). */
	responseStartedAt: number;
	/** When the provider request went out. The honest anchor for time-to-first-token. */
	requestStartedAt: number | undefined;
	/** When the first token of the current response arrived. */
	firstTokenAt: number | undefined;
	rate: RateState;
	spark: SparkState;
	/** Scale seed: the previous response's settled rate, snapped up the ladder. */
	sparkSeed: number | undefined;
	/** Throughput of the last completed response. */
	lastRate: number | undefined;
	lastTokens: number;
	lastDurationMs: number | undefined;
	lastTtftMs: number | undefined;
	/** Rate currently presented to the footer, held between display steps. */
	display: DisplayState | undefined;
}

const initialState = (): MonitorState => ({
	runActive: false,
	responseActive: false,
	runStartedAt: 0,
	responseStartedAt: 0,
	requestStartedAt: undefined,
	firstTokenAt: undefined,
	rate: emptyRateState(),
	spark: emptySpark(),
	sparkSeed: undefined,
	lastRate: undefined,
	lastTokens: 0,
	lastDurationMs: undefined,
	lastTtftMs: undefined,
	display: undefined,
});

export interface TpsMonitorShape {
	readonly beginRun: Effect.Effect<void>;
	readonly endRun: Effect.Effect<void>;
	/** A provider request is about to be sent; starts the wait clock. */
	readonly beginRequest: Effect.Effect<void>;
	readonly beginResponse: Effect.Effect<void>;
	readonly addDelta: (chars: number, reportedTokens?: number) => Effect.Effect<void>;
	readonly endResponse: (actualTokens?: number, durationMs?: number) => Effect.Effect<void>;
	readonly read: Effect.Effect<TpsReading>;
}

export class TpsMonitor extends Context.Tag("pi-tps/TpsMonitor")<TpsMonitor, TpsMonitorShape>() {}

const defaultClock = (): number => performance.now();

export interface TpsMonitorOptions {
	/** How often the presented rate is allowed to change. */
	displayIntervalMs?: number;
	/** Weight of each new measurement, 0–1. Lower is steadier. */
	smoothing?: number;
}

/** Render a sparkline from closed buckets plus the bucket still filling. */
const renderSpark = (history: readonly number[], partial: number | undefined, scale: number) =>
	sparkGlyphs(partial === undefined ? history : [...history, partial], scale);

/**
 * Build the service layer. `now` is injectable so tests can drive time
 * deterministically.
 */
export const makeTpsMonitorLive = (
	now: () => number = defaultClock,
	options: TpsMonitorOptions = {},
) =>
	Layer.effect(
		TpsMonitor,
		Effect.gen(function* () {
			const state = yield* Ref.make<MonitorState>(initialState());
			const displayIntervalMs = options.displayIntervalMs ?? RATE_DISPLAY_INTERVAL_MS;
			const smoothing = options.smoothing ?? RATE_DISPLAY_SMOOTHING;

			/**
			 * Reading while no token has arrived yet: the clock, plus the previous
			 * response's settled rate so the number does not turn into dots.
			 */
			const pendingReading = (waitMs: number, lastTps: number | undefined): TpsReading =>
				reading({ phase: "pending", active: true, waitMs: Math.max(0, waitMs), lastTps });

			const beginResponseAt = (at: number, current: MonitorState): MonitorState => ({
				...current,
				responseActive: true,
				responseStartedAt: at,
				firstTokenAt: undefined,
				rate: emptyRateState(),
				spark: emptySpark(),
				// A new response inherits the scale of the previous one, so only the
				// first response of a run has to ramp the strip.
				sparkSeed: current.sparkSeed ?? current.lastRate,
				// `lastTokens` and friends describe the *previous* response and stay put:
				// a new response that produces nothing must not blank them.
				display: undefined,
			});

			const monitor: TpsMonitorShape = {
				beginRun: Ref.update(state, (current) => ({
					...current,
					runActive: true,
					responseActive: false,
					runStartedAt: now(),
					responseStartedAt: 0,
					requestStartedAt: undefined,
					firstTokenAt: undefined,
					rate: emptyRateState(),
					spark: emptySpark(),
					// A new run keeps the previous turn's settled rate (lastRate and friends are
					// not reset): it seeds this response's first bar and it is what the readout
					// falls back to while the new request waits, instead of showing dots.
					sparkSeed: current.sparkSeed,
					display: undefined,
				})),

				endRun: Ref.update(state, (current) => ({
					...current,
					runActive: false,
					responseActive: false,
				})),

				beginRequest: Ref.update(state, (current) => ({
					...current,
					requestStartedAt: now(),
				})),

				beginResponse: Ref.update(state, (current) => beginResponseAt(now(), current)),

				addDelta: (chars, reportedTokens) =>
					Ref.update(state, (current) => {
						if (!current.runActive) return current;
						const at = now();
						const started = current.responseActive
							? current
							: beginResponseAt(at, current);
						const firstTokenAt = started.firstTokenAt ?? at;
						const rate = addStreamChars(started.rate, chars, at, reportedTokens);
						return { ...started, firstTokenAt, rate };
					}),

				endResponse: (actualTokens, durationMs) =>
					Ref.update(state, (current) => {
						// The request is over even when no stream ever opened (error, abort):
						// leaving the clock set would keep the readout counting a wait that ended.
						// The one way this can hide a wait is out-of-order delivery, where a late
						// `endResponse` from a failed attempt lands after a retry has already sent
						// its request: the retry then counts from its stream start instead.
						if (!current.responseActive) {
							return current.requestStartedAt === undefined
								? current
								: { ...current, requestStartedAt: undefined };
						}
						const at = now();
						const tokens =
							actualTokens !== undefined && actualTokens > 0
								? actualTokens
								: current.rate.tokens;
						const start = current.firstTokenAt ?? current.responseStartedAt;
						const requestAt = current.requestStartedAt ?? current.responseStartedAt;
						const ttft =
							current.firstTokenAt !== undefined
								? Math.max(0, current.firstTokenAt - requestAt)
								: undefined;
						// One definition of "how long the tokens took": the streamed part only.
						// The host measures `durationMs` from the request, so it includes
						// time-to-first-token, which the live number excludes; subtracting it
						// keeps the settled rate the same quantity as the live one. When the host's span
						// says nothing (absent, or not longer than the first-token wait), the
						// locally measured streamed span is already TTFT-free.
						const streamed = Math.max(0, at - start);
						// The host's span is only usable if we observed the request that started
						// it: without `before_provider_request` both the span and our own TTFT
						// may include an unobserved pre-stream wait, so the streamed span below
						// is the safer measure.
						const fromHost =
							durationMs === undefined ||
							current.requestStartedAt === undefined ||
							ttft === undefined
								? undefined
								: durationMs - ttft;
						const duration =
							fromHost !== undefined && fromHost > 0 ? fromHost : streamed;
						const settled = finalRate(tokens, duration);
						// A response with nothing to measure must not wipe the readout: the
						// previous turn's number is still the last thing that happened, and it
						// is what the next wait falls back to. Its body (tokens, duration,
						// TTFT) has to be kept with it or the readout pairs an old rate with a
						// zero-token body.
						const keep = settled === undefined;
						return {
							...current,
							responseActive: false,
							rate: { ...current.rate, tokens },
							lastRate: settled ?? current.lastRate,
							lastTokens: keep ? current.lastTokens : tokens,
							lastDurationMs: keep ? current.lastDurationMs : duration,
							lastTtftMs: keep ? current.lastTtftMs : ttft,
							requestStartedAt: undefined,
							// The next response seeds from this one's settled rate.
							sparkSeed: settled ?? current.sparkSeed,
							// Buckets and scale stay frozen for the "last" readout.
							display: undefined,
						};
					}),

				// Reading advances the presented value and the sparkline. Both cadences
				// live here because the footer renders on every streamed chunk.
				read: Ref.modify(state, (current): [TpsReading, MonitorState] => {
					const at = now();
					const finished = (): TpsReading => {
						const scale = sparkScale(current.spark, current.sparkSeed);
						return reading({
							phase: "last",
							active: current.runActive,
							tokens: current.lastTokens,
							elapsedMs: current.lastDurationMs ?? 0,
							tps: current.lastRate,
							lastTps: current.lastRate,
							history: current.spark.buckets,
							spark: current.spark.buckets.length
								? renderSpark(current.spark.buckets, undefined, scale)
								: undefined,
							ttftMs: current.lastTtftMs,
						});
					};

					if (!current.runActive) {
						if (current.lastRate === undefined) return [IDLE_READING, current];
						return [finished(), current];
					}

					// Pending starts when the request goes out, not when the stream opens:
					// the wait the user experiences happens before `message_start`.
					if (!current.responseActive) {
						if (current.requestStartedAt === undefined) return [finished(), current];
						return [
							pendingReading(at - current.requestStartedAt, current.lastRate),
							current,
						];
					}

					// Stream open, first token not in yet.
					if (current.firstTokenAt === undefined) {
						const from = current.requestStartedAt ?? current.responseStartedAt;
						return [pendingReading(at - from, current.lastRate), current];
					}

					const elapsedMs = Math.max(0, at - current.firstTokenAt);
					const tokens = current.rate.tokens;
					const spark = advanceSpark(current.spark, tokens, elapsedMs);
					const display = advanceDisplay(
						current.display,
						liveRate(current.rate, at, current.firstTokenAt),
						elapsedMs,
						displayIntervalMs,
						smoothing,
					);
					const partial = partialBucketRate(spark, tokens, elapsedMs);
					const scale = sparkScale(spark, current.sparkSeed);
					const next: MonitorState = {
						...current,
						spark,
						display,
					};
					return [
						reading({
							phase: "live",
							active: true,
							tokens,
							elapsedMs,
							tps: display?.rate,
							lastTps: current.lastRate,
							history: spark.buckets,
							partial,
							spark: renderSpark(spark.buckets, partial, scale),
						}),
						spark === current.spark && display === current.display ? current : next,
					];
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
