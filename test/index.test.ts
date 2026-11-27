import { describe, expect, test } from "bun:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import piTps from "../src/index.ts";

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
		await h.emit("message_start", { message: { role: "assistant" } });
		await h.emit("message_update", delta("x".repeat(400)));

		const line = h.statsLine();
		expect(line).toContain("tok/s");
		expect(line).toContain("claude-sonnet-4-5");
		expect(line.indexOf("tok/s")).toBeLessThan(line.indexOf("claude-sonnet-4-5"));

		await h.emit("message_update", {
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "done",
				reason: "stop",
				message: { usage: { output: 100 }, durationMs: 2_000 },
			},
		});
		expect(h.statsLine()).toContain("50.0 tok/s");

		await h.emit("agent_settled");
		expect(h.statsLine()).not.toContain("tok/s");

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
