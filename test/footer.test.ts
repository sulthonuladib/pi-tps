import { describe, expect, test } from "bun:test";

import type { Model } from "@earendil-works/pi-ai";
import type {
	ReadonlyFooterDataProvider,
	SessionEntry,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";

import {
	computeFooterStats,
	createTpsFooter,
	formatCwdForFooter,
	formatTokens,
	formatTpsSegment,
} from "../src/footer.ts";
import { IDLE_READING, type TpsReading } from "../src/tps.ts";

/** A streaming reading with sensible defaults. */
export function liveReading(over: Partial<TpsReading> = {}): TpsReading {
	return {
		phase: "live",
		active: true,
		tokens: 500,
		elapsedMs: 10_000,
		tps: 42.34,
		lastTps: undefined,
		history: [],
		partial: undefined,
		spark: undefined,
		ttftMs: undefined,
		waitMs: undefined,
		...over,
	};
}

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

const tui = { requestRender: () => {} } as unknown as TUI;

function footerData(overrides: Partial<ReadonlyFooterDataProvider> = {}): ReadonlyFooterDataProvider {
	return {
		getGitBranch: () => "main",
		getAvailableProviderCount: () => 1,
		getExtensionStatuses: () => new Map<string, string>(),
		onBranchChange: () => () => {},
		...overrides,
	} as ReadonlyFooterDataProvider;
}

const model = {
	id: "claude-sonnet-4-5",
	provider: "anthropic",
	reasoning: true,
	contextWindow: 200_000,
} as unknown as Model<any>;

function assistantEntry(usage: {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}): SessionEntry {
	return {
		type: "message",
		message: {
			role: "assistant",
			usage: {
				input: usage.input,
				output: usage.output,
				cacheRead: usage.cacheRead,
				cacheWrite: usage.cacheWrite,
				cost: { total: usage.cost },
			},
		},
	} as unknown as SessionEntry;
}

function makeFooter(rate: TpsReading, statuses = new Map<string, string>()) {
	return createTpsFooter({
		theme,
		tui,
		footerData: footerData({ getExtensionStatuses: () => statuses }),
		model: () => model,
		thinkingLevel: () => "high",
		contextUsage: () => ({ tokens: 40_000, contextWindow: 200_000, percent: 20 }),
		entries: () => [
			assistantEntry({ input: 1_200, output: 3_400, cacheRead: 900, cacheWrite: 0, cost: 0.012 }),
		],
		cwd: () => "/home/me/project",
		home: () => "/home/me",
		sessionName: () => "tps demo",
		rate: () => rate,
		autoCompact: () => true,
	});
}

describe("formatTokens", () => {
	test("matches the built-in compact formatting", () => {
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(1_500)).toBe("1.5k");
		expect(formatTokens(15_000)).toBe("15k");
		expect(formatTokens(1_500_000)).toBe("1.5M");
	});
});

describe("formatCwdForFooter", () => {
	test("abbreviates the home directory", () => {
		expect(formatCwdForFooter("/home/me/project", "/home/me")).toBe("~/project");
		expect(formatCwdForFooter("/home/me", "/home/me")).toBe("~");
		expect(formatCwdForFooter("/srv/app", "/home/me")).toBe("/srv/app");
	});

	test("handles a missing home directory", () => {
		expect(formatCwdForFooter("/srv/app", undefined)).toBe("/srv/app");
	});
});

describe("computeFooterStats", () => {
	test("sums assistant, usage, tool result, and summary entries", () => {
		const entries = [
			assistantEntry({ input: 100, output: 200, cacheRead: 50, cacheWrite: 10, cost: 0.1 }),
			{ type: "usage", usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.2 } } },
			{
				type: "message",
				message: {
					role: "toolResult",
					usage: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8, cost: { total: 0.3 } },
				},
			},
			{ type: "compaction", usage: { input: 9, output: 10, cacheRead: 11, cacheWrite: 12, cost: { total: 0.4 } } },
		] as unknown as SessionEntry[];

		const { totals, latestCacheHitRate } = computeFooterStats(entries);
		expect(totals).toEqual({
			input: 115,
			output: 218,
			cacheRead: 71,
			cacheWrite: 34,
			cost: 1.0,
		});
		expect(latestCacheHitRate).toBeCloseTo((50 / 160) * 100);
	});
});

