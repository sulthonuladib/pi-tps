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

import { formatRate } from "./rate.ts";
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
 * The TPS segment shown left of the model name.
 *
 * - streaming with tokens: accent-colored live rate
 * - streaming before the first token: dim ellipsis
 * - executing tools / between turns: dim rate of the last completed response
 * - idle: nothing (the whole footer status is hidden anyway)
 */
export function formatTpsSegment(reading: TpsReading, theme: Theme): string | undefined {
	if (!reading.active) return undefined;
	if (reading.streaming) {
		if (reading.tps === undefined) return theme.fg("dim", "⚡ …");
		return theme.fg("accent", `⚡ ${formatRate(reading.tps)} tok/s`);
	}
	if (reading.tps === undefined) return undefined;
	return theme.fg("dim", `⚡ ${formatRate(reading.tps)} tok/s`);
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

			// The new segment: live tokens/second, immediately left of the model name.
			// Reserve room for it when space is tight so the feature does not get
			// truncated away first on narrow terminals.
			const tps = formatTpsSegment(options.rate(), theme);
			let statsLeft = statsParts.join(" ");
			if (tps) {
				const tpsWidth = visibleWidth(tps);
				const available = width - tpsWidth - 1;
				if (visibleWidth(statsLeft) > available) {
					statsLeft =
						available > 3 ? truncateToWidth(statsLeft, available, "…") : "";
				}
				statsLeft = statsLeft ? `${statsLeft} ${tps}` : tps;
			}
			let statsLeftWidth = visibleWidth(statsLeft);
			if (statsLeftWidth > width) {
				statsLeft = truncateToWidth(statsLeft, width, "...");
				statsLeftWidth = visibleWidth(statsLeft);
			}

			const minPadding = 2;
			const modelName = model?.id || "no-model";
			let rightSideWithoutProvider = modelName;
			if (model?.reasoning) {
				const thinkingLevel = options.thinkingLevel() || "off";
				rightSideWithoutProvider =
					thinkingLevel === "off"
						? `${modelName} • thinking off`
						: `${modelName} • ${thinkingLevel}`;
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
