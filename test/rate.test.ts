import { describe, expect, test } from "bun:test";

import {
	addStreamChars,
	advanceDisplay,
	advanceSpark,
	emptyRateState,
	emptySpark,
	estimateTokens,
	finalRate,
	formatRate,
	formatTtft,
	liveRate,
	partialBucketRate,
	RATE_WINDOW_MS,
	scaleStep,
	sparkGlyphs,
	sparkScale,
	SPARK_BUCKET_MS,
	SPARK_COLUMNS,
} from "../src/rate.ts";

describe("estimateTokens", () => {
	test("uses Pi's four-characters-per-token heuristic", () => {
		expect(estimateTokens(0)).toBe(0);
		expect(estimateTokens(1)).toBe(1);
		expect(estimateTokens(4)).toBe(1);
		expect(estimateTokens(5)).toBe(2);
		expect(estimateTokens(400)).toBe(100);
	});
});

describe("addStreamChars", () => {
	test("accumulates characters and estimated tokens", () => {
		let state = emptyRateState();
		state = addStreamChars(state, 20, 1_000);
		expect(state.chars).toBe(20);
		expect(state.tokens).toBe(5);
		state = addStreamChars(state, 20, 1_010);
		expect(state.chars).toBe(40);
		expect(state.tokens).toBe(10);
	});

	test("never moves backwards when provider usage is lower than the estimate", () => {
		let state = addStreamChars(emptyRateState(), 400, 1_000, 2);
		state = addStreamChars(state, 0, 1_050, 1);
		expect(state.tokens).toBe(100);
	});

	test("adopts a provider-reported count when it is larger", () => {
		const state = addStreamChars(emptyRateState(), 40, 1_000, 50);
		expect(state.tokens).toBe(50);
	});
});

describe("liveRate", () => {
	test("is undefined before the first token", () => {
		expect(liveRate(emptyRateState(), 1_000)).toBeUndefined();
	});

	test("measures from the first token so TTFT does not drag the rate down", () => {
		const state = addStreamChars(emptyRateState(), 400, 10_000); // 100 tokens
		expect(liveRate(state, 11_000, 10_000)).toBeCloseTo(100);
	});

	test("uses only the trailing window once the response is long", () => {
		// 100 tokens at t=0, 100 more at t=5s, 100 more at t=7.5s.
		let state = addStreamChars(emptyRateState(), 400, 0);
		state = addStreamChars(state, 400, 5_000);
		expect(state.tokens).toBe(200);

		// At t=6s the 5s sample is inside the window, so the rate still
		// averages from the first sample.
		expect(liveRate(state, 6_000, 0)).toBeCloseTo(100 / 6);

		state = addStreamChars(state, 400, 7_500);
		// The 5s sample is now outside the 2s window and becomes the base:
		// 100 tokens over 2.5s.
		expect(liveRate(state, 7_500, 0)).toBeCloseTo(40);
	});

	test("keeps a sample outside the window as the base", () => {
		let state = addStreamChars(emptyRateState(), 400, 0); // 100 @ 0
		state = addStreamChars(state, 400, 3_000); // 200 @ 3s
		state = addStreamChars(state, 400, 7_000); // 300 @ 7s
		const rate = liveRate(state, 7_000, 0)!;
		// Base should be the 3s sample (200 tokens), leaving 100 tokens over 4s.
		expect(rate).toBeCloseTo(25);
	});

	test("falls back to zero when the window contains no new tokens", () => {
		const state = addStreamChars(emptyRateState(), 400, 0);
		expect(liveRate(state, RATE_WINDOW_MS + 1_000, 0)).toBe(0);
	});
});

describe("advanceDisplay", () => {
	test("holds the value between steps", () => {
		const first = advanceDisplay(undefined, 40, 300, 1_000, 1)!;
		expect(first.rate).toBe(40);
		expect(advanceDisplay(first, 90, 900, 1_000, 1)).toBe(first);
	});

	test("takes a new measurement once the interval has passed", () => {
		const first = advanceDisplay(undefined, 40, 300, 1_000, 1)!;
		const next = advanceDisplay(first, 90, 1_300, 1_000, 1)!;
		expect(next.at).toBe(1_300);
		expect(next.rate).toBe(90);
	});

	test("smooths the transition between steps", () => {
		const first = advanceDisplay(undefined, 100, 300, 1_000, 0.5)!;
		expect(advanceDisplay(first, 0, 1_300, 1_000, 0.5)!.rate).toBe(50);
	});

	test("waits for a meaningful window before showing anything", () => {
		expect(advanceDisplay(undefined, 0, 0, 1_000, 0.5)).toBeUndefined();
		expect(advanceDisplay(undefined, 500, 10, 1_000, 0.5)).toBeUndefined();
		const shown = advanceDisplay(undefined, 20, 400, 1_000, 0.5)!;
		expect(shown.rate).toBe(20);
	});
});

describe("finalRate", () => {
	test("uses authoritative tokens and duration", () => {
		expect(finalRate(250, 5_000)).toBeCloseTo(50);
	});

	test("is undefined without tokens or duration", () => {
		expect(finalRate(0, 1_000)).toBeUndefined();
		expect(finalRate(100, 0)).toBeUndefined();
	});
});

