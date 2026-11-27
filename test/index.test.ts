import { describe, expect, test } from "bun:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import piTps from "../src/index.ts";
import { RATE_WINDOW_MIN_MS } from "../src/rate.ts";

type Handler = (event: any, ctx: any) => Promise<unknown> | unknown;

function createHarness(mode: "tui" | "print" = "tui") {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: Handler }>();
	let installee: { render(width: number): readonly string[]; dispose?(): void } | undefined;

	const pi = {
		on: (name: string, handler: Handler) => {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerCommand: (name: string, definition: { handler: Handler }) => {
			commands.set(name, definition);
		},
		getSettings: () => ({ compaction: { enabled: true } }),
	} as unknown as ExtensionAPI;

	const ctx = {
		mode,
		model: { id: "claude-sonnet-4-5", provider: "anthropic", reasoning: false, contextWindow: 200_000 },
		thinkingLevel: "off",
		getContextUsage: () => ({ tokens: 1_000, contextWindow: 200_000, percent: 0.5 }),
		sessionManager: {
			getEntries: () => [],
			getCwd: () => "/tmp/project",
			getSessionName: () => undefined,
		},
		ui: {
			setFooter: (factory: any) => {
				if (!factory) {
					installee = undefined;
					return;
				}
				const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
				const footerData = {
					getGitBranch: () => null,
					getAvailableProviderCount: () => 1,
					getExtensionStatuses: () => new Map(),
					onBranchChange: () => () => {},
				};
				installee = factory({ requestRender: () => {} } as unknown as TUI, theme, footerData);
			},
			notify: () => {},
		},
	} as unknown as ExtensionContext;

	/** Simulate the host rebuilding its footer, which disposes ours. */
	const hostReplacesFooter = (): void => {
		installee?.dispose?.();
		installee = undefined;
	};

	const emit = async (name: string, event: any = {}): Promise<void> => {
		for (const handler of handlers.get(name) ?? []) {
			await handler({ type: name, ...event }, ctx);
		}
	};

	return {
		pi,
		ctx,
		emit,
		commands,
		hostReplacesFooter,
		footer: () => installee,
		statsLine: () => installee?.render(140)[1] ?? "",
	};
}

/** A synthetic assistant deltas event. */
function delta(deltaText: string, outputTokens?: number): any {
	return {
		message: { role: "assistant" },
		assistantMessageEvent: {
			type: "text_delta",
			contentIndex: 0,
			delta: deltaText,
			partial: { usage: { output: outputTokens ?? 0 } },
		},
	};
}

describe("pi-tps extension wiring", () => {
	test("installs a footer in the TUI and shows a live rate while streaming", async () => {
		const h = createHarness();
		piTps(h.pi);

		await h.emit("session_start", { reason: "startup" });
		expect(h.footer()).toBeDefined();

		await h.emit("agent_start");
		// The request going out is what makes the host's durationMs usable: it is the
		// only span we can subtract time-to-first-token from.
		await h.emit("before_provider_request");
		await h.emit("message_start", { message: { role: "assistant" } });
		await h.emit("message_update", delta("x".repeat(400)));

		// Too early for a meaningful window: placeholder, not a bogus number.
		expect(h.statsLine()).toContain("⚡ …");

		// Past the warm-up the rate appears, still left of the model name.
		await Bun.sleep(RATE_WINDOW_MIN_MS + 60);
		await h.emit("message_update", delta("x".repeat(4)));
		const line = h.statsLine();
		expect(line).toContain("tok/s");
		expect(line).toContain("⚡");
		expect(line).toContain("claude-sonnet-4-5");
		expect(line.indexOf("tok/s")).toBeLessThan(line.indexOf("claude-sonnet-4-5"));

		// More tokens inside the same display step must not move the number.
		const shown = line.match(/⚡\s+([\d.]+) tok\/s/)![1];
		await h.emit("message_update", delta("x".repeat(4_000)));
		expect(h.statsLine().replace(/\s+/g, " ")).toContain(`⚡ ${shown} tok/s`);

		await h.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "done",
				reason: "stop",
				message: { usage: { output: 100 }, durationMs: 2_000 },
			},
		});
		// Finished: same lightning and unit, with `avg` appended, and the streamed estimate
		// (4404 chars / 4 ≈ 1101 tokens) is reconciled to the provider's 100. TTFT here
		// is ~0 because the two events land in the same tick, so this covers
		// reconciliation only, not the TTFT gate.
		const settledLine = h.statsLine();
		expect(settledLine).toContain("⚡");
		expect(settledLine).toContain("avg");
		expect(settledLine).toContain("tok/s avg");
		const settledRate = Number(settledLine.match(/⚡\s+([\d.]+) tok\/s avg/)![1]);
		expect(settledRate).toBeGreaterThan(49.5);
		expect(settledRate).toBeLessThanOrEqual(50.5);

		// Settled keeps the frozen readout so two turns can be compared.
		await h.emit("agent_settled");
		expect(h.statsLine()).toContain("avg");

		// The next run keeps it rather than blanking: dots say nothing, and the number
		// that is still on screen is real.
		await h.emit("agent_start");
		expect(h.statsLine()).toContain("50.0 tok/s avg");

		await h.emit("session_shutdown", { reason: "quit" });
	});

	test("puts the footer back when the host rebuilds it", async () => {
		const h = createHarness();
		piTps(h.pi);
		await h.emit("session_start", { reason: "startup" });

		// Pi replaces its footer while the session starts, disposing the component
		// installed from session_start; the next run has to restore it.
		h.hostReplacesFooter();
		expect(h.footer()).toBeUndefined();

		await h.emit("agent_start");
		expect(h.footer()).toBeDefined();

		await h.emit("session_shutdown", { reason: "quit" });
	});

	test("does nothing outside the TUI", async () => {
		const h = createHarness("print");
		piTps(h.pi);
		await h.emit("session_start", { reason: "startup" });
		expect(h.footer()).toBeUndefined();
		await h.emit("session_shutdown", { reason: "quit" });
	});

	test("toggles the footer with /tps", async () => {
		const h = createHarness();
		piTps(h.pi);
		await h.emit("session_start", { reason: "startup" });

		const command = h.commands.get("tps")!;
		await command.handler("", h.ctx);
		expect(h.footer()).toBeUndefined();

		await command.handler("", h.ctx);
		expect(h.footer()).toBeDefined();

		await h.emit("session_shutdown", { reason: "quit" });
	});
});
