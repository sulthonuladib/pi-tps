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

/** Throughput of a completed response, from authoritative provider usage when available. */
export function finalRate(tokens: number, durationMs: number): number | undefined {
	if (tokens <= 0 || durationMs <= 0) return undefined;
	return (tokens / durationMs) * 1000;
}

/** Compact one-decimal formatting; whole numbers once the rate is large. */
export function formatRate(rate: number | undefined): string {
	if (rate === undefined || !Number.isFinite(rate) || rate < 0) return "0.0";
	return rate >= 100 ? rate.toFixed(0) : rate.toFixed(1);
}
