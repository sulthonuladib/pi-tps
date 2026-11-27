/**
 * Pure throughput math for the footer readout.
 *
 * Providers do not reliably report output-token usage while a response is
 * streaming (Anthropic, for example, only sends the final count in its last
 * `message_delta`). We therefore estimate tokens from the characters that
 * arrive in the stream, using the same 4-characters-per-token heuristic that
 * Pi uses for compaction, and reconcile against provider usage at the end of
 * the response.
 */

/** Sliding window used for the live rate. */
export const RATE_WINDOW_MS = 2_000;

/**
 * How often the *displayed* rate is allowed to change.
 *
 * The terminal repaints on every streamed chunk, so a value recomputed on each
 * render twitches many times per second. Stepped instead, the readout advances
 * once per interval.
 */
export const RATE_DISPLAY_INTERVAL_MS = 1_000;

/** Weight of each new measurement; 0.5 is steady without feeling laggy. */
export const RATE_DISPLAY_SMOOTHING = 0.5;

/** Smoothing below this would hold the number still rather than smooth it. */
export const RATE_DISPLAY_SMOOTHING_MIN = 0.05;

/** Below this span a rate is too noisy to be meaningful; fall back to the response average. */
export const RATE_WINDOW_MIN_MS = 250;

/** Do not store more than one sample per this interval, so the window stays small. */
export const RATE_SAMPLE_INTERVAL_MS = 50;

/** Hard cap on retained samples (a busy stream can emit hundreds of deltas per second). */
export const MAX_RATE_SAMPLES = 512;

export interface RateSample {
	/** Monotonic timestamp in milliseconds. */
	at: number;
	/** Tokens observed up to and including this sample. */
	tokens: number;
}

export interface RateState {
	/** Raw characters received from the provider stream. */
	chars: number;
	/** Estimated output tokens so far. */
	tokens: number;
	/** Sliding samples, ordered by timestamp. */
	samples: readonly RateSample[];
}

export function emptyRateState(): RateState {
	return { chars: 0, tokens: 0, samples: [] };
}

/** Pi's compaction heuristic, applied per response. */
export function estimateTokens(chars: number): number {
	if (chars <= 0) return 0;
	return Math.ceil(chars / 4);
}

function pushSample(samples: readonly RateSample[], sample: RateSample): readonly RateSample[] {
	const last = samples[samples.length - 1];
	let next: readonly RateSample[];
	if (last && sample.at - last.at < RATE_SAMPLE_INTERVAL_MS) {
		// Keep the densest recent value but do not grow the array for every delta.
		next = [...samples.slice(0, -1), sample];
	} else {
		next = [...samples, sample];
	}
	if (next.length <= MAX_RATE_SAMPLES) return next;

	// Trim everything before the last sample that is already outside the window,
	// keeping that sample as the base for the sliding rate.
	const cutoff = sample.at - RATE_WINDOW_MS;
	let keepFrom = 0;
	while (keepFrom < next.length - 1 && next[keepFrom + 1]!.at <= cutoff) keepFrom++;
	return next.slice(keepFrom);
}

/**
 * Record streamed characters and/or a provider-reported output-token count.
 * The larger of the estimate and the provider count wins, so late usage
 * updates never make the readout jump backwards.
 */
export function addStreamChars(
	state: RateState,
	chars: number,
	at: number,
	reportedTokens?: number,
): RateState {
	const nextChars = state.chars + Math.max(0, chars);
	const tokens = Math.max(estimateTokens(nextChars), reportedTokens ?? 0);
	if (nextChars === state.chars && tokens === state.tokens) return state;

	const samples =
		tokens === state.tokens ? state.samples : pushSample(state.samples, { at, tokens });

	return { chars: nextChars, tokens, samples };
}

/**
 * Tokens per second over the trailing window.
 *
 * `firstTokenAt` anchors the measurement at the first streamed token so the
 * time-to-first-token wait does not drag the number down.
 */
