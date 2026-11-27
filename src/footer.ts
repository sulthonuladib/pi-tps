/**
 * Footer component.
 *
 * This mirrors the built-in Pi footer (same lines, same stats, same colors)
 * and inserts one extra segment — the live output tokens/second readout —
 * immediately before the right-aligned model name. Pi's `setFooter()` replaces
 * the built-in footer wholesale, so the layout is reproduced here; keep it in
 * sync with `@earendil-works/pi-coding-agent` when its footer changes.
 *
 * Differences made on purpose:
 * - The live TPS segment is added.
 * - Routed-model ("→ model") and runtime subscription markers are not shown,
 *   because the host does not expose them to extensions.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";

import type { Model } from "@earendil-works/pi-ai";
import type {
	ContextUsage,
	ReadonlyFooterDataProvider,
	SessionEntry,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { formatRate, formatTtft } from "./rate.ts";
import type { TpsReading } from "./tps.ts";

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export interface FooterStats {
	totals: UsageTotals;
	latestCacheHitRate: number | undefined;
}

/** A shorter strip than this says less than the columns it costs. */
const MIN_STRIP_COLUMNS = 3;

/** Gap kept between both halves of the stats line. */
const MIN_PADDING_COLUMNS = 2;

/** One separator space plus that gap: the room the segment may not take. */
const SEGMENT_RESERVE_COLUMNS = 1 + MIN_PADDING_COLUMNS;

export interface TpsFooterOptions {
	theme: Theme;
	footerData: ReadonlyFooterDataProvider;
	tui: TUI;
	model: () => Model<any> | undefined;
	thinkingLevel: () => string | undefined;
	contextUsage: () => ContextUsage | undefined;
	entries: () => readonly SessionEntry[];
	cwd: () => string;
	home?: () => string | undefined;
	sessionName: () => string | undefined;
	rate: () => TpsReading;
	autoCompact: () => boolean;
	onDispose?: () => void;
}

/** Compact token counts, matching the built-in footer. */
export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

/** Show `~` instead of the home directory prefix, matching the built-in footer. */
export function formatCwdForFooter(cwd: string, home: string | undefined): string {
	if (!home) return cwd;
	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const relativeToHome = relative(resolvedHome, resolvedCwd);
	const isInsideHome =
		relativeToHome === "" ||
		(relativeToHome !== ".." &&
			!relativeToHome.startsWith(`..${sep}`) &&
			!isAbsolute(relativeToHome));
	if (!isInsideHome) return cwd;
	return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

/** Sum session usage exactly like the built-in footer does. */
export function computeFooterStats(entries: readonly SessionEntry[]): FooterStats {
	const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	let latestCacheHitRate: number | undefined;

	const add = (usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: { total: number };
	}) => {
		totals.input += usage.input;
		totals.output += usage.output;
		totals.cacheRead += usage.cacheRead;
		totals.cacheWrite += usage.cacheWrite;
		totals.cost += usage.cost.total;
	};

	for (const entry of entries) {
		if (entry.type === "usage") {
			add(entry.usage);
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			add(entry.message.usage);
			const latestPromptTokens =
				entry.message.usage.input +
				entry.message.usage.cacheRead +
				entry.message.usage.cacheWrite;
			latestCacheHitRate =
				latestPromptTokens > 0
					? (entry.message.usage.cacheRead / latestPromptTokens) * 100
					: undefined;
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
			add(entry.message.usage);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			add(entry.usage);
		}
	}

	return { totals, latestCacheHitRate };
}

/**
 * Ordered layouts for the segment, most informative first.
 *
 * The list is ordered from widest to narrowest, and each entry is strictly narrower
 * than the one before, so "first that fits" really is "most detail that fits" — no
 * sort, and no room to trade four strip columns for one extra field:
 *
 *   with a strip:  full layout with the tail, then the same strip without it, then
 *                  the strip one column shorter at a time, then the bare number
 *   without:       the label, then the number, then the compact `⚡42`
 *
 * The tail therefore only ever appears alongside the full strip, which is what
 * keeps the trend from growing as the line narrows. The label is the thing that
 * says which of the two numbers a reading is, so it outlives the trend; only the
 * compact form, which drops the space and the label together, comes after it.
 * Building both phases from one ladder keeps the two states from drifting apart.
 */
