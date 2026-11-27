/**
 * pi-tps — realtime output tokens/second in the Pi footer.
 *
 * The readout sits on the stats line, immediately left of the model name, and
 * only appears while the agent is working.
 */
import { Effect, Fiber, ManagedRuntime } from "effect";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { TUI } from "@earendil-works/pi-tui";

import { createTpsFooter } from "./footer.ts";
import {
	IDLE_READING,
	TpsMonitor,
	TpsMonitorLive,
	refreshWhileActive,
	type TpsMonitorShape,
	type TpsReading,
} from "./tps.ts";

export default function piTps(pi: ExtensionAPI) {
	const runtime = ManagedRuntime.make(TpsMonitorLive);

	let enabled = true;
	let activeTui: TUI | undefined;
	let ticker: Fiber.RuntimeFiber<void, never> | undefined;

	const runMonitor = <A>(use: (monitor: TpsMonitorShape) => Effect.Effect<A>): A =>
		runtime.runSync(Effect.flatMap(TpsMonitor, use));

	/** Snapshot used by the footer. Never throws into the render path. */
	const reading = (): TpsReading => {
		try {
			return runMonitor((monitor) => monitor.read);
		} catch {
			return IDLE_READING;
		}
	};

	const installFooter = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setFooter((tui, theme, footerData) => {
			activeTui = tui;
			return createTpsFooter({
				theme,
				footerData,
				tui,
				model: () => ctx.model,
				thinkingLevel: () => ctx.thinkingLevel,
				contextUsage: () => ctx.getContextUsage(),
				entries: () => ctx.sessionManager.getEntries(),
				cwd: () => ctx.sessionManager.getCwd(),
				sessionName: () => ctx.sessionManager.getSessionName(),
				rate: reading,
				// `getSettings().compaction.enabled` defaults to true. A runtime
				// `/autocompact` toggle is not visible to extensions, so this can lag
				// that toggle until the next session.
				autoCompact: () => pi.getSettings().compaction?.enabled !== false,
				onDispose: () => {
					if (activeTui === tui) activeTui = undefined;
				},
			});
		});
	};

	const stopTicker = async (): Promise<void> => {
		const fiber = ticker;
		ticker = undefined;
		if (!fiber) return;
		try {
			await runtime.runPromise(Fiber.interrupt(fiber));
		} catch {
			// Runtime already shut down; nothing to interrupt.
		}
	};

	const startTicker = async (): Promise<void> => {
		await stopTicker();
		ticker = runtime.runFork(refreshWhileActive(() => activeTui?.requestRender()));
	};

	pi.on("session_start", async (_event, ctx) => {
		enabled = true;
		activeTui = undefined;
		if (ctx.mode === "tui") {
			installFooter(ctx);
			await startTicker();
		}
	});

	pi.on("session_shutdown", async () => {
		await stopTicker();
		activeTui = undefined;
		await runtime.dispose();
	});

	pi.on("agent_start", async () => {
		runMonitor((monitor) => monitor.beginRun);
	});

	pi.on("agent_settled", async () => {
		runMonitor((monitor) => monitor.endRun);
	});

	pi.on("message_start", async (event) => {
		if (event.message.role === "assistant") {
			runMonitor((monitor) => monitor.beginResponse);
		}
	});

	pi.on("message_update", async (event) => {
		const streamEvent = event.assistantMessageEvent;
		switch (streamEvent.type) {
			case "text_delta":
			case "thinking_delta":
			case "toolcall_delta":
				runMonitor((monitor) =>
					monitor.addDelta(streamEvent.delta.length, streamEvent.partial.usage.output),
				);
				break;
			case "done":
				runMonitor((monitor) =>
					monitor.endResponse(
						streamEvent.message.usage.output,
						streamEvent.message.durationMs,
					),
				);
				break;
			default:
				break;
		}
	});

	pi.on("message_end", async (event) => {
		if (event.message.role !== "assistant") return;
		const message = event.message as AssistantMessage;
		runMonitor((monitor) => monitor.endResponse(message.usage.output, message.durationMs));
	});

	pi.registerCommand("tps", {
		description: "Toggle the realtime tokens/second footer readout",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("pi-tps needs the interactive TUI", "warning");
				return;
			}
			enabled = !enabled;
			if (enabled) {
				installFooter(ctx);
				await startTicker();
				ctx.ui.notify("pi-tps: on", "info");
			} else {
				ctx.ui.setFooter(undefined);
				activeTui = undefined;
				await stopTicker();
				ctx.ui.notify("pi-tps: off (built-in footer restored)", "info");
			}
		},
	});
}