describe("formatTpsSegment", () => {
	test("shows dots only while there is nothing to show", () => {
		// First wait of a session: no previous rate exists yet.
		expect(
			formatTpsSegment(liveReading({ phase: "pending", tps: undefined, waitMs: 1_800 }), theme),
		).toBe("⚡ … 1s");
	});

	test("shows the previous rate instead of dots while the next one waits", () => {
		expect(
			formatTpsSegment(
				liveReading({ phase: "pending", tps: undefined, lastTps: 95.14, waitMs: 2_400 }),
				theme,
			),
		).toBe("⚡ 95.1 tok/s avg 2s");
		// Between turns, the same fallback without a clock.
		expect(
			formatTpsSegment(
				liveReading({ phase: "live", tps: undefined, lastTps: 95.14, spark: undefined }),
				theme,
			),
		).toBe("⚡ 95.1 tok/s avg");
	});

	test("keeps exactly one space after the lightning at every width", () => {
		expect(formatTpsSegment(liveReading({ tps: 9.94 }), theme)).toBe("⚡ 9.9 tok/s");
		expect(formatTpsSegment(liveReading({ tps: 42.34 }), theme)).toBe("⚡ 42.3 tok/s");
		expect(formatTpsSegment(liveReading({ tps: 100.2 }), theme)).toBe("⚡ 100 tok/s");
		expect(formatTpsSegment(liveReading({ tps: 9_999 }), theme)).toBe("⚡ 9999 tok/s");
		// No padding, no double space.
		for (const tps of [1, 9.94, 42.34, 100.2, 121.6, 999, 1000]) {
			expect(formatTpsSegment(liveReading({ tps }), theme)).toMatch(/^⚡ \S/);
		}
	});

	test("labels a finished response as an average and appends its TTFT", () => {
		expect(
			formatTpsSegment(
				liveReading({
					phase: "last",
					active: false,
					tps: 42.34,
					history: [40, 44],
					spark: "▂▄▅▇█▆▅▄",
					ttftMs: 640,
				}),
				theme,
			),
		).toBe("⚡ 42.3 tok/s avg ▂▄▅▇█▆▅▄ 0.6s");
	});

	test("degrades in the documented order as the budget shrinks", () => {
		const streaming = liveReading({ tps: 42.34, spark: "▂▄▅▇█▆▅▄" });
		const at = (budget: number) => formatTpsSegment(streaming, theme, budget);

		// Room enough: the full layout.
		expect(at(40)).toBe("⚡ 42.3 tok/s ▂▄▅▇█▆▅▄");
		// Then the strip shortens rather than vanishing.
		const columns = (text: string) => [...text].filter((ch) => "▁▂▃▄▅▆▇█".includes(ch)).length;
		expect(columns(at(40)!)).toBe(8);
		expect(columns(at(20)!)).toBe(6);
		expect(at(20)).toContain("tok/s");
		expect(at(16)).toBe("⚡ 42.3 tok/s");
		// Then the label goes, then the spacing, then the segment itself.
		expect(at(12)).toBe("⚡ 42.3");
		expect(at(7)).toBe("⚡ 42.3");
		expect(at(5)).toBe("⚡42");
		expect(at(3)).toBeUndefined();
	});

	test("never draws wider than its budget, and detail grows with it", () => {
		const stripColumns = (text: string) =>
			[...text].filter((ch) => "▁▂▃▄▅▆▇█".includes(ch)).length;
		const readings = [
			liveReading({ tps: 42.34, spark: "▂▄▅▇█▆▅▄" }),
			liveReading({ tps: 7.5 }),
			liveReading({ phase: "last", active: false, tps: 42.34, spark: "▂▄▅▇█▆▅▄", ttftMs: 640 }),
			liveReading({ phase: "pending", waitMs: 12_900 }),
		];

		for (const reading of readings) {
			let previous = -1;
			for (let budget = 0; budget <= 34; budget++) {
				const segment = formatTpsSegment(reading, theme, budget);
				if (segment === undefined) continue;
				expect(visibleWidth(segment)).toBeLessThanOrEqual(budget);
				// More room must never mean less information: the strip can only grow.
				const detail = stripColumns(segment);
				expect(detail).toBeGreaterThanOrEqual(previous);
				previous = detail;
			}
		}

		// Lower bounds, so this cannot pass by rendering nothing at all.
		const settled = liveReading({
			phase: "last",
			active: false,
			tps: 42.34,
			spark: "▂▄▅▇█▆▅▄",
			ttftMs: 640,
		});
		expect(stripColumns(formatTpsSegment(settled, theme, 26)!)).toBe(8);
		expect(formatTpsSegment(settled, theme, 26)).not.toContain("0.6s");
		expect(formatTpsSegment(settled, theme, 31)).toContain("0.6s");
	});

	test("keeps the label longer than the strip", () => {
		const reading = liveReading({ tps: 42.34, spark: "▂▄▅▇█▆▅▄" });
		const segment = formatTpsSegment(reading, theme, visibleWidth("⚡ 42.3 tok/s"))!;
		expect(segment).toContain("tok/s");
		expect(segment).not.toContain("▂");
	});

	test("shows a strip that is genuinely only one or two buckets long", () => {
		// During a response's first second the strip is that short; it is dropped when
		// trimming, not when it is simply all the response has produced.
		expect(formatTpsSegment(liveReading({ tps: 42.34, spark: "▂▄" }), theme)).toBe(
			"⚡ 42.3 tok/s ▂▄",
		);
	});

	test("keeps the label instead of a trend that no longer fits", () => {
		// The label is what separates a live number from a finished one, so the
		// strip is the first thing to go.
		const reading = liveReading({ tps: 42.34, spark: "▂▄▅▇█▆▅▄" });
		expect(formatTpsSegment(reading, theme, visibleWidth("⚡ 42.3 tok/s"))).toBe(
			"⚡ 42.3 tok/s",
		);
	});

	test("keeps the unit when there is no strip to show", () => {
		const reading = liveReading({ tps: 42.34 });
		expect(formatTpsSegment(reading, theme)).toBe("⚡ 42.3 tok/s");
		expect(formatTpsSegment(reading, theme, visibleWidth("⚡ 42.3 tok/s"))).toBe(
			"⚡ 42.3 tok/s",
		);
		expect(formatTpsSegment(reading, theme, visibleWidth("⚡ 42.3"))).toBe("⚡ 42.3");
	});

	test("shows nothing for a finished response with no measurable rate", () => {
		expect(
			formatTpsSegment(liveReading({ phase: "last", active: false, tps: undefined }), theme),
		).toBeUndefined();
	});

	test("hides itself while idle", () => {
		expect(formatTpsSegment(IDLE_READING, theme)).toBeUndefined();
	});

	test("keeps the placeholder between the first token and the first step", () => {
		expect(formatTpsSegment(liveReading({ tps: undefined }), theme)).toBe("⚡ …");
	});
});

