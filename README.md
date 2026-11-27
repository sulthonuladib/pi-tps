# pi-tps

Realtime **output tokens per second** for [Pi](https://github.com/earendil-works/pi), rendered in the footer right beside the model name while the agent is working.

- **Live while streaming** — a 2-second sliding window of output throughput, measured from the first token.
- **Steady, not twitchy** — the number itself advances about once a second, softened between steps, instead of being recomputed on every streamed chunk.
- **A strip of raw history** — eight columns of 500ms buckets behind the number, unsmoothed, so a stall looks like a stall.
- **Wait and first-token time** — `⚡ 95.1 tok/s avg 2s` counts the wait from the moment the request goes out, against the previous response's settled rate; a finished response shows the time-to-first-token it settled on. Dots (`⚡ … 2s`) only appear while there is nothing at all to show, i.e. the first wait of a session.
- **Reads as live or as finished** — `⚡ 42.3 tok/s` while tokens arrive, `⚡ 42.3 tok/s avg` once the response is done: same mark, same unit, and `avg` says the number has stopped moving.
- **Reconciles with provider usage** — the streamed estimate settles on the provider's final `usage.output` as soon as the response ends.
- **Degrades, never pushes** — as the terminal narrows the segment sheds detail and then itself; the session totals and context percentage are never truncated for it.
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
| `src/rate.ts` | Pure math: 4-chars-per-token estimate (same heuristic Pi uses for compaction), a sliding 2s window, display stepping, sparkline buckets and scale, final-rate calculation, formatting. |
| `src/tps.ts` | An [Effect](https://effect.website) service (`TpsMonitor`) backed by `Ref`; event transitions are effects, and `read` also advances the presentation (buckets, display step). Plus a refresh fiber that repaints only while a run is active. |
| `src/footer.ts` | A footer component that mirrors Pi's built-in footer and inserts the throughput segment immediately left of the model name, choosing the most detailed variant that fits, or none. |
| `src/index.ts` | Wires Pi events (`session_start`/`session_shutdown`, `before_provider_request`, `agent_start`, `message_start`, `message_update`, `message_end`, `agent_settled`), keeps the footer installed, runs the Effect runtime, registers `/tps`. |

Providers don't report output-token usage mid-stream (Anthropic, for example, sends it only in its final `message_delta`). The extension therefore counts streamed characters and estimates tokens with the same `chars / 4` heuristic Pi uses elsewhere. On `message_end` / the stream's `done` event it replaces the estimate with the provider's `usage.output` and recomputes the rate over the response duration, so the number you see after a turn is authoritative.

The live rate is measured from the **first token**, not from the request start, so time-to-first-token does not drag the displayed throughput down.

### The segment

| State | Shown | 
| --- | --- |
| waiting for the first token | `⚡ 95.1 tok/s avg 2s` (dim: the previous average, plus whole seconds from the request going out — the seconds appear from 1s, so the first moment of a wait looks like the idle line) |
| waiting, nothing measured yet | `⚡ … 2s` (dim; first wait of a session) |
| streaming | `⚡ 42.3 tok/s ▂▄▅▇█▆▅▄` (accent) |
| response finished | `⚡ 42.3 tok/s avg ▂▄▅▇█▆▅▄ 0.6s` (dim) |
| narrow terminal | `⚡ 42.3 tok/s ▄▅▇`, `⚡ 42.3 tok/s`, `⚡ 42.3`, `⚡42`, nothing |

The number is never padded: `9.9` and `121` are one column narrower than `42.3`, and that is fine because the stats half is left-aligned against a right-aligned model name — a one-column change only moves the gap between them. Padding to a fixed width would put a double space after the lightning for every three-digit rate, which is most of them.

Note that `tok/s` no longer disappears when the value stops being live: the settled reading appends `avg`, so the unit survives (it is what keeps the columns comparable) and the added word is what says the number has stopped moving. The lightning stays either way, since the mark belongs to the feature and not to one of its two readings.

Room runs out in this order: the time-to-first-token goes first (it only ever appears next to a full strip, so it never costs strip columns), then the strip shortens one column at a time, then it goes, then the label, then the decimals and the space before them (the compact `⚡42`), then nothing. A strip is never trimmed below three columns — that short, it says less than the space it costs. A strip that is only one or two columns because the response has only produced that many buckets is shown whole: in the first second of a response it is the only trend there is. Detail only ever grows with the width available — there is no band where narrowing the line buys back a shorter strip with an extra field.

The label outlives the trend on purpose: `tok/s` and `avg` are the only thing separating a live number from a finished one, and below them only accent-vs-dim remains — nothing at all on a monochrome terminal.

A settled label is four columns wider than a live one (`tok/s avg` against `tok/s`), so on a very narrow line a live number can still show its unit where a settled one has already dropped to the bare number.

Selection measures the rendered width, so it never depends on how wide your terminal thinks `⚡` is.

### The strip

Eight columns, one per 500ms, plotted raw — no smoothing, because a picture of a smoothed value hides the stalls it exists to show. The rightmost column is the bucket still filling, so seven closed buckets are usually on screen and the strip shows the last few seconds.

The scale is an absolute ladder (20, 25, 30, 40, 50, … 2000 tok/s). A per-window min/max scale would re-scale itself on every step, so old bars would grow and shrink for no reason; the ladder step is the deadband. Two rules keep it honest:

- **The seed only covers the first bar.** Each response is seeded with the previous one's settled rate, so its first bar does not start on the floor; once the response has measured a bucket of its own, its own peak rules — otherwise a slow response would be flattened onto a step inherited from a fast one.
- **After that it only steps up.** The step never comes back down within a response — so a bar can change glyph only when the step moves up because a new peak crossed one, never because old samples aged out of the window. The single exception is the moment the first bucket closes: a response that turns out slower than the previous one settles onto its own smaller step once, while the strip holds a single bar, and never moves again for that response.

Empty buckets close at zero and render `▁`: a stall is information.

The strip and the number deliberately measure different windows — 500ms raw versus a 2s window under smoothing — so the rightmost bar can lead the number by 1.5–2× during a ramp. The bar leads; the number confirms.

### Why the number only moves once a second

Pi repaints the footer on every streamed chunk, and the footer reads the rate
while rendering. A value recomputed on each render therefore twitches many
times per second. So the cadence lives in the monitor, not the repaint loop:
`advanceDisplay()` takes a new measurement at most once per interval and
smooths it toward the previous one, and the monitor hands the footer that held
value. Reads between steps return the same number no matter how often the
terminal repaints.

That makes `read` more than a snapshot: it also closes elapsed sparkline buckets
and advances the display step. Agent events remain the only thing that changes
what is being measured; `read` only advances how it is presented. It has to work
that way, because the footer renders synchronously on every streamed chunk.

## Tuning

Both knobs are read from the environment at startup:

| Variable | Default | Effect |
| --- | --- | --- |
| `PI_TPS_INTERVAL_MS` | `1000` | Minimum time between two displayed values. `2000`–`3000` is calmer, `500` is more reactive. |
| `PI_TPS_SMOOTHING` | `0.5` | Weight of a new measurement (`0.05`–`1`). Lower glides more; `1` shows each step raw. `0` is clamped up, since it would hold the first measurement forever. |

```bash
PI_TPS_INTERVAL_MS=2000 pi -e ./src/index.ts
```

Both are read when the extension loads, so they need a fresh `pi` rather than a
`/reload`. Turning the readout back on with `/tps` prints the values actually in
effect. Before a measurement has
any substance (roughly the first quarter second of a response) the readout shows
`⚡ …` rather than a meaningless `0.0`.

### Keeping the footer installed

Pi rebuilds its footer while a session starts, which disposes whatever
`setFooter()` installed from `session_start` and quietly puts the built-in footer
back. The extension therefore treats a live footer component as a probe: if it is
gone, it installs again on the next `agent_start` or refresh tick. The number of
re-installs per session is capped, and the budget refills once a footer has
survived a couple of seconds, so a host that keeps taking the footer away cannot
loop forever. `/tps` also refills the budget, which is the manual way out.

### A behaviour change worth naming

The readout never blanks out: a finished response keeps a dim `⚡ 42.3 tok/s avg` with its
strip and its time-to-first-token, and it stays on screen through the idle time and into the
next request's wait, where it doubles as the "what it did last time" number. It is replaced
only when the new response has a measurement of its own, and a response that produced nothing
measurable leaves the previous numbers alone. Two turns can therefore be compared without
opening a log.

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
