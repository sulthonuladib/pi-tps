/**
 * pi-tps — realtime output tokens/second in the Pi footer.
 *
 * The readout sits on the stats line, immediately left of the model name. It is
 * live while the agent works and keeps the finished response's average afterwards,
 * labeled `tok/s avg` rather than `tok/s`, until the next run replaces it.
 */
import { Effect, Fiber, ManagedRuntime } from "effect";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { TUI } from "@earendil-works/pi-tui";

import { createTpsFooter } from "./footer.ts";
import {
	RATE_DISPLAY_INTERVAL_MS,
	RATE_DISPLAY_SMOOTHING,
	RATE_DISPLAY_SMOOTHING_MIN,
} from "./rate.ts";
import {
	IDLE_READING,
	TpsMonitor,
	makeTpsMonitorLive,
	refreshWhileActive,
	type TpsMonitorShape,
	type TpsReading,
} from "./tps.ts";

/** How many times a session may put its footer back after the host replaced it. */
const REINSTALL_BUDGET = 5;

/** A footer that has been rendered for this long is considered to have stuck. */
const REINSTALL_SETTLE_MS = 2_000;

/** Read an optional numeric override from the environment. */
const envNumber = (name: string, min: number, max: number): number | undefined => {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return undefined;
	const value = Number(raw);
	if (!Number.isFinite(value)) return undefined;
	return Math.min(max, Math.max(min, value));
};

export default function piTps(pi: ExtensionAPI) {
	// PI_TPS_INTERVAL_MS — how often the number itself changes (default 1s).
	// PI_TPS_SMOOTHING  — 0..1 weight of each new measurement (default 0.5).
	// Both are read from the environment at load time, so changing them needs a
	// fresh `pi`, not a `/reload`; `/tps` reports what is actually in effect.
	const displayIntervalMs = envNumber("PI_TPS_INTERVAL_MS", 200, 30_000);
	const smoothing = envNumber("PI_TPS_SMOOTHING", RATE_DISPLAY_SMOOTHING_MIN, 1);
	const runtime = ManagedRuntime.make(
		makeTpsMonitorLive(undefined, { displayIntervalMs, smoothing }),
	);
	const settingsSummary = `every ${Math.round(displayIntervalMs ?? RATE_DISPLAY_INTERVAL_MS)}ms, smoothing ${smoothing ?? RATE_DISPLAY_SMOOTHING}`;

	let enabled = true;
	let activeTui: TUI | undefined;
	let lastCtx: ExtensionContext | undefined;
	let ticker: Fiber.RuntimeFiber<void, never> | undefined;
	/** Re-installs left after the host replaced our footer; refilled once it stays. */
	let reinstallBudget = REINSTALL_BUDGET;
	/** When the footer currently rendering was installed. */
	let installedAt = 0;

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
		lastCtx = ctx;
		ctx.ui.setFooter((tui, theme, footerData) => {
			activeTui = tui;
			installedAt = performance.now();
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

	/**
	 * Pi rebuilds its footer while a session starts, which disposes the component
	 * installed from `session_start` and quietly leaves the built-in one in its
	 * place. `activeTui` is set by the factory and cleared by `dispose`, so it
	 * doubles as a liveness probe: if it is gone, put ours back.
	 */
	const ensureFooter = (): void => {
		if (!enabled || !lastCtx) return;
		if (activeTui) {
			// The footer survived long enough to be trusted again.
			if (performance.now() - installedAt > REINSTALL_SETTLE_MS) {
				reinstallBudget = REINSTALL_BUDGET;
			}
			return;
		}
		if (reinstallBudget <= 0) return;
		reinstallBudget -= 1;
		installFooter(lastCtx);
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
		ticker = runtime.runFork(
			refreshWhileActive(() => {
				// The refresh loop is the only thing guaranteed to run between events,
				// so it is also the backstop for a footer the host took away.
				ensureFooter();
				activeTui?.requestRender();
			}),
		);
	};

	pi.on("session_start", async (_event, ctx) => {
		enabled = true;
		activeTui = undefined;
		if (ctx.mode === "tui") {
			reinstallBudget = REINSTALL_BUDGET;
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
		ensureFooter();
		runMonitor((monitor) => monitor.beginRun);
	});

	// The wait clock starts when the request goes out, not when the stream opens:
	// `message_start` arrives after the provider has answered, so measuring from
	// it would report an in-stream gap as time-to-first-token.
	pi.on("before_provider_request", async () => {
		runMonitor((monitor) => monitor.beginRequest);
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
				// An explicit toggle is also the way out of a host that keeps taking
				// the footer back, so give it a fresh budget of re-installs.
				reinstallBudget = REINSTALL_BUDGET;
				installFooter(ctx);
				await startTicker();
				ctx.ui.notify(`pi-tps: on (${settingsSummary})`, "info");
			} else {
				ctx.ui.setFooter(undefined);
				activeTui = undefined;
				await stopTicker();
				ctx.ui.notify("pi-tps: off (built-in footer restored)", "info");
			}
		},
	});
}
