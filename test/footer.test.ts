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
import type { TpsReading } from "../src/tps.ts";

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
	test("shows a live accent rate while streaming", () => {
		expect(
			formatTpsSegment({ active: true, streaming: true, tokens: 100, elapsedMs: 1_000, tps: 42.34 }, theme),
		).toBe("⚡ 42.3 tok/s");
	});

	test("shows an ellipsis while waiting for the first token", () => {
		expect(
			formatTpsSegment({ active: true, streaming: true, tokens: 0, elapsedMs: 0, tps: undefined }, theme),
		).toBe("⚡ …");
	});

	test("keeps the last rate while tools run", () => {
		expect(
			formatTpsSegment({ active: true, streaming: false, tokens: 100, elapsedMs: 1_000, tps: 10 }, theme),
		).toBe("⚡ 10.0 tok/s");
	});

	test("hides itself when idle", () => {
		expect(
			formatTpsSegment({ active: false, streaming: false, tokens: 0, elapsedMs: 0, tps: 12 }, theme),
		).toBeUndefined();
		expect(
			formatTpsSegment({ active: true, streaming: false, tokens: 0, elapsedMs: 0, tps: undefined }, theme),
		).toBeUndefined();
	});
});

describe("createTpsFooter", () => {
	test("renders the default stats line with TPS immediately left of the model", () => {
		const footer = makeFooter({
			active: true,
			streaming: true,
			tokens: 500,
			elapsedMs: 10_000,
			tps: 42.34,
		});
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
		const footer = makeFooter({
			active: true,
			streaming: false,
			tokens: 100,
			elapsedMs: 1_000,
			tps: 10,
		});
		const lines = footer.render(120);
		expect(lines[0]).toContain("~/project (main) • tps demo");
		footer.dispose();
	});

	test("hides the TPS segment when idle but keeps the built-in footer data", () => {
		const footer = makeFooter({
			active: false,
			streaming: false,
			tokens: 0,
			elapsedMs: 0,
			tps: 12,
		});
		const lines = footer.render(120);
		expect(lines[1]).not.toContain("tok/s");
		expect(lines[1]).toContain("claude-sonnet-4-5");
		footer.dispose();
	});

	test("keeps extension statuses on their own line", () => {
		const statuses = new Map([
			["z", "second"],
			["a", "first\nline"],
		]);
		const footer = makeFooter(
			{ active: true, streaming: true, tokens: 10, elapsedMs: 100, tps: 100 },
			statuses,
		);
		const lines = footer.render(120);
		expect(lines).toHaveLength(3);
		expect(lines[2]).toBe("first line second");
		footer.dispose();
	});

	test("truncates to the given width", () => {
		const footer = makeFooter({
			active: true,
			streaming: true,
			tokens: 10,
			elapsedMs: 100,
			tps: 100,
		});
		const lines = footer.render(40);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		}
		// The TPS segment survives truncation.
		expect(lines[1]).toContain("⚡ 100 tok/s");
		footer.dispose();
	});
});