export function liveRate(state: RateState, at: number, firstTokenAt?: number): number | undefined {
	if (state.tokens <= 0) return undefined;

	const start = firstTokenAt ?? state.samples[0]?.at ?? at;
	const cutoff = at - RATE_WINDOW_MS;
	let base: RateSample = { at: start, tokens: 0 };
	for (const sample of state.samples) {
		if (sample.at <= cutoff) base = sample;
		else break;
	}

	const span = at - base.at;
	if (span < RATE_WINDOW_MIN_MS) {
		const total = at - start;
		if (total <= 0) return 0;
		return (state.tokens / total) * 1000;
	}

	const deltaTokens = state.tokens - base.tokens;
	if (deltaTokens <= 0) return 0;
	return (deltaTokens / span) * 1000;
}

/** The rate currently on screen, plus when it was measured. */
export interface DisplayState {
	/** Response elapsed time (ms) at which `rate` was taken. */
	at: number;
	rate: number | undefined;
}

/**
 * Exponential smoothing toward `next`, used to soften step-to-step jumps.
 *
 * The factor is clamped into `[RATE_DISPLAY_SMOOTHING_MIN, 1]`: a weight of 0
 * would keep the first measurement forever, which reads as a frozen readout
 * rather than a smooth one.
 */
export function smoothRate(
	previous: number | undefined,
	next: number | undefined,
	factor: number,
): number | undefined {
	if (next === undefined || !Number.isFinite(next)) return previous;
	if (previous === undefined || !Number.isFinite(previous)) return next;
	const clamped = Math.min(1, Math.max(RATE_DISPLAY_SMOOTHING_MIN, factor));
	return previous + (next - previous) * clamped;
}

/**
 * Take the next presented value, at most once per `intervalMs`.
 *
 * `elapsedMs` is measured from the first token, the same anchor the live rate
 * uses. Until the measurement has any substance the previous value is kept, so
 * the footer shows its `…` placeholder rather than a meaningless 0.
 */
export function advanceDisplay(
	previous: DisplayState | undefined,
	raw: number | undefined,
	elapsedMs: number,
	intervalMs: number = RATE_DISPLAY_INTERVAL_MS,
	smoothing: number = RATE_DISPLAY_SMOOTHING,
): DisplayState | undefined {
	if (raw === undefined || !Number.isFinite(raw)) return previous;
	if (elapsedMs < RATE_WINDOW_MIN_MS) return previous;
	if (previous && elapsedMs - previous.at < Math.max(1, intervalMs)) return previous;
	return { at: elapsedMs, rate: smoothRate(previous?.rate, raw, smoothing) };
}

/** Throughput of a completed response, from authoritative provider usage when available. */
export function finalRate(tokens: number, durationMs: number): number | undefined {
	if (tokens <= 0 || durationMs <= 0) return undefined;
	return (tokens / durationMs) * 1000;
}

/**
 * Compact formatting: one decimal below 100, whole numbers above.
 *
 * The switch happens where the *rounded* value reaches 100, so `99.96` renders
 * `100` rather than `100.0`, which would be the only five-column number and would
 * move the segment's left edge.
 */
export function formatRate(rate: number | undefined): string {
	if (rate === undefined || !Number.isFinite(rate) || rate < 0) return "0.0";
	const tenths = Math.round(rate * 10) / 10;
	return tenths >= 100 ? Math.round(rate).toFixed(0) : tenths.toFixed(1);
}

/**
 * Sparkline of raw per-bucket throughput.
 *
 * Deliberately decoupled from the presented number: the number is a 2s window
 * stepped once a second and smoothed (readable), the strip is raw 500ms buckets
 * with no smoothing at all (faithful). A picture of a smoothed value would hide
 * exactly the stalls the strip exists to show.
 */
export const SPARK_COLUMNS = 8;
export const SPARK_BUCKET_MS = 500;
export const SPARK_GLYPHS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
export const SPARK_SCALE_FLOOR = 20;

/**
 * Absolute, quantized scale ladder. A per-window min/max scale would move on
 * every step, so old bars would grow and shrink for no reason; a monotone
 * ladder step keeps the picture still until the peak genuinely crosses a step.
 */
export const SPARK_SCALE_LADDER = [
	20, 25, 30, 40, 50, 60, 80, 100, 125, 150, 200, 250, 300, 400, 500, 600, 750, 1000, 1250, 1500,
	2000,
] as const;