function layouts(parts: {
	mark: string;
	number: string;
	compact: string;
	label?: string;
	strip?: string;
	tail?: string;
}): string[] {
	const head = `${parts.mark} ${parts.number}`;
	const labelled = parts.label === undefined ? head : `${head} ${parts.label}`;
	const out: string[] = [];
	if (parts.strip === undefined) {
		if (parts.tail !== undefined) out.push(`${labelled} ${parts.tail}`);
	} else {
		const widest = visibleWidth(parts.strip);
		if (parts.tail !== undefined) out.push(`${labelled} ${parts.strip} ${parts.tail}`);
		// Shorten the strip before dropping it: a trimmed trend beats no trend.
		for (let columns = widest; columns >= MIN_STRIP_COLUMNS; columns--) {
			out.push(`${labelled} ${parts.strip.slice(-columns)}`);
		}
		// A strip that short is not trimmed, but a response that has only produced one
		// or two buckets still shows them whole — during its first second, dropping the
		// strip would hide the only trend there is.
		if (widest < MIN_STRIP_COLUMNS) out.push(`${labelled} ${parts.strip}`);
	}
	out.push(labelled, head, parts.compact);
	return out;
}

/** The most informative layout that fits, or `undefined` if none does. */
function widestFitting(candidates: readonly string[], budget: number): string | undefined {
	return candidates.find((candidate) => visibleWidth(candidate) <= budget);
}

/**
 * The TPS segment shown left of the model name.
 *
 * The segment degrades and then omits itself as `budget` shrinks; it never
 * steals room from the session totals or the context percentage, because those
 * are trust-once values while this one changes every second.
 *
 * - `pending` — dim wait counter until the first token arrives
 * - `live` — accent, measured from the first token, with a raw-bucket sparkline
 * - `last` — dim, frozen: the finished response's average, its strip and its TTFT.
 *   Same `⚡` as the live state, so the label (`tok/s avg` instead of `tok/s`) has to
 *   be the thing that distinguishes them — which is why the label outlives the strip.
 *
 * The number is not padded: `formatRate` already gives three or four columns, and the
 * stats line is left-aligned against a right-aligned model name, so a one-column
 * change only moves the gap between the two halves — never the text. Padding to four
 * would cost a double space for every three-digit rate, which is the common case.
 */
export function formatTpsSegment(
	reading: TpsReading,
	theme: Theme,
	budget: number = Number.POSITIVE_INFINITY,
): string | undefined {
	if (reading.phase === "idle") return undefined;

	/** Live readings are accent-colored; everything else is dim. */
	const paint = (text: string | undefined): string | undefined =>
		text === undefined ? undefined : theme.fg(reading.phase === "live" ? "accent" : "dim", text);

	/** The tail while a response is being waited for: whole seconds, and none at `0s`. */
	const waitTail = (): string | undefined => {
		const seconds = Math.floor((reading.waitMs ?? 0) / 1000);
		return seconds >= 1 ? `${seconds}s` : undefined;
	};

	/**
	 * Nothing measured yet. Show the previous response's settled rate if there is one:
	 * dots say nothing, and `avg` already tells the reader it is not live.
	 */
	if (reading.tps === undefined) {
		if (reading.phase === "last") return undefined; // nothing was ever measured
		if (reading.lastTps !== undefined) {
			const number = formatRate(reading.lastTps);
			return paint(
				widestFitting(
					layouts({
						mark: "⚡",
						number,
						compact: `⚡${Math.round(reading.lastTps)}`,
						label: "tok/s avg",
						strip: undefined,
						tail: reading.phase === "pending" ? waitTail() : undefined,
					}),
					budget,
				),
			);
		}
		// Truly nothing yet: the first wait of a session.
		const placeholder =
			reading.phase === "pending" ? [`⚡ … ${waitTail()}`, "⚡ …"] : ["⚡ …"];
		return paint(widestFitting(placeholder, budget));
	}

	const rate = reading.tps;

	const number = formatRate(rate);
	// One mark for the feature, both live and settled: the label and the dim color say
	// which of the two the number is.
	const compact = `⚡${Math.round(rate)}`;

	if (reading.phase === "live") {
		return paint(
			widestFitting(
				layouts({ mark: "⚡", number, compact, label: "tok/s", strip: reading.spark }),
				budget,
			),
		);
	}

	// Finished response: the same unit with `avg` appended, so a settled number reads as
	// a rate that is no longer moving rather than as a different measurement.
	return paint(
		widestFitting(
			layouts({
				mark: "⚡",
				number,
				compact,
				label: "tok/s avg",
				strip: reading.spark,
				tail: formatTtft(reading.ttftMs),
			}),
			budget,
		),
	);
}