describe("formatRate", () => {
	test("formats with one decimal below 100", () => {
		expect(formatRate(42.34)).toBe("42.3");
		expect(formatRate(7)).toBe("7.0");
	});

	test("rounds large rates", () => {
		expect(formatRate(123.7)).toBe("124");
	});

	test("hands over to whole numbers where the decimals would reach 100", () => {
		// 99.96 would round to "100.0" (five columns) and shift the segment.
		expect(formatRate(99.96)).toBe("100");
		expect(formatRate(99.94)).toBe("99.9");
	});

	test("guards bad values", () => {
		expect(formatRate(undefined)).toBe("0.0");
		expect(formatRate(Number.NaN)).toBe("0.0");
		expect(formatRate(-1)).toBe("0.0");
	});
});

describe("advanceSpark", () => {
	test("closes a bucket per 500ms and attributes arriving tokens to the earliest one", () => {
		let spark = emptySpark();
		spark = advanceSpark(spark, 100, 0);
		expect(spark.buckets).toEqual([]);
		// Two buckets elapsed since the last close: the tokens are attributed to
		// the first, and the second closes empty rather than being skipped.
		spark = advanceSpark(spark, 150, SPARK_BUCKET_MS * 2);
		expect(spark.buckets).toEqual([150 / (SPARK_BUCKET_MS / 1000), 0]);
		expect(spark.openIndex).toBe(2);
		expect(spark.peak).toBe(300);
	});

	test("keeps only the last eight buckets", () => {
		let spark = emptySpark();
		for (let i = 0; i < 20; i++) spark = advanceSpark(spark, i * 10, (i + 1) * SPARK_BUCKET_MS);
		expect(spark.buckets).toHaveLength(SPARK_COLUMNS);
	});

	test("restarts instead of inventing history after a long gap", () => {
		let spark = advanceSpark(emptySpark(), 100, 0);
		spark = advanceSpark(spark, 900, 60_000);
		expect(spark.buckets).toEqual([]);
		expect(spark.openIndex).toBe(120);
	});
});

describe("partialBucketRate", () => {
	test("clamps the denominator so an early partial bucket is not a stall", () => {
		expect(partialBucketRate(emptySpark(), 5, 10)).toBe(20);
	});

	test("measures the bucket in progress", () => {
		const spark = advanceSpark(emptySpark(), 100, 0);
		// 50 more tokens 250ms into the second bucket: 50 / 0.25s.
		expect(partialBucketRate(spark, 150, SPARK_BUCKET_MS + 250)).toBe(200);
	});
});

describe("spark scale", () => {
	test("snaps up an absolute ladder", () => {
		expect(scaleStep(5)).toBe(20);
		expect(scaleStep(20)).toBe(20);
		expect(scaleStep(21)).toBe(25);
		expect(scaleStep(240)).toBe(250);
		expect(scaleStep(2_400)).toBe(2_500);
	});

	test("never drops within a response, even as fast buckets age out", () => {
		const spark = { buckets: [1_000], openIndex: 1, openStartTokens: 0, peak: 1_000 };
		expect(sparkScale(spark, undefined)).toBe(1_000);
		expect(sparkScale({ ...spark, buckets: [10] }, undefined)).toBe(1_000);
	});

	test("seeds from the previous response so the first bar is not a full-height lie", () => {
		expect(sparkScale(emptySpark(), 400)).toBe(400);
		expect(sparkScale(emptySpark(), undefined)).toBe(20);
	});

	test("drops the seed once the response has measured a bucket of its own", () => {
		// Seed 200, but this response only managed 25 tok/s: it settles onto its own
		// step exactly once and keeps it.
		const measured = { buckets: [25], openIndex: 1, openStartTokens: 100, peak: 25 };
		expect(sparkScale(measured, 200)).toBe(25);
		// Later, quieter buckets do not move it again.
		expect(sparkScale({ ...measured, buckets: [25, 0], openIndex: 2 }, 200)).toBe(25);
	});

	test("does not bring the seed back after a long-gap restart", () => {
		const restarted = advanceSpark(
			{ buckets: [25], openIndex: 1, openStartTokens: 100, peak: 25 },
			900,
			60_000,
		);
		expect(restarted.buckets).toEqual([]);
		// Unchanged step: the second move the seed would otherwise cause cannot happen.
		expect(sparkScale(restarted, 200)).toBe(25);
	});
});

describe("sparkGlyphs", () => {
	test("maps the scale onto eight levels and right-aligns what fits", () => {
		expect(sparkGlyphs([0, 500, 1_000], 1_000)).toBe("▁▅█");
		expect(sparkGlyphs([1_000], 1_000)).toBe("█");
		expect(sparkGlyphs(Array.from({ length: 12 }, () => 1_000), 1_000)).toBe("████████");
	});

	test("guards a zero scale", () => {
		expect(sparkGlyphs([0], 0)).toBe("▁");
	});
});

describe("formatTtft", () => {
	test("uses one decimal under ten seconds and whole seconds above", () => {
		expect(formatTtft(640)).toBe("0.6s");
		expect(formatTtft(9_940)).toBe("9.9s");
		expect(formatTtft(10_400)).toBe(" 10s");
	});

	test("is undefined when unknown", () => {
		expect(formatTtft(undefined)).toBeUndefined();
	});
});
