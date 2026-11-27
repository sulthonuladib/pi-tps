# pi-tps

Realtime **output tokens per second** for [Pi](https://github.com/earendil-works/pi), rendered in the footer right beside the model name while the agent is working.

```text
~/personal/pi-tps (main)
↑12.4k ↓3.1k R8.2k CH61.1% $0.042 18.3%/200k (auto) ⚡ 167 tok/s          (anthropic) claude-sonnet-4-5 • high
```

- **Live while streaming** — a 2-second sliding window of output throughput, repainted ~8 times per second.
- **Keeps the last rate while tools run** — dimmed, so you can still see how fast the response that triggered the tool call was.
- **Reconciles with provider usage** — the streamed estimate settles on the provider's final `usage.output` as soon as the response ends.
- **Gone when idle** — no extra line, no stale numbers.
- **`/tps`** — toggle the readout; turning it off restores Pi's built-in footer exactly.

## Demo

Recorded from a real Pi session with `deepseek-flash`. The clip jumps between the parts where throughput is actually moving, so every second shows the readout change:

[![pi-tps footer demo](assets/demo.gif)](assets/demo.mp4)

[Higher-quality MP4](assets/demo.mp4) · [still frame](assets/screenshot.png)

![pi-tps in a live Pi session](assets/screenshot.png)

## Install

### As a Pi package (recommended)

```bash
pi install git:github.com/sulthonuladib/pi-tps
```

Restart Pi (or run `/reload`).

### From a local checkout

Symlink the repo into Pi's extension directory:

```bash
git clone https://github.com/sulthonuladib/pi-tps
ln -s "$PWD/pi-tps" ~/.pi/agent/extensions/pi-tps
```

Pi discovers `~/.pi/agent/extensions/pi-tps/package.json` and loads the entry listed under `pi.extensions`. `/reload` picks up edits.

### One-off

```bash
pi -e ./src/index.ts
```

## How it works

| Piece | Role |
| --- | --- |
| `src/rate.ts` | Pure math: 4-chars-per-token estimate (same heuristic Pi uses for compaction), a sliding 2s window, final-rate calculation, formatting. |
| `src/tps.ts` | An [Effect](https://effect.website) service (`TpsMonitor`) backed by `Ref`; event transitions are effects, plus a refresh fiber that polls only while a run is active. |
| `src/footer.ts` | A footer component that mirrors Pi's built-in footer and inserts the `⚡ N tok/s` segment immediately left of the model name. |
| `src/index.ts` | Wires Pi events (`agent_start`, `message_start`, `message_update`, `message_end`, `agent_settled`), installs the footer, runs the Effect runtime, registers `/tps`. |

Providers don't report output-token usage mid-stream (Anthropic, for example, sends it only in its final `message_delta`). The extension therefore counts streamed characters and estimates tokens with the same `chars / 4` heuristic Pi uses elsewhere. On `message_end` / the stream's `done` event it replaces the estimate with the provider's `usage.output` and recomputes the rate over the response duration, so the number you see after a turn is authoritative.

The live rate is measured from the **first token**, not from the request start, so time-to-first-token does not drag the displayed throughput down.

## Development

Requires [Bun](https://bun.sh).

```bash
bun install
bun test          # pure math, monitor, footer render, extension wiring
bun run typecheck
bun run check     # both
```

## Limitations

- **Output tokens only.** Prompt/cache tokens are not part of the rate.
- **TUI only.** In print/JSON/RPC mode the extension does its bookkeeping but installs no footer.
- **Footer mirroring.** Pi's `setFooter()` replaces the built-in footer wholesale, so this package reproduces its layout. A Pi release that changes the footer may need `src/footer.ts` updated. Two built-in details are intentionally omitted because extensions cannot see them: the routed-model indicator (`→ model`) and runtime subscription markers (except `kimi-coding`, which is detected by provider id).
- **`(auto)` indicator** comes from `compaction.enabled` settings. Pi's runtime `/autocompact` toggle is not exposed to extensions, so the indicator can lag that toggle until the next session.
- **Estimate, then truth.** While streaming the number is an estimate; it settles to provider usage when the response completes.

## License

MIT