describe("createTpsFooter", () => {
	test("renders the default stats line with TPS immediately left of the model", () => {
		const footer = makeFooter(liveReading({ tps: 42.34, spark: "▂▄▅▇█▆▅▄" }));
		const lines = footer.render(120);
		const statsLine = lines[1]!;

		expect(statsLine).toContain("↑1.2k");
		expect(statsLine).toContain("↓3.4k");
		expect(statsLine).toContain("R900");
		expect(statsLine).toContain("$0.012");
		expect(statsLine).toContain("20.0%/200k (auto)");
		expect(statsLine).toContain("⚡ 42.3 tok/s");
		expect(statsLine).toContain("claude-sonnet-4-5 • high");
		expect(statsLine.indexOf("⚡")).toBeLessThan(statsLine.indexOf("claude-sonnet-4-5"));

		footer.dispose();
	});

	test("renders the pwd line with branch and session name", () => {
		const footer = makeFooter(liveReading({ tokens: 100, elapsedMs: 1_000, tps: 10 }));
		const lines = footer.render(120);
		expect(lines[0]).toContain("~/project (main) • tps demo");
		footer.dispose();
	});

	test("keeps the finished readout after settling but drops the live one", () => {
		const settled = makeFooter(
			liveReading({ phase: "last", active: false, tps: 12, spark: "▄▅▆▇" }),
		);
		const settledLine = settled.render(120)[1]!;
		expect(settledLine).toContain("⚡ 12.0 tok/s avg ▄▅▆▇");
		settled.dispose();

		// The same rate while live is labeled as a rate, not an average.
		const live = makeFooter(liveReading({ tps: 12, spark: "▄▅▆▇" }));
		const liveLine = live.render(120)[1]!;
		expect(liveLine).toContain("⚡ 12.0 tok/s ▄▅▆▇");
		expect(liveLine).not.toContain("avg");
		live.dispose();
	});

	test("keeps extension statuses on their own line", () => {
		const statuses = new Map([
			["z", "second"],
			["a", "first\nline"],
		]);
		const footer = makeFooter(liveReading({ tps: 100 }), statuses);
		const lines = footer.render(120);
		expect(lines).toHaveLength(3);
		expect(lines[2]).toBe("first line second");
		footer.dispose();
	});

	test("truncates to the given width", () => {
		const footer = makeFooter(liveReading({ tps: 100 }));
		const lines = footer.render(40);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		}
		// No room: the segment omits itself rather than truncating the totals.
		expect(lines[1]).not.toContain("⚡");
		expect(lines[1]).toContain("20.0%");

		// Given room, it appears.
		expect(footer.render(120)[1]).toContain("⚡ 100 tok/s");
		footer.dispose();
	});
});
