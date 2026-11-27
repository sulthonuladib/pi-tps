import { describe, expect, test } from "bun:test";

import {
	addStreamChars,
	emptyRateState,
	estimateTokens,
	finalRate,
	formatRate,
	liveRate,
	RATE_WINDOW_MS,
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

	test("guards bad values", () => {
		expect(formatRate(undefined)).toBe("0.0");
		expect(formatRate(Number.NaN)).toBe("0.0");
		expect(formatRate(-1)).toBe("0.0");
	});
});