/** Sanitize status text for single-line display, matching the built-in footer. */
function sanitizeStatusText(text: string): string {
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

export function createTpsFooter(options: TpsFooterOptions): Component & { dispose(): void } {
	const unsubscribe = options.footerData.onBranchChange(() => options.tui.requestRender());
	let disposed = false;

	return {
		invalidate() {
			// Nothing cached.
		},

		dispose() {
			if (disposed) return;
			disposed = true;
			unsubscribe();
			options.onDispose?.();
		},

		render(width: number): string[] {
			const { theme, footerData } = options;
			const model = options.model();
			const { totals, latestCacheHitRate } = computeFooterStats(options.entries());
			const contextUsage = options.contextUsage();
			const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
			const contextPercentValue = contextUsage?.percent ?? 0;
			const contextPercent =
				contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";

			const home = options.home?.() ?? process.env.HOME ?? process.env.USERPROFILE;
			let pwd = formatCwdForFooter(options.cwd(), home);
			const branch = footerData.getGitBranch();
			if (branch) pwd = `${pwd} (${branch})`;
			const sessionName = options.sessionName();
			if (sessionName) pwd = `${pwd} • ${sessionName}`;

			const statsParts: string[] = [];
			if (totals.input) statsParts.push(`↑${formatTokens(totals.input)}`);
			if (totals.output) statsParts.push(`↓${formatTokens(totals.output)}`);
			if (totals.cacheRead) statsParts.push(`R${formatTokens(totals.cacheRead)}`);
			if (totals.cacheWrite) statsParts.push(`W${formatTokens(totals.cacheWrite)}`);
			if ((totals.cacheRead > 0 || totals.cacheWrite > 0) && latestCacheHitRate !== undefined) {
				statsParts.push(`CH${latestCacheHitRate.toFixed(1)}%`);
			}
			// Kimi Coding is subscription-backed despite using API-key authentication.
			const usingSubscription = model?.provider === "kimi-coding";
			if (totals.cost || usingSubscription) {
				statsParts.push(`$${totals.cost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);
			}

			const autoIndicator = options.autoCompact() ? " (auto)" : "";
			const contextPercentDisplay =
				contextPercent === "?"
					? `?/${formatTokens(contextWindow)}${autoIndicator}`
					: `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;
			const contextPercentStr =
				contextPercentValue > 90
					? theme.fg("error", contextPercentDisplay)
					: contextPercentValue > 70
						? theme.fg("warning", contextPercentDisplay)
						: contextPercentDisplay;
			statsParts.push(contextPercentStr);

			const minPadding = MIN_PADDING_COLUMNS;
			const modelName = model?.id || "no-model";
			let rightSideWithoutProvider = modelName;
			if (model?.reasoning) {
				const thinkingLevel = options.thinkingLevel() || "off";
				rightSideWithoutProvider =
					thinkingLevel === "off"
						? `${modelName} • thinking off`
						: `${modelName} • ${thinkingLevel}`;
			}

			// The extra segment: throughput, immediately left of the model name.
			// It gets whatever room is left over — it degrades and then omits itself,
			// and never truncates the totals or the context percentage.
			let statsLeft = statsParts.join(" ");
			const tpsBudget =
				width -
				visibleWidth(statsLeft) -
				visibleWidth(rightSideWithoutProvider) -
				SEGMENT_RESERVE_COLUMNS;
			const tps = formatTpsSegment(options.rate(), theme, tpsBudget);
			if (tps) statsLeft = `${statsLeft} ${tps}`;
			let statsLeftWidth = visibleWidth(statsLeft);
			if (statsLeftWidth > width) {
				statsLeft = truncateToWidth(statsLeft, width, "...");
				statsLeftWidth = visibleWidth(statsLeft);
			}

			let rightSide = rightSideWithoutProvider;
			if (footerData.getAvailableProviderCount() > 1 && model) {
				rightSide = `(${model.provider}) ${rightSideWithoutProvider}`;
				if (statsLeftWidth + minPadding + visibleWidth(rightSide) > width) {
					rightSide = rightSideWithoutProvider;
				}
			}

			const rightSideWidth = visibleWidth(rightSide);
			const totalNeeded = statsLeftWidth + minPadding + rightSideWidth;
			let statsLine: string;
			if (totalNeeded <= width) {
				const padding = " ".repeat(width - statsLeftWidth - rightSideWidth);
				statsLine = statsLeft + padding + rightSide;
			} else {
				const availableForRight = width - statsLeftWidth - minPadding;
				if (availableForRight > 0) {
					const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
					const truncatedRightWidth = visibleWidth(truncatedRight);
					const padding = " ".repeat(
						Math.max(0, width - statsLeftWidth - truncatedRightWidth),
					);
					statsLine = statsLeft + padding + truncatedRight;
				} else {
					statsLine = statsLeft;
				}
			}

			const dimStatsLeft = theme.fg("dim", statsLeft);
			const remainder = statsLine.slice(statsLeft.length);
			const dimRemainder = theme.fg("dim", remainder);
			const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));

			const lines = [pwdLine, dimStatsLeft + dimRemainder];

			const extensionStatuses = footerData.getExtensionStatuses();
			if (extensionStatuses.size > 0) {
				const statusLine = Array.from(extensionStatuses.entries())
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([, text]) => sanitizeStatusText(text))
					.join(" ");
				lines.push(truncateToWidth(statusLine, width, theme.fg("dim", "...")));
			}

			return lines;
		},
	};
}