export interface SparkState {
	/** Rates of closed buckets, oldest first, at most `SPARK_COLUMNS`. */
	buckets: readonly number[];
	/** Index of the bucket currently filling, counted from the first token. */
	openIndex: number;
	/** Token count when the open bucket started. */
	openStartTokens: number;
	/** Highest closed-bucket rate seen in this response. */
	peak: number;
}

export function emptySpark(): SparkState {
	return { buckets: [], openIndex: 0, openStartTokens: 0, peak: 0 };
}

/** Smallest ladder step at or above `rate`. */
export function scaleStep(rate: number): number {
	for (const step of SPARK_SCALE_LADDER) {
		if (rate <= step) return step;
	}
	return Math.ceil(rate / 500) * 500;
}

/**
 * Close every bucket that has elapsed, attributing tokens that arrived since the
 * previous close to the earliest unclosed bucket (so a burst is not smeared into
 * buckets in which it did not happen). Empty buckets close as 0 and render as
 * `▁`: a stall is information.
 */
export function advanceSpark(spark: SparkState, tokens: number, elapsedMs: number): SparkState {
	const index = Math.floor(Math.max(0, elapsedMs) / SPARK_BUCKET_MS);
	if (index <= spark.openIndex) return spark;

	// A gap longer than the strip means the tokens cannot be attributed to the
	// buckets they were produced in; restart rather than invent history.
	if (index - spark.openIndex > SPARK_COLUMNS) {
		return { ...spark, buckets: [], openIndex: index };
	}

	let buckets = [...spark.buckets];
	let openStart = spark.openStartTokens;
	let peak = spark.peak;
	for (let i = spark.openIndex; i < index; i++) {
		const rate = ((tokens - openStart) / SPARK_BUCKET_MS) * 1000;
		buckets.push(rate);
		openStart = tokens;
		peak = Math.max(peak, rate);
	}
	if (buckets.length > SPARK_COLUMNS) buckets = buckets.slice(-SPARK_COLUMNS);
	return { buckets, openIndex: index, openStartTokens: openStart, peak };
}

/** Rate of the bucket still filling, clamped so an early partial bucket is not read as a stall. */
export function partialBucketRate(
	spark: SparkState,
	tokens: number,
	elapsedMs: number,
): number {
	const into = elapsedMs - spark.openIndex * SPARK_BUCKET_MS;
	const seconds = Math.max(into, 250) / 1000;
	return Math.max(0, tokens - spark.openStartTokens) / seconds;
}

/**
 * Scale for a response: quantized, and monotone once the response has measured
 * itself.
 *
 * The seed only applies to the first bar — its job is to keep it from starting on
 * the floor. After that the response's own peak rules, so a slow response is not
 * flattened onto a step inherited from a fast one. The gate is `openIndex === 0`,
 * which also survives a long-gap restart (which keeps the peak and the index, so
 * the step cannot move a second time). The one case where the seed is skipped is
 * a restart before the first bucket ever closed, where nothing was measured to
 * seed from.
 */
export function sparkScale(spark: SparkState, seed: number | undefined): number {
	// `openIndex === 0` means the response has not closed a bucket yet. Testing that
	// as well as an empty list keeps the seed from returning after a long-gap
	// restart, which would move the scale a second time.
	const beforeFirstBucket = spark.openIndex === 0 && spark.buckets.length === 0;
	const seeded = beforeFirstBucket ? (seed ?? 0) : 0;
	return scaleStep(Math.max(spark.peak, seeded, SPARK_SCALE_FLOOR));
}

/** Glyphs for `values` on a scale of `scale`, right-aligned to `SPARK_COLUMNS`. */
export function sparkGlyphs(values: readonly number[], scale: number): string {
	const safeScale = Math.max(scale, SPARK_SCALE_FLOOR);
	const glyphs = values.slice(-SPARK_COLUMNS).map((value) => {
		const level = Math.min(7, Math.max(0, Math.round((7 * value) / safeScale)));
		return SPARK_GLYPHS[level]!;
	});
	return glyphs.join("");
}

/** Frozen TTFT: one decimal under ten seconds, whole seconds above. */
export function formatTtft(ms: number | undefined): string | undefined {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
	const seconds = ms / 1000;
	const text = seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
	return text.padStart(4, " ");
}
